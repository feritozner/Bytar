package network

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ProcInfo struct {
	PID  int    `json:"pid"`
	PPID int    `json:"ppid"`
	Name string `json:"name"`
	Path string `json:"path"`
	Cmd  string `json:"cmd"`
}

type Conn struct {
	Key     string    `json:"key"`
	Proto   string    `json:"proto"`
	Local   string    `json:"local"`
	Remote  string    `json:"remote"` // empty => listening socket / UDP endpoint
	RHost   string    `json:"rhost"`
	State   string    `json:"state"`
	Prev    string    `json:"prev,omitempty"`
	PID     int       `json:"pid"`
	First   int64     `json:"first"`
	Changed int64     `json:"changed"`
	Country string    `json:"country,omitempty"`
	City    string    `json:"city,omitempty"`
	Org     string    `json:"org,omitempty"`
	Loc     string    `json:"loc,omitempty"`
	Proc    *ProcInfo `json:"proc,omitempty"`
	Geo     string    `json:"geo,omitempty"` // local | pending | ok | failed
	Closed  int64     `json:"closed,omitempty"`
}

type ipEntry struct {
	info *IPInfo // nil => lookup failed
	at   time.Time
}

type Tracker struct {
	mu        sync.Mutex
	conns     map[string]*Conn
	ips       map[string]ipEntry // temporary IP cache: each IP is queried once
	ipBusy    map[string]bool
	procs     map[int]*ProcInfo // PID -> process info cache
	procBusy  map[int]bool
	history   []*Conn
	cancel    context.CancelFunc
	sem       chan struct{}
	Events    chan []byte
	cacheHits int
}

var Live = &Tracker{
	conns:    map[string]*Conn{},
	ips:      map[string]ipEntry{},
	ipBusy:   map[string]bool{},
	procs:    map[int]*ProcInfo{},
	procBusy: map[int]bool{},
	sem:      make(chan struct{}, 4),
	Events:   make(chan []byte, 1000),
}

func (t *Tracker) send(v any) {
	b, _ := json.Marshal(v)
	select {
	case t.Events <- b:
	default:
	}
}

func ev(typ string, c *Conn) map[string]any { return map[string]any{"type": typ, "conn": c} }

func (t *Tracker) statsLocked() map[string]any {
	ok, bad := 0, 0
	for _, e := range t.ips {
		if e.info != nil {
			ok++
		} else {
			bad++
		}
	}
	today, total, failed := IPStats()
	return map[string]any{"type": "stats", "scanned": ok, "failed_ips": bad,
		"requests_today": today, "requests_total": total, "requests_failed": failed, "cache_hits": t.cacheHits}
}

func (t *Tracker) snapshotLocked() map[string]any {
	list := make([]*Conn, 0, len(t.conns))
	for _, c := range t.conns {
		list = append(list, c)
	}
	return map[string]any{"type": "snapshot", "running": t.cancel != nil, "conns": list, "history": t.history, "stats": t.statsLocked()}
}

func (t *Tracker) SnapshotJSON() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	b, _ := json.Marshal(t.snapshotLocked())
	return b
}

func (t *Tracker) Start() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.cancel = cancel
	t.conns = map[string]*Conn{}
	t.procs = map[int]*ProcInfo{}
	t.send(t.snapshotLocked())
	go func() {
		t.poll(ctx)
		tk := time.NewTicker(2 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
				t.poll(ctx)
			}
		}
	}()
}

func (t *Tracker) Stop() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cancel != nil {
		t.cancel()
		t.cancel = nil
	}
	t.send(t.snapshotLocked())
}

// Clear wipes the live list ("live") or the archive ("history").
func (t *Tracker) Clear(scope string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if scope == "history" {
		t.history = nil
	} else {
		t.conns = map[string]*Conn{}
	}
	t.send(t.snapshotLocked())
}

func (t *Tracker) poll(ctx context.Context) {
	rows := readNetstat()
	if rows == nil {
		return
	}
	now := time.Now().UnixMilli()

	t.mu.Lock()
	defer t.mu.Unlock()
	if ctx.Err() != nil {
		return
	}

	seen := map[string]bool{}
	pids := map[int]bool{}
	var need []int

	for _, r := range rows {
		seen[r.Key] = true
		pids[r.PID] = true
		c := t.conns[r.Key]
		if c == nil {
			r.First, r.Changed = now, now
			c = r
			t.conns[r.Key] = c
			t.fill(c)
			if c.Geo == "ok" {
				t.cacheHits++
			}
			t.send(ev("add", c))
		} else if c.State != r.State {
			c.Prev, c.State, c.Changed = c.State, r.State, now
			t.send(ev("update", c))
		}
		t.want(c, &need)
	}

	for k, c := range t.conns {
		if seen[k] {
			continue
		}
		if c.State != "CLOSED" {
			c.Prev, c.State, c.Changed = c.State, "CLOSED", now
			t.send(ev("update", c))
		} else if now-c.Changed > 60_000 { // keep closed rows visible for 60s, then archive
			delete(t.conns, k)
			t.send(map[string]any{"type": "remove", "key": k})
			if c.Remote != "" { // listening sockets / UDP endpoints are not archived
				c.Closed = c.Changed
				t.history = append(t.history, c)
				if len(t.history) > 5000 {
					t.history = t.history[len(t.history)-5000:]
				}
				t.send(ev("history", c))
			}
		}
	}

	for pid := range t.procs { // drop cache for dead PIDs (PID reuse safety)
		if !pids[pid] {
			delete(t.procs, pid)
		}
	}
	t.send(t.statsLocked())
	if len(need) > 0 {
		go t.lookupProcs(need)
	}
}

// want schedules IP / process lookups only for data we do not have yet.
func (t *Tracker) want(c *Conn, need *[]int) {
	if c.RHost != "" && isPublic(c.RHost) {
		e, ok := t.ips[c.RHost]
		if (!ok || (e.info == nil && time.Since(e.at) > 5*time.Minute)) && !t.ipBusy[c.RHost] {
			t.ipBusy[c.RHost] = true
			go t.lookupIP(c.RHost)
		}
	}
	if c.PID > 0 && t.procs[c.PID] == nil && !t.procBusy[c.PID] {
		t.procBusy[c.PID] = true
		*need = append(*need, c.PID)
	}
}

func (t *Tracker) fill(c *Conn) {
	if p := t.procs[c.PID]; p != nil {
		c.Proc = p
	}
	e, ok := t.ips[c.RHost]
	switch {
	case c.RHost == "":
		c.Geo = ""
	case !isPublic(c.RHost):
		c.Geo = "local"
	case !ok:
		c.Geo = "pending"
	case e.info == nil:
		c.Geo = "failed"
	default:
		c.Geo = "ok"
		c.Country, c.City, c.Org, c.Loc = e.info.Country, e.info.City, e.info.Org, e.info.Loc
	}
}

func (t *Tracker) lookupIP(host string) {
	t.sem <- struct{}{}
	info, err := GetIPInfo(host)
	<-t.sem

	t.mu.Lock()
	defer t.mu.Unlock()
	defer func() { t.send(t.statsLocked()) }()
	delete(t.ipBusy, host)
	if err != nil || info == nil || info.Country == "" {
		t.ips[host] = ipEntry{nil, time.Now()}
		for _, c := range t.conns {
			if c.RHost == host {
				t.fill(c)
				t.send(ev("update", c))
			}
		}
		return
	}
	t.ips[host] = ipEntry{info, time.Now()}
	for _, c := range t.conns {
		if c.RHost == host {
			t.fill(c)
			t.send(ev("update", c))
		}
	}
}

func (t *Tracker) lookupProcs(pids []int) {
	parts := make([]string, len(pids))
	for i, p := range pids {
		parts[i] = fmt.Sprintf("ProcessId=%d", p)
	}
	script := `[Console]::OutputEncoding=[Text.Encoding]::UTF8;` +
		`Get-CimInstance Win32_Process -Filter "` + strings.Join(parts, " OR ") + `" | ` +
		`Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress`
	out, _ := exec.Command("powershell", "-NoProfile", "-Command", script).Output()

	var raw []struct {
		ProcessId, ParentProcessId int
		Name, ExecutablePath       string
		CommandLine                string
	}
	s := strings.TrimSpace(string(out))
	if strings.HasPrefix(s, "{") {
		s = "[" + s + "]"
	}
	_ = json.Unmarshal([]byte(s), &raw)

	found := map[int]*ProcInfo{}
	for _, r := range raw {
		found[r.ProcessId] = &ProcInfo{PID: r.ProcessId, PPID: r.ParentProcessId, Name: r.Name, Path: r.ExecutablePath, Cmd: r.CommandLine}
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	for _, pid := range pids {
		delete(t.procBusy, pid)
		p := found[pid]
		if p == nil {
			p = &ProcInfo{PID: pid, Name: "(process exited or access denied)"}
		}
		t.procs[pid] = p
		for _, c := range t.conns {
			if c.PID == pid {
				t.fill(c)
				t.send(ev("update", c))
			}
		}
	}
}

func readNetstat() []*Conn {
	out, err := exec.Command("netstat", "-ano").Output()
	if err != nil {
		return nil
	}
	rows := []*Conn{}
	for _, line := range strings.Split(string(out), "\n") {
		f := strings.Fields(line)
		if len(f) < 4 {
			continue
		}
		c := &Conn{Proto: strings.ToUpper(f[0]), Local: f[1], Remote: f[2]}
		switch {
		case c.Proto == "TCP" && len(f) >= 5:
			c.State = f[3]
			c.PID, _ = strconv.Atoi(f[4])
		case c.Proto == "UDP":
			c.State = "UDP"
			c.PID, _ = strconv.Atoi(f[len(f)-1])
		default:
			continue
		}
		host, port, err := net.SplitHostPort(c.Remote)
		if err != nil || port == "0" || port == "*" || host == "*" || net.ParseIP(host).IsUnspecified() {
			c.Remote = ""
		} else {
			c.RHost = host
		}
		c.Key = c.Proto + "|" + c.Local + "|" + c.Remote
		rows = append(rows, c)
	}
	return rows
}

func isPublic(host string) bool {
	ip := net.ParseIP(host)
	return ip != nil && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() &&
		!ip.IsUnspecified() && !ip.IsMulticast()
}
