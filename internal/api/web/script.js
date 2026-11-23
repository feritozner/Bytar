'use strict';

/* ================= helpers ================= */
const $ = id => document.getElementById(id);
const $$ = s => document.querySelectorAll(s);
const on = (id, ev, fn) => { const el = $(id); if (el) el[ev] = fn; else console.warn('Missing element #' + id); };
const safe = (name, fn) => { try { fn(); } catch (e) { console.error('Init failed: ' + name, e); } };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = ms => new Date(ms).toLocaleTimeString('en-GB');
const dur = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : Math.floor(s / 3600) + 'h ' + Math.floor(s % 3600 / 60) + 'm'; };
const post = url => fetch(url, { method: 'POST' });
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
const cn = code => { try { return regionNames.of(code) || code; } catch { return code; } };
const GEO_LABEL = { local: 'local network', pending: 'scanning', failed: 'lookup failed' };
const STATE_COL = { ESTABLISHED: '#34d399', LISTENING: '#60a5fa', UDP: '#818cf8', TIME_WAIT: '#fb923c', CLOSE_WAIT: '#f97316', SYN_SENT: '#fbbf24', SYN_RECEIVED: '#eab308', FIN_WAIT_1: '#fb923c', FIN_WAIT_2: '#fb923c', LAST_ACK: '#fb923c', CLOSING: '#fb923c', CLOSED: '#f87171' };
const TITLES = {
    dashboard: ['Dashboard', 'Real-time overview of host network activity'],
    connections: ['Connections', 'Every socket seen on this host, enriched with geo and process data'],
    history: ['History', 'Closed connections archived with full details'],
    traffic: ['Traffic', 'Live packet capture for a single remote IP'],
};

/* sorting */
const addrKey = a => { const i = a.lastIndexOf(':'), h = a.slice(0, i), p = +a.slice(i + 1), m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/); return m ? ((+m[1] * 256 + +m[2]) * 256 + +m[3]) * 256 + +m[4] + p / 1e5 : h; };
const cmp = (a, b) => (typeof a === 'number' && typeof b === 'number') ? a - b : String(a).localeCompare(String(b), 'en', { numeric: true });
const SORT = {
    state: c => c.state, proto: c => c.proto, local: c => addrKey(c.local), remote: c => addrKey(c.remote || ''),
    country: c => c.country ? cn(c.country) : '~', org: c => c.org || '~', proc: c => (c.proc?.name || '~').toLowerCase(),
    time: c => c.closed || c.changed, dur: c => (c.closed || c.changed) - c.first,
};
const sortSt = { live: { k: null, d: 1 }, hist: { k: null, d: 1 } }, sortTimers = {};

/* state */
const live = new Map(), hist = new Map(), lrows = new Map(), hrows = new Map(), markers = new Map(), lastSt = new Map();
const CH = {};
let map, layer, scanMarker = null, running = false, selKey = null, selConn = null, selTr = null, statsTimer = null;
let feed = [];

/* ================= shared rendering ================= */
function geoCell(c) {
    if (c.geo === 'ok') return esc(cn(c.country));
    if (c.geo === 'local') return '<span class="muted">Local network</span>';
    if (c.geo === 'pending') return '<span class="warn">Scanning…</span>';
    if (c.geo === 'failed') return '<span class="bad" title="IP lookup failed. It will be retried in 5 minutes.">Lookup failed</span>';
    return '';
}

function cells(c, h) {
    const p = c.proc;
    return `<td><span class="badge st-${esc(c.state)}">${esc(c.state)}</span>${c.prev ? `<span class="prev">← ${esc(c.prev)}</span>` : ''}</td>` +
        `<td>${esc(c.proto)}</td><td>${esc(c.local)}</td><td>${esc(c.remote)}</td><td>${geoCell(c)}</td>` +
        `<td>${c.geo === 'ok' ? esc(c.org) : ''}</td><td>${p ? esc(p.name) : ''} <span class="prev">${c.pid}</span></td>` +
        `<td>${h ? clock(c.closed) : clock(c.changed)}</td>` + (h ? `<td>${dur(c.closed - c.first)}</td>` : '');
}

const hay = c => { const p = c.proc || {}; return [c.state, c.proto, c.local, c.remote, GEO_LABEL[c.geo], c.country, c.country && cn(c.country), c.city, c.org, p.name, p.path, p.cmd, c.pid].join(' ').toLowerCase(); };
const val = id => ($(id)?.value || '').trim().toLowerCase();
const chk = id => !!$(id)?.checked;
function matchLive(c) {
    const sf = $('stateFilter')?.value || '';
    if (!c.remote && !chk('showListen') && sf !== 'LISTENING' && sf !== 'UDP') return false;
    if (sf && c.state !== sf) return false;
    if (chk('onlyFailed') && c.geo !== 'failed') return false;
    return hay(c).includes(val('filter'));
}
const matchHist = c => hay(c).includes(val('hfilter'));

function makeRow(body, onclick) {
    const tr = document.createElement('tr');
    tr.onclick = () => onclick(tr);
    body.prepend(tr);
    return tr;
}

/* ================= live list ================= */
function upsert(c, flash, quiet) {
    if (!quiet && c.remote) {
        const was = lastSt.get(c.key);
        if (was === undefined) pushFeed(c, `${c.proc ? c.proc.name : 'PID ' + c.pid} → ${c.remote}`, c.state);
        else if (was !== c.state) pushFeed(c, `${c.remote}  ${was} → ${c.state}`, c.state);
    }
    lastSt.set(c.key, c.state);

    live.set(c.key, c);
    let tr = lrows.get(c.key);
    if (!tr) { tr = makeRow($('tbody'), t => openDetail(live.get(c.key), t, c.key)); lrows.set(c.key, tr); }
    tr.className = (c.state === 'CLOSED' ? 'closed ' : '') + (selTr === tr ? 'sel' : '');
    tr.innerHTML = cells(c, false);
    if (flash) { void tr.offsetWidth; tr.classList.add('flash'); }
    tr.style.display = matchLive(c) ? '' : 'none';
    syncMarker(c.rhost);
    if (selKey === c.key) { selConn = c; detail(); }
    if (sortSt.live.k) schedSort('live');
    scheduleStats();
}

function drop(key) {
    const c = live.get(key);
    live.delete(key); lastSt.delete(key);
    if (selTr === lrows.get(key)) { selTr = null; selKey = null; }
    lrows.get(key)?.remove(); lrows.delete(key);
    if (c) syncMarker(c.rhost);
    scheduleStats();
}

function clearLive() {
    live.clear(); lrows.clear(); lastSt.clear(); $('tbody').innerHTML = '';
    markers.forEach(m => m.remove()); markers.clear();
    selTr = null; selKey = null; scheduleStats();
}

/* ================= history ================= */
function addHist(c) {
    const id = c.key + '|' + c.closed;
    if (hist.has(id)) return;
    hist.set(id, c);
    const tr = makeRow($('hbody'), t => openDetail(c, t, null));
    tr.innerHTML = cells(c, true);
    tr.style.display = matchHist(c) ? '' : 'none';
    hrows.set(id, tr);
    $('histCount').textContent = hist.size;
    if (sortSt.hist.k) schedSort('hist');
}

function clearHist() { hist.clear(); hrows.clear(); $('hbody').innerHTML = ''; $('histCount').textContent = 0; }

/* ================= detail drawer ================= */
const kv = rows => '<dl class="kv">' + rows.map(([k, v]) => `<dt>${k}</dt><dd>${v === undefined || v === null || v === '' ? '<span class="muted">—</span>' : esc(v)}</dd>`).join('') + '</dl>';

function openDetail(c, tr, liveKey) {
    selTr?.classList.remove('sel');
    selTr = tr; selKey = liveKey; selConn = c;
    tr?.classList.add('sel');
    $('drawer').classList.add('open');
    detail();
    const m = markers.get(c.rhost);
    if (m && $('tab-dashboard').classList.contains('active')) map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 4));
}

function detail() {
    const c = selConn;
    if (!c) return;
    const p = c.proc || {};
    $('drawerTitle').textContent = c.remote || c.local;
    $('drawerSub').textContent = p.name ? p.name + ' · PID ' + c.pid : 'PID ' + c.pid;
    const geo = c.geo === 'ok' ? 'Resolved' : (GEO_LABEL[c.geo] || '');
    $('detail').innerHTML =
        `<section class="dsec"><h4>Connection</h4>${kv([
            ['State', c.state + (c.prev ? ` (previous: ${c.prev})` : '')], ['Protocol', c.proto],
            ['Local', c.local], ['Remote', c.remote],
            ['First seen', clock(c.first)], ['Last change', clock(c.changed)],
            ...(c.closed ? [['Closed', clock(c.closed) + ' · lasted ' + dur(c.closed - c.first)]] : []),
        ])}</section>` +
        `<section class="dsec"><h4>Geolocation</h4>${kv([
            ['Lookup', geo], ['Country', c.country && cn(c.country)], ['City', c.city],
            ['Organization', c.org], ['Coordinates', c.loc],
        ])}</section>` +
        `<section class="dsec"><h4>Process</h4>${kv([
            ['Name', p.name || (c.pid === 0 ? 'No owning process (connection closing)' : 'Resolving…')],
            ['PID', c.pid], ['Parent PID', p.ppid], ['Executable', p.path], ['Command line', p.cmd],
        ])}</section><div class="actions" id="dActions"></div>`;
    const act = $('dActions');
    if (c.rhost) {
        act.insertAdjacentHTML('beforeend', '<button class="btn primary" id="watchBtn">Monitor traffic</button>');
        $('watchBtn').onclick = () => { switchTab('traffic'); startCapture(c.rhost); };
        if (markers.has(c.rhost)) {
            act.insertAdjacentHTML('beforeend', '<button class="btn" id="locBtn">Locate on map</button>');
            $('locBtn').onclick = () => {
                switchTab('dashboard');
                const m = markers.get(c.rhost);
                setTimeout(() => { map.invalidateSize(); map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 5)); m.openPopup(); }, 60);
            };
        }
    }
}

/* ================= map ================= */
function initMap() {
    const WORLD = L.latLngBounds([[-85, -180], [85, 180]]);
    map = L.map('worldMap', { zoomControl: true, zoomSnap: 0.25, zoomDelta: 0.5, maxBounds: WORLD, maxBoundsViscosity: 1.0, worldCopyJump: false }).setView([25, 10], 2);
    layer = L.layerGroup().addTo(map);
    fetch('world.geojson').then(r => r.json()).then(d =>
        L.geoJSON(d, { style: { color: '#2b3649', weight: 0.8, fillColor: '#18212f', fillOpacity: 1 } }).addTo(map));
    const fit = () => {
        if (!$('worldMap').clientWidth) return;               
        map.invalidateSize({ animate: false });
        const z = map.getBoundsZoom(WORLD, true);             
        map.setMinZoom(z);
        if (map.getZoom() < z) map.setZoom(z, { animate: false });
    };
    fit();
    let t; new ResizeObserver(() => { clearTimeout(t); t = setTimeout(fit, 120); }).observe($('worldMap'));
}

function popupHtml(host, c, active) {
    return `<b class="mono">${esc(host)}</b><br>${esc(cn(c.country))}${c.city ? ' · ' + esc(c.city) : ''}<br>${esc(c.org)}<br>` +
        `<span class="muted">${active} active connection${active === 1 ? '' : 's'}</span><br>` +
        `<button class="btn primary pop-detail" data-ip="${esc(host)}" style="margin-top:8px;padding:4px 12px">Details</button>`;
}

function syncMarker(host) {
    if (!host || !map) return;
    const list = [...live.values()].filter(c => c.rhost === host);
    if (!list.length) { markers.get(host)?.remove(); markers.delete(host); return; }
    const c = list.find(x => x.loc && x.loc !== '0,0');
    if (!c) return;
    const [la, lo] = c.loc.split(',').map(Number);
    if (isNaN(la) || isNaN(lo)) return;
    const active = list.filter(x => x.state !== 'CLOSED').length;
    const est = list.some(x => x.state === 'ESTABLISHED');
    const color = est ? '#34d399' : active ? '#fbbf24' : '#64748b';
    let m = markers.get(host);
    if (!m) { m = L.circleMarker([la, lo], { weight: 1.5, color: '#0a1019' }).addTo(layer); markers.set(host, m); }
    m.setRadius(5 + Math.min(active, 8));
    m.setStyle({ fillColor: color, fillOpacity: active ? 0.85 : 0.35 });
    const html = popupHtml(host, c, active);
    m.getPopup() ? m.setPopupContent(html) : m.bindPopup(html);
}

/* ================= IP lookup ================= */
async function scanIp() {
    const ip = $('scanIp').value.trim();
    if (!ip) return;
    $('scanResult').innerHTML = '<div class="empty">Scanning…</div>';
    try {
        const r = await fetch('/api/scan?ip=' + encodeURIComponent(ip)), d = await r.json();
        if (!r.ok) { $('scanResult').innerHTML = `<div class="empty bad">${esc(d.error)}</div>`; return; }
        const n = [...live.values()].filter(c => c.rhost === ip && c.state !== 'CLOSED').length;
        $('scanResult').innerHTML = kv([['IP', d.ip], ['Country', cn(d.country)], ['City', d.city], ['Organization', d.org], ['Coordinates', d.loc], ['Postal code', d.postal], ['Time zone', d.timezone], ['Active connections', n]]) +
            `<button class="btn pop-detail" data-ip="${esc(ip)}">Show connections</button>`;
        const [la, lo] = (d.loc || '').split(',').map(Number);
        if (!isNaN(la) && !isNaN(lo)) {
            scanMarker?.remove();
            scanMarker = L.circleMarker([la, lo], { radius: 9, color: '#fff', weight: 2, fillColor: '#a78bfa', fillOpacity: 1 }).addTo(layer)
                .bindPopup(popupHtml(d.ip, { country: d.country, city: d.city, org: d.org }, n)).openPopup();
            map.flyTo([la, lo], 5);
        }
    } catch { $('scanResult').innerHTML = '<div class="empty bad">Lookup request failed.</div>'; }
}

/* ================= jump to a connection from the map ================= */
function showIp(host) {
    const list = [...live.values()].filter(c => c.rhost === host);
    const c = list.find(x => x.state !== 'CLOSED') || list[0];
    if (!c) {
        const h = [...hist.entries()].reverse().find(([, x]) => x.rhost === host);
        if (!h) { $('status').textContent = 'No record found for this IP'; return; }
        switchTab('history'); $('hfilter').value = host; reHist();
        openDetail(h[1], hrows.get(h[0]), null);
        return;
    }
    switchTab('connections');
    $('filter').value = ''; $('stateFilter').value = ''; $('onlyFailed').checked = false; reLive();
    const tr = lrows.get(c.key);
    tr.scrollIntoView({ block: 'center' });
    openDetail(c, tr, c.key);
}

function showConn(key) {
    const c = live.get(key);
    if (!c) return;
    switchTab('connections');
    $('filter').value = ''; $('stateFilter').value = ''; reLive();
    const tr = lrows.get(key);
    tr.scrollIntoView({ block: 'center' });
    openDetail(c, tr, key);
}

/* ================= activity feed ================= */
function pushFeed(c, text, state) {
    feed.unshift({ t: Date.now(), key: c.key, text, col: STATE_COL[state] || '#94a3b8' });
    if (feed.length > 40) feed.pop();
    renderFeed();
}
let feedTimer = null;
function renderFeed() {
    if (feedTimer) return;
    feedTimer = setTimeout(() => {
        feedTimer = null;
        $('feed').innerHTML = feed.map(f => `<div class="feed-item" data-key="${esc(f.key)}"><i style="background:${f.col}"></i><div><div class="t">${clock(f.t)}</div><div class="m" title="${esc(f.text)}">${esc(f.text)}</div></div></div>`).join('') ||
            '<div class="empty">No activity yet. Start monitoring.</div>';
    }, 200);
}

/* ================= KPIs + charts ================= */
function scheduleStats() {
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
        statsTimer = null;
        const all = [...live.values()], act = all.filter(c => c.remote && c.state !== 'CLOSED');
        $('kpiActive').textContent = act.length;
        $('kpiEst').textContent = all.filter(c => c.state === 'ESTABLISHED').length;
        $('kpiListen').textContent = all.filter(c => !c.remote).length;
        $('kpiCountry').textContent = new Set(act.map(c => c.country).filter(Boolean)).size;
        $('kpiIps').textContent = new Set(act.map(c => c.rhost)).size;
        $('kpiFail').textContent = all.filter(c => c.geo === 'failed').length;
        $('liveCount').textContent = all.length;
        updateCharts();
    }, 250);
}

function initCharts() {
    Chart.defaults.color = '#8794a8'; Chart.defaults.font.size = 10.5; Chart.defaults.font.family = 'Inter, system-ui, sans-serif';
    Chart.defaults.borderColor = 'rgba(255,255,255,.06)';
    const base = { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false } } };
    const bar = (id, color, axis) => new Chart($(id), { type: 'bar', data: { labels: [], datasets: [{ data: [], backgroundColor: color, borderRadius: 3, maxBarThickness: 22 }] },
        options: { ...base, indexAxis: axis, scales: { [axis === 'y' ? 'x' : 'y']: { beginAtZero: true, ticks: { precision: 0 } } } } });
    CH.country = bar('chCountry', '#22d3ee', 'y');
    CH.proc = bar('chProc', '#a78bfa', 'x');
    CH.state = new Chart($('chState'), { type: 'doughnut', data: { labels: [], datasets: [{ data: [], backgroundColor: [], borderWidth: 0 }] },
        options: { ...base, cutout: '62%', plugins: { legend: { display: true, position: 'right', labels: { boxWidth: 8, boxHeight: 8 } } } } });
    CH.time = new Chart($('chTime'), { type: 'line', data: { labels: [], datasets: [
        { label: 'Active', data: [], borderColor: '#60a5fa', backgroundColor: 'rgba(96,165,250,.14)', fill: true, tension: .3, pointRadius: 0, borderWidth: 1.8 },
        { label: 'Established', data: [], borderColor: '#34d399', tension: .3, pointRadius: 0, borderWidth: 1.8 }] },
        options: { ...base, scales: { x: { display: false }, y: { beginAtZero: true, ticks: { precision: 0 } } }, plugins: { legend: { display: true, labels: { boxWidth: 8, boxHeight: 8 } } } } });
    CH.pps = new Chart($('chPps'), { type: 'line', data: { labels: [], datasets: [{ data: [], borderColor: '#22d3ee', backgroundColor: 'rgba(34,211,238,.14)', fill: true, tension: .25, pointRadius: 0, borderWidth: 1.8 }] },
        options: { ...base, scales: { x: { display: false }, y: { beginAtZero: true, ticks: { precision: 0 } } } } });

    setInterval(() => {
        if (!running) return;
        const act = [...live.values()].filter(c => c.remote && c.state !== 'CLOSED'), d = CH.time.data;
        d.labels.push(clock(Date.now()));
        d.datasets[0].data.push(act.length);
        d.datasets[1].data.push(act.filter(c => c.state === 'ESTABLISHED').length);
        if (d.labels.length > 120) { d.labels.shift(); d.datasets.forEach(s => s.data.shift()); }
        CH.time.update('none');
    }, 2000);
}

function setChart(ch, labels, data, colors) {
    ch.data.labels = labels; ch.data.datasets[0].data = data;
    if (colors) ch.data.datasets[0].backgroundColor = colors;
    ch.update('none');
}

function updateCharts() {
    if (!CH.country) return;
    const all = [...live.values()], act = all.filter(c => c.remote && c.state !== 'CLOSED');
    const top = (arr, f, n) => { const m = new Map(); arr.forEach(c => { const k = f(c); if (k) m.set(k, (m.get(k) || 0) + 1); }); return [...m].sort((a, b) => b[1] - a[1]).slice(0, n); };
    const co = top(act, c => c.geo === 'ok' ? c.country : null, 8);
    setChart(CH.country, co.map(x => cn(x[0])), co.map(x => x[1]));
    const st = top(all, c => c.state, 12);
    setChart(CH.state, st.map(x => x[0]), st.map(x => x[1]), st.map(x => STATE_COL[x[0]] || '#94a3b8'));
    const pr = top(act, c => c.proc?.name, 7);
    setChart(CH.proc, pr.map(x => x[0]), pr.map(x => x[1]));
}

/* ================= filters, sorting, export ================= */
function reLive() { live.forEach((c, k) => { lrows.get(k).style.display = matchLive(c) ? '' : 'none'; }); }
function reHist() { hist.forEach((c, id) => { hrows.get(id).style.display = matchHist(c) ? '' : 'none'; }); }

function applySort(kind) {
    const s = sortSt[kind];
    if (!s.k) return;
    const [data, rws, body] = kind === 'live' ? [live, lrows, $('tbody')] : [hist, hrows, $('hbody')];
    const frag = document.createDocumentFragment();
    [...data.entries()].sort((a, b) => s.d * cmp(SORT[s.k](a[1]), SORT[s.k](b[1]))).forEach(([k]) => frag.append(rws.get(k)));
    body.append(frag);
}
const schedSort = k => { if (sortTimers[k]) return; sortTimers[k] = setTimeout(() => { sortTimers[k] = null; applySort(k); }, 300); };

function initSort(tableId, kind) {
    const t = $(tableId);
    if (!t) return;
    const ths = t.querySelectorAll('th[data-sort]');
    ths.forEach(th => th.onclick = () => {
        const s = sortSt[kind];
        s.d = s.k === th.dataset.sort ? -s.d : 1; s.k = th.dataset.sort;
        ths.forEach(x => x.classList.remove('asc', 'desc'));
        th.classList.add(s.d === 1 ? 'asc' : 'desc');
        applySort(kind);
    });
}

function exportCsv(data, name) {
    const head = ['state', 'protocol', 'local', 'remote', 'country', 'city', 'organization', 'pid', 'process', 'command_line', 'first_seen', 'last_change', 'closed'];
    const q = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const iso = ms => ms ? new Date(ms).toISOString() : '';
    const lines = [...data.values()].map(c => [c.state, c.proto, c.local, c.remote, c.country, c.city, c.org, c.pid, c.proc?.name, c.proc?.cmd, iso(c.first), iso(c.changed), iso(c.closed)].map(q).join(','));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([head.join(',') + '\n' + lines.join('\n')], { type: 'text/csv' }));
    a.download = name; a.click();
    URL.revokeObjectURL(a.href);
}

/* ================= live websocket ================= */
function setRunning(r) {
    running = r;
    $('scanBtn').textContent = r ? 'Stop Monitoring' : 'Start Monitoring';
    $('scanBtn').className = 'btn ' + (r ? 'danger' : 'primary');
    $('status').textContent = r ? 'Live' : 'Idle';
    $('statusPill').className = 'pill' + (r ? ' live' : '');
}

function connectLive() {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/live');
    ws.onmessage = e => {
        const m = JSON.parse(e.data);
        if (m.type === 'snapshot') {
            if (m.stats) setIpStats(m.stats);
            clearLive(); clearHist();
            (m.conns || []).sort((a, b) => a.first - b.first).forEach(c => upsert(c, false, true));
            (m.history || []).forEach(addHist);
            setRunning(m.running);
        }
        else if (m.type === 'add') upsert(m.conn);
        else if (m.type === 'update') upsert(m.conn, true);
        else if (m.type === 'remove') drop(m.key);
        else if (m.type === 'history') addHist(m.conn);
        else if (m.type === 'stats') setIpStats(m);
    };
    ws.onclose = () => { $('status').textContent = 'Disconnected, retrying…'; $('statusPill').className = 'pill down'; setTimeout(connectLive, 2000); };
}

/* ================= traffic capture ================= */
let capturing = false, capIp = '', pktQ = [], pktCount = 0, rate = 0, lastPkt = 0, totalPk = 0, outPk = 0, inPk = 0;

function setCapture(isOn, ip) {
    if (isOn !== capturing || ip !== capIp) pktQ.push({ sys: isOn ? `[SYS] Capture started for ${ip}` : '[SYS] Capture stopped' });
    capturing = isOn; capIp = ip;
    $('monStart').disabled = false;
    $('monStop').disabled = !isOn;
    chip();
}

function chip() {
    let t = 'Capture off', cls = '';
    if (capturing) {
        if (Date.now() - lastPkt < 3000) { t = `Traffic detected · ${rate} pkt/s`; cls = 'on'; }
        else { t = 'No traffic'; cls = 'idle'; }
    }
    $('trafChip').textContent = t; $('trafChip').className = 'chip ' + cls;
    $('trafDot').className = 'dot ' + cls;
    $('tileStatus').textContent = capturing ? (cls === 'on' ? 'Traffic detected' : 'No traffic') : 'Off';
    $('tileRate').textContent = rate;
    $('tileTotal').textContent = totalPk;
    $('tileDir').textContent = outPk + ' / ' + inPk;
}

const PKT = /^\[(.*?)\]\s+(\S+)\s+\|\s+(.*?)\s+->\s+(.*?)\s+\|\s+(\S+)/;
function pktHTML(p) {
    if (p.sys) return `<div class="pkt sys">${esc(p.sys)}</div>`;
    const out = p.dir === 'OUTGOING';
    return `<div class="pkt"><div>${esc(p.t)}</div><div class="${out ? 'out' : 'in'}">${out ? 'OUTGOING' : 'INCOMING'}</div><div>${esc(p.src)}</div><div>${esc(p.dst)}</div><div>${esc(p.proto)}</div></div>`;
}

function connectTraffic() {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/traffic');
    ws.onmessage = e => {
        const d = e.data;
        if (d[0] === '{') { const s = JSON.parse(d); setCapture(s.running, s.ip); return; }
        const m = PKT.exec(d);
        if (!m) { pktQ.push({ sys: d }); return; }
        pktQ.push({ t: m[1], dir: m[2], src: m[3], dst: m[4], proto: m[5] });
        pktCount++; totalPk++; lastPkt = Date.now();
        m[2] === 'OUTGOING' ? outPk++ : inPk++;
    };
    ws.onclose = () => setTimeout(connectTraffic, 2000);
}

async function startCapture(ip) {
    ip = (ip || $('monIp').value).trim();
    if (!ip) return;
    $('monIp').value = ip;
    $('monStart').disabled = true;
    const r = await post('/api/monitor/start?ip=' + encodeURIComponent(ip));
    if (!r.ok) { pktQ.push({ sys: '[ERR] ' + ((await r.json()).error || 'could not start capture') }); $('monStart').disabled = false; }
}

setInterval(() => {
    if (!pktQ.length) return;
    const box = $('console'), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    box.insertAdjacentHTML('beforeend', pktQ.splice(0).map(pktHTML).join(''));
    while (box.childElementCount > 500) box.firstChild.remove();
    if (atBottom) box.scrollTop = box.scrollHeight;
}, 250);

setInterval(() => {
    rate = pktCount; pktCount = 0; chip();
    if (CH.pps) {
        const d = CH.pps.data;
        d.labels.push(clock(Date.now())); d.datasets[0].data.push(rate);
        if (d.labels.length > 90) { d.labels.shift(); d.datasets[0].data.shift(); }
        CH.pps.update('none');
    }
    $('clock').textContent = new Date().toLocaleString('en-GB');
}, 1000);

/* ================= tabs + init ================= */
function switchTab(name) {
    $$('#tabs [data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + name));
    $('pageTitle').textContent = TITLES[name][0];
    $('pageSub').textContent = TITLES[name][1];
    if (name === 'dashboard' && map) setTimeout(() => map.invalidateSize(), 30);
}

window.addEventListener('DOMContentLoaded', () => {
    $$('#tabs [data-tab]').forEach(b => b.onclick = () => switchTab(b.dataset.tab));
    on('scanBtn', 'onclick', () => post('/api/live/' + (running ? 'stop' : 'start')));
    on('clearLive', 'onclick', () => post('/api/live/clear?scope=live'));
    on('clearHist', 'onclick', () => post('/api/live/clear?scope=history'));
    on('exportLive', 'onclick', () => exportCsv(live, 'bytar-connections.csv'));
    on('exportHist', 'onclick', () => exportCsv(hist, 'bytar-history.csv'));
    on('scanIpBtn', 'onclick', scanIp);
    on('scanIp', 'onkeydown', e => { if (e.key === 'Enter') scanIp(); });
    on('monStart', 'onclick', () => startCapture());
    on('monIp', 'onkeydown', e => { if (e.key === 'Enter') startCapture(); });
    on('monStop', 'onclick', () => post('/api/monitor/stop'));
    on('monClear', 'onclick', () => { $('console').innerHTML = ''; totalPk = outPk = inPk = 0; chip(); });
    on('drawerClose', 'onclick', () => $('drawer').classList.remove('open'));
    on('filter', 'oninput', reLive); on('stateFilter', 'onchange', reLive);
    on('showListen', 'onchange', reLive); on('onlyFailed', 'onchange', reLive);
    on('hfilter', 'oninput', reHist);
    addEventListener('keydown', e => { if (e.key === 'Escape') $('drawer').classList.remove('open'); });

    document.addEventListener('click', e => {
        const b = e.target.closest('.pop-detail'); if (b) { showIp(b.dataset.ip); return; }
        const f = e.target.closest('.feed-item'); if (f) showConn(f.dataset.key);
    }, true);

    safe('sorting', () => { initSort('liveTable', 'live'); initSort('histTable', 'hist'); });
    safe('map', initMap);
    safe('charts', initCharts);
    safe('live socket', connectLive);
    safe('traffic socket', connectTraffic);
    chip();
});

function setIpStats(s) {
    $('kpiScanned').textContent = s.scanned;
    $('kpiScannedSub').textContent = `${s.requests_today} requests today · ${s.cache_hits} cache hits`;
    $('kpiScanned').parentElement.title = `Total ipinfo requests: ${s.requests_total} (failed: ${s.requests_failed}). Unique IPs cached: ${s.scanned + s.failed_ips}.`;
}