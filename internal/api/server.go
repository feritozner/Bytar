package api

import (
	"bytar/internal/network"
	"bytar/internal/ui"
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"sync"

	"github.com/gorilla/websocket"
)

//go:embed web
var webFiles embed.FS

func allowedOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	return o == "" || o == "http://127.0.0.1:9001" || o == "http://localhost:9001"
}

var upgrader = websocket.Upgrader{CheckOrigin: allowedOrigin}

type hub struct {
	mu      sync.Mutex
	clients map[*websocket.Conn]bool
}

func newHub() *hub { return &hub{clients: map[*websocket.Conn]bool{}} }

func (h *hub) send(msg []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		if c.WriteMessage(websocket.TextMessage, msg) != nil {
			c.Close()
			delete(h.clients, c)
		}
	}
}

// serve upgrades the connection and sends a first message (current state) before registering it.
func (h *hub) serve(first func() []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		if ws.WriteMessage(websocket.TextMessage, first()) != nil {
			ws.Close()
			return
		}
		h.clients[ws] = true
	}
}

var (
	liveHub    = newHub()
	trafficHub = newHub()

	monMu     sync.Mutex
	monCancel context.CancelFunc
	monIP     string
)

func init() {
	go func() {
		for m := range network.Live.Events {
			liveHub.send(m)
		}
	}()
	go func() {
		for m := range network.LiveTrafficChan {
			trafficHub.send([]byte(m))
		}
	}()
}

func monStatusLocked() []byte {
	b, _ := json.Marshal(map[string]any{"type": "status", "running": monCancel != nil, "ip": monIP})
	return b
}

func post(f func(r *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !allowedOrigin(r) {
			http.Error(w, `{"error":"forbidden"}`, http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if err := f(r); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		w.Write([]byte(`{"ok":true}`))
	}
}

func startMonitor(r *http.Request) error {
	ip := r.URL.Query().Get("ip")
	if net.ParseIP(ip) == nil {
		return fmt.Errorf("invalid IP address")
	}
	monMu.Lock()
	if monCancel != nil {
		monCancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	monCancel, monIP = cancel, ip
	go network.RunMonitor(ctx, ip)
	status := monStatusLocked()
	monMu.Unlock()
	trafficHub.send(status)
	return nil
}

func stopMonitor(r *http.Request) error {
	monMu.Lock()
	if monCancel != nil {
		monCancel()
	}
	monCancel, monIP = nil, ""
	status := monStatusLocked()
	monMu.Unlock()
	trafficHub.send(status)
	return nil
}

func StartWebServer(port string) {
	subFS, err := fs.Sub(webFiles, "web")
	if err != nil {
		fmt.Printf("\n%s[-] Error loading embedded web files: %v%s\n", ui.Red, err, ui.Reset)
		return
	}

	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.FS(subFS)))
	mux.HandleFunc("/ws/live", liveHub.serve(network.Live.SnapshotJSON))
	mux.HandleFunc("/ws/traffic", trafficHub.serve(func() []byte {
		monMu.Lock()
		defer monMu.Unlock()
		return monStatusLocked()
	}))
	mux.HandleFunc("/api/live/start", post(func(*http.Request) error { network.Live.Start(); return nil }))
	mux.HandleFunc("/api/live/stop", post(func(*http.Request) error { network.Live.Stop(); return nil }))
	mux.HandleFunc("/api/live/clear", post(func(r *http.Request) error {
		network.Live.Clear(r.URL.Query().Get("scope"))
		return nil
	}))
	mux.HandleFunc("/api/scan", serveScan)
	mux.HandleFunc("/api/monitor/start", post(startMonitor))
	mux.HandleFunc("/api/monitor/stop", post(stopMonitor))

	if err := http.ListenAndServe("127.0.0.1:"+port, mux); err != nil {
		fmt.Printf("\n%s[-] Web server stopped: %v%s\n", ui.Red, err, ui.Reset)
	}
}

func serveScan(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	ip := r.URL.Query().Get("ip")
	if net.ParseIP(ip) == nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Invalid IP address"})
		return
	}
	info, err := network.GetIPInfo(ip)
	if err != nil || info == nil || info.Country == "" {
		w.WriteHeader(http.StatusBadGateway)
		json.NewEncoder(w).Encode(map[string]string{"error": "Lookup failed (private or reserved address?)"})
		return
	}
	json.NewEncoder(w).Encode(info)
}
