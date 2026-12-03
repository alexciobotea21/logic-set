// Core: owns the Swift bridge process, the song state, queued jumps,
// and the HTTP + WebSocket server used by the desktop window and LAN clients.
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');

const UI_DIR = path.join(__dirname, '..', 'ui');
const TICKS_PER_BEAT = 960;

function createCore({ bridgePath, port = 8787, host = '0.0.0.0', settingsFile }) {
  const settings = Object.assign(
    {
      beatsPerBar: 4, divisionsPerBeat: 4, quantize: 'section',
      // 'mmc' = MMC Locate via the LogicSet MIDI source (~50 ms; needs Logic's
      // "Listen to MIDI Machine Control (MMC) input"), falls back to the dialog.
      // 'gotoPosition' / 'select' = Navigate > Go To > Position… dialog (0.3–2 s).
      navStrategy: 'mmc',
      activate: true,
      leadMs: 60,            // used until a few real jumps have been timed
      adaptiveLead: true,    // learn lead time from measured jump latency
      tempo: null,           // bpm for bar -> SMPTE; null = learn from MIDI clock
      fps: 25,               // must match Project Settings > Synchronization frame rate
      smpteStart: [1, 0, 0, 0], // SMPTE time of bar 1 ("Bar Position 1 1 1 1 plays at")
    },
    readJSON(settingsFile)
  );

  const state = {
    bridge: { trusted: false, logicRunning: false, midi: false, connected: false },
    markers: [],
    markerReason: null,
    position: { beats: 0, playing: false, source: null, bpm: null },
    currentIndex: -1,
    queued: null, // { index, atBeats }
    settings,
    lastError: null,
    lastJump: null, // { method, latencyMs }
  };

  // ---------- position math ----------
  const toBeats = (p) => {
    const [bar = 1, beat = 1, div = 1, tick = 1] = p;
    return (bar - 1) * settings.beatsPerBar + (beat - 1) + (div - 1) / settings.divisionsPerBeat + (tick - 1) / TICKS_PER_BEAT;
  };
  const lengthBeats = ([bar = 0, beat = 0, div = 0, tick = 1]) =>
    bar * settings.beatsPerBar + beat + div / settings.divisionsPerBeat + (tick - 1) / TICKS_PER_BEAT;
  const sections = () =>
    state.markers.map((m, i) => {
      const start = toBeats(m.position);
      const next = state.markers[i + 1];
      // Logic shows lengths as a duration, e.g. "0 0 0 1" = zero length (tick is 1-based).
      const lenBeats = m.length ? lengthBeats(m.length) : 0;
      const end = lenBeats > 0 ? start + lenBeats : next ? toBeats(next.position) : null;
      return { ...m, index: i, startBeats: start, endBeats: end };
    });
  const indexAt = (beats) => {
    let idx = -1;
    state.markers.forEach((m, i) => { if (toBeats(m.position) <= beats + 1e-6) idx = i; });
    return idx;
  };

  // ---------- bridge ----------
  let bridge = null;
  let restartTimer = null;
  const send = (obj) => bridge && bridge.stdin.writable && bridge.stdin.write(JSON.stringify(obj) + '\n');

  function startBridge() {
    if (!fs.existsSync(bridgePath)) {
      state.lastError = `Bridge binary missing at ${bridgePath}. Run "npm run build:bridge".`;
      broadcast();
      return;
    }
    bridge = spawn(bridgePath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    state.bridge.connected = true;
    send({ cmd: 'config', navStrategy: settings.navStrategy, activate: settings.activate });
    let buf = '';
    bridge.stdout.on('data', (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        try { onBridge(JSON.parse(line)); } catch { /* ignore partial/garbage */ }
      }
    });
    bridge.stderr.on('data', (d) => console.error('[bridge]', d.toString().trim()));
    bridge.on('exit', (code) => {
      state.bridge.connected = false;
      bridge = null;
      broadcast();
      clearTimeout(restartTimer);
      restartTimer = setTimeout(startBridge, 2000);
      console.warn(`[bridge] exited (${code}), restarting`);
    });
  }

  function onBridge(msg) {
    switch (msg.type) {
      case 'status':
        Object.assign(state.bridge, { trusted: msg.trusted, logicRunning: msg.logicRunning, midi: msg.midi });
        break;
      case 'markers':
        state.markers = msg.markers || [];
        state.markerReason = msg.reason || null;
        if (state.queued && state.queued.index >= state.markers.length) state.queued = null;
        break;
      case 'position': {
        const beats = msg.source === 'midi' ? msg.beats : toBeats(msg.barPosition);
        if (msg.bpm) learnTempo(msg.bpm);
        state.position = { beats, playing: !!msg.playing, source: msg.source, bpm: msg.bpm ?? state.position.bpm };
        checkLanding(beats);
        state.currentIndex = indexAt(beats);
        checkQueue();
        broadcastPosition();
        return;
      }
      case 'error':
        state.lastError = msg.message;
        console.error('[bridge]', msg.message);
        break;
      case 'log':
        console.log('[bridge]', msg.message);
        return;
    }
    broadcast();
  }

  // ---------- navigation ----------
  // ---------- tempo & SMPTE (for MMC Locate) ----------
  const bpmSamples = [];
  let learnedBpm = null;
  function learnTempo(bpm) {
    bpmSamples.push(bpm);
    if (bpmSamples.length > 40) bpmSamples.shift();
    if (bpmSamples.length >= 8) learnedBpm = Math.round(median(bpmSamples) * 10) / 10;
  }
  const tempo = () => settings.tempo || learnedBpm;
  function toSmpte(beats, bpm) {
    const fps = settings.fps;
    const [h = 0, m = 0, s = 0, f = 0] = settings.smpteStart;
    const t = h * 3600 + m * 60 + s + f / fps + (beats * 60) / bpm;
    const whole = Math.floor(t + 1e-9);
    const frames = (t - whole) * fps;
    const fr = Math.floor(frames + 1e-9);
    const sf = Math.min(99, Math.round((frames - fr) * 100));
    return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60, fr, sf];
  }

  // ---------- navigation ----------
  // Each jump is timed from send until the playhead reports the target; the
  // median of recent timings becomes the lead for queued jumps.
  const latency = { mmc: [], dialog: [] };
  let pending = null; // { index, target, method, sentAt, timer }
  let mmcFailures = 0;
  const useMmc = () => settings.navStrategy === 'mmc' && !!tempo() && mmcFailures < 2;

  function jumpNow(index) {
    const m = state.markers[index];
    if (!m) return;
    state.queued = null;
    state.lastError = null;
    const target = toBeats(m.position);
    if (useMmc()) {
      send({ cmd: 'mmc_locate', smpte: toSmpte(target, tempo()), fps: settings.fps });
      startPending(index, target, 'mmc', 1000);
    } else {
      send({ cmd: 'goto', position: m.position, index });
      startPending(index, target, 'dialog', 4000);
    }
  }

  function startPending(index, target, method, timeoutMs) {
    if (pending) clearTimeout(pending.timer);
    pending = { index, target, method, sentAt: Date.now() };
    pending.timer = setTimeout(() => {
      const p = pending; pending = null;
      if (p.method !== 'mmc') return;
      // MMC didn't land (Logic not listening to MMC, or tempo/SMPTE mismatch): use the dialog.
      mmcFailures++;
      console.warn(`[core] MMC jump to marker ${p.index} did not land; falling back to Go To Position`);
      if (mmcFailures >= 2) state.lastError = 'MMC jumps are not landing — check "Listen to MIDI Machine Control (MMC) input" in Logic\'s Synchronization settings, and the tempo/fps/SMPTE settings. Using Go To Position instead.';
      const m = state.markers[p.index];
      if (m) { send({ cmd: 'goto', position: m.position, index: p.index }); startPending(p.index, p.target, 'dialog', 4000); }
      broadcast();
    }, timeoutMs);
  }

  function checkLanding(beats) {
    if (!pending || Math.abs(beats - pending.target) > 0.3) return;
    const ms = Date.now() - pending.sentAt;
    clearTimeout(pending.timer);
    const list = latency[pending.method];
    list.push(ms); if (list.length > 5) list.shift();
    if (pending.method === 'mmc') mmcFailures = 0;
    state.lastJump = { method: pending.method, latencyMs: ms };
    pending = null;
    broadcast();
  }

  function leadMs() {
    const list = latency[useMmc() ? 'mmc' : 'dialog'];
    return settings.adaptiveLead && list.length ? median(list) : settings.leadMs;
  }

  function queueJump(index, mode = settings.quantize) {
    const { playing, beats } = state.position;
    if (!playing || mode === 'now' || !state.position.source) return jumpNow(index);
    let atBeats;
    if (mode === 'bar') {
      atBeats = (Math.floor(beats / settings.beatsPerBar + 1e-6) + 1) * settings.beatsPerBar;
    } else {
      const cur = sections()[state.currentIndex];
      atBeats = cur && cur.endBeats != null ? cur.endBeats : (Math.floor(beats / settings.beatsPerBar) + 1) * settings.beatsPerBar;
    }
    // Toggle off if same target is clicked again.
    if (state.queued && state.queued.index === index) state.queued = null;
    else state.queued = { index, atBeats, mode };
    broadcast();
  }

  function checkQueue() {
    const q = state.queued;
    if (!q || !state.position.playing) return;
    const bpm = state.position.bpm || tempo() || 120;
    const leadBeats = (leadMs() / 1000) * (bpm / 60);
    if (state.position.beats >= q.atBeats - leadBeats) jumpNow(q.index);
  }

  function handleCommand(c) {
    switch (c.cmd) {
      case 'jump': return c.now ? jumpNow(c.index) : queueJump(c.index, c.mode);
      case 'next': return queueJump(Math.min(state.currentIndex + 1, state.markers.length - 1), c.mode);
      case 'prev': return jumpNow(Math.max(state.currentIndex - 1, 0));
      case 'restart': return jumpNow(Math.max(state.currentIndex, 0));
      case 'cancel': state.queued = null; return broadcast();
      case 'play': case 'stop': case 'toggle': return send({ cmd: c.cmd });
      case 'refresh': return send({ cmd: 'refresh' });
      case 'settings': {
        const allowed = ['beatsPerBar', 'divisionsPerBeat', 'quantize', 'navStrategy', 'activate', 'leadMs',
          'adaptiveLead', 'tempo', 'fps', 'smpteStart'];
        for (const k of allowed) if (k in c.settings) settings[k] = c.settings[k];
        mmcFailures = 0;
        writeJSON(settingsFile, settings);
        send({ cmd: 'config', navStrategy: settings.navStrategy, activate: settings.activate });
        return broadcast();
      }
    }
  }

  // ---------- server ----------
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(UI_DIR, rel));
    if (!file.startsWith(UI_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify(snapshot()));
    ws.on('message', (data) => { try { handleCommand(JSON.parse(data)); } catch (e) { console.error(e); } });
  });

  function snapshot() {
    return { type: 'state', ...state, sections: sections(), lanUrls: lanUrls() };
  }
  function broadcast() {
    const s = JSON.stringify(snapshot());
    wss.clients.forEach((c) => c.readyState === 1 && c.send(s));
  }
  let lastPosSent = 0;
  function broadcastPosition() {
    const now = Date.now();
    if (now - lastPosSent < 40) return;
    lastPosSent = now;
    const s = JSON.stringify({ type: 'position', position: state.position, currentIndex: state.currentIndex, queued: state.queued });
    wss.clients.forEach((c) => c.readyState === 1 && c.send(s));
  }
  function lanUrls() {
    if (host === '127.0.0.1' || host === 'localhost') return [];
    return Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => `http://${i.address}:${port}`);
  }

  return {
    start: () => new Promise((resolve) => {
      startBridge();
      server.listen(port, host, () => resolve({ url: `http://127.0.0.1:${port}`, lan: lanUrls() }));
    }),
    stop: () => { clearTimeout(restartTimer); if (bridge) { bridge.removeAllListeners('exit'); bridge.kill(); } server.close(); },
    handleCommand,
  };
}

function median(a) { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }
function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } }
function writeJSON(f, o) { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); } catch (e) { console.error(e); } }

module.exports = { createCore };
