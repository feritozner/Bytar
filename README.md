# Bytar

Bytar is a Windows network and process monitoring tool built for **manual threat hunting**. It shows every socket on the machine, enriches each remote IP with geolocation and ownership data, and ties every connection back to the exact process (and command line) that opened it, so *you* can decide what is suspicious.

It ships as a terminal interface and a real-time web dashboard.

> Bytar does not classify connections as malicious. It gives an analyst the visibility to make that call.

---

## How it works

1. **Monitor** - press *Start Monitoring* in the web UI. Bytar polls `netstat -ano` every 2 seconds and diffs the result against the previous snapshot.
2. **Enrich** - every new public remote IP is looked up once through an external API and cached in memory (never queried twice; failed lookups are retried after 5 minutes). Every new PID is resolved in a single batched PowerShell call to get the process name, parent PID, executable path and full command line.
3. **Investigate** - state changes (for example `SYN_SENT -> ESTABLISHED`) appear instantly in the activity feed and tables. Click anything to open its detail drawer, or start a packet capture for that IP.
4. **Archive** - connections that stay closed for 60 seconds move to **History** with all of their details (up to 5,000 records).

---

## Requirements

| | |
|---|---|
| OS | Windows (uses `netstat`, PowerShell, `netsh`) |
| Run | [Npcap](https://npcap.com/) for packet capture; run the terminal **as Administrator** for capture and full process visibility |
| Build | Go (see `go.mod`), a C toolchain for cgo (for example MinGW-w64) and the Npcap SDK (required by `gopacket/pcap`) |
| Network | Internet access for IP lookups (the dashboard still works without it; lookups just show *Lookup failed*) |

## Build and run

```bash
go build -o bytar.exe ./cmd/bytar/main.go
./bytar.exe          # run from an elevated terminal
```

Then type `webui` and open <http://127.0.0.1:9001>, or type `deskapp` to open the dashboard as a standalone app window (Brave or Chrome).

---

## Web dashboard

### Dashboard
- **KPI cards** - active connections, established, listening sockets, countries, unique remote IPs, lookup failures.
- **Global connection map** - one marker per remote IP. Green = has an established connection, amber = other active states, grey = closed. Marker size grows with the number of connections. Click a marker, then **Details** to jump straight to that IP in the Connections list with the detail drawer open.
- **IP Lookup** - scan any IP manually and plot it on the map.
- **Live Activity** - new connections and every state change as they happen. Click an item to open it.
- **Charts** - connections by country (bar), states (doughnut), connections per process (bar), connections over time (area).

### Connections
Full table of live sockets with sorting on every column, free-text search (IP, port, country, organization, process name, executable path, command line), a state filter, *Lookup failed only*, *Show listening sockets*, CSV export and *Clear list*.

### History
Archive of closed connections with the same sorting, search and export, plus closing time and duration.

### Traffic
Live packet capture for one remote IP: direction, source, destination and protocol, with a packets-per-second chart and an at-a-glance *traffic detected / no traffic* indicator (also shown next to the Traffic tab).

### Detail drawer
Opens from any row, map popup or feed item. Sections: **Connection** (state, previous state, timestamps, addresses), **Geolocation** and **Process** (name, PID, parent PID, executable, command line). Shortcuts: *Monitor traffic* and *Locate on map*.

Keyboard: `Esc` closes the drawer.

### Lookup status values
| Shown as | Meaning |
|---|---|
| Local network | Private, loopback or link-local address, never sent to the API |
| Scanning... | Lookup in progress |
| Lookup failed | The API returned nothing (rate limit, network error). Retried after 5 minutes. The row, process data and state are still shown |

---

## Terminal commands

| Command | Description |
|---|---|
| `help` | Show the command list |
| `webui` | Start the web dashboard on `127.0.0.1:9001` |
| `deskapp` | Open the dashboard as a desktop app window |
| `connections` | List established TCP connections with IP intelligence |
| `scan <ip>` | Geolocation and network details for an IP |
| `mon <ip>` | Live packet monitor for an IP (Ctrl+C to stop) |
| `lports` | Listening ports |
| `tasks` | Running processes (match a suspicious PID to its executable) |
| `firewall` | Windows Firewall status |
| `wifipass` | Saved Wi-Fi passwords (**sensitive output**) |
| `curlp` | Curl parser (moving to a standalone tool) |
| `theme <color>` | `red`, `green`, `blue`, `gray`, `magenta` |
| `history`, `banner`, `clear`, `exit` | Terminal management |

`curlp` is no longer part of the web UI and will be released as a different tools.

---

## IP data and privacy

- Bytar queries **ipinfo.io** for each new public remote IP. This means **the IPs your machine talks to are sent to a third party**. Keep that in mind when investigating sensitive incidents, and consider an offline database for that case.
- Only public addresses are sent. Private, loopback and link-local addresses stay local.
- Review IPinfo's current terms, plan limits and attribution rules before distributing Bytar or using it commercially. Where attribution applies: *IP address data powered by [IPinfo](https://ipinfo.io)*.

## Security notes

- The web server binds to `127.0.0.1` only. State-changing endpoints require `POST` and reject cross-origin requests; WebSockets validate the `Origin` header.
- Bytar exposes process command lines and, via the terminal, Wi-Fi passwords. Treat the machine, the dashboard and any CSV exports as sensitive.
- Do not expose port 9001 to a network.

## Limitations

Bytar is a visibility aid, not a detection engine.

- **Polling**: connections that open and close between two 2-second polls are not seen. Use packet capture or event-based tooling (for example Sysmon) for those.
- **Host-level view**: it relies on what the OS reports. Anything that hides sockets from the OS, or traffic that never touches this host, is invisible.
- **Metadata only**: encrypted traffic shows who, when and how often, not what.
- **Attribution depth**: Bytar reports the *owning process*. It cannot tell whether a trusted process has been abused.
- **Capture scope**: packet capture decodes IPv4 TCP, UDP and ICMP for a single IP.
- **Reputation**: there is no built-in threat-intelligence check yet. Geolocation and ownership data are context, not a verdict.


## Screenshots

<details>
  <summary>Click to view Web UI and Terminal screenshots</summary>
  
  <br>

  ### Web Dashboard
  <img src="assets/1-Dashboard.png" width="800" alt="Web UI">

  ### CLI
  <img src="assets/2-CLI.png" width="800" alt="Web UI">

</details>