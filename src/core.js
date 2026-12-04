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
// Below this, Logic ignores a newly set cycle for the coming jump point (measured ~0.35–0.42 s).
const LOGIC_MIN_ARM_S = 0.45;

function createCore({ bridgePath, port = 8787, host = '0.0.0.0', settingsFile }) {
  const settings = Object.assign(
    {
      beatsPerBar: 4, divisionsPerBeat: 4, quantize: 'section',
      // 'mmc' = MMC Locate via the LogicSet MIDI source (~50 ms; needs Logic's
      // "Listen to MIDI Machine Control (MMC) input"), falls back to the dialog.
      // 'gotoPosition' / 'select' = Navigate > Go To > Position… dialog (0.3–2 s).
      // Queued jumps use Logic's own cycle (left = target, right = jump point; swapped
      // = skip cycle), armed ahead of time: Logic jumps sample-accurately, no gap.
      seamless: true,
      // Logic commits its audio ~1.6–2 s ahead (measured): a cycle armed later than
      // this lets the old section leak through for ~1.5 s. Later clicks move to the
      // next bar line ('defer', clean) or jump on time with a short leak ('onTime').
      minArmMs: 2100,
      lateClicks: 'defer',
      // The display runs behind Logic's MIDI clock so it matches what you hear:
      // Logic's audio leaves ~50 ms after its clock (measured, with PDC on), plus the
      // output device's latency, which the bridge reports and is added automatically.
      visualDelayMs: 50,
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
    project: null,  // { tempo, signature: [num, den], division } read from Logic
    outputLatencyMs: 0, // default output device latency (from the bridge)
  };

  // ---------- position math ----------
  // Internal unit: quarter notes ("beats"), the same unit as MIDI clock / SPP.
  // Logic positions are bar / beat (the signature's denominator) / division / tick
  // (960 ticks per quarter). The meter comes from Logic's LCD when it can be read.
  const meter = () => {
    const p = state.project;
    const num = p ? p.signature[0] : settings.beatsPerBar;
    const den = p ? p.signature[1] : 4;
    const division = p ? p.division : settings.divisionsPerBeat * 4;
    return { num, den, division, qBar: (num * 4) / den, qBeat: 4 / den, qDiv: 4 / division };
  };
  const toBeats = (p) => {
    const [bar = 1, beat = 1, div = 1, tick = 1] = p;
    const m = meter();
    return (bar - 1) * m.qBar + (beat - 1) * m.qBeat + (div - 1) * m.qDiv + (tick - 1) / TICKS_PER_BEAT;
  };
  const toBarPos = (beats) => {
    const m = meter();
    let r = Math.max(0, beats) + 1e-9;
    const bar = Math.floor(r / m.qBar) + 1; r -= (bar - 1) * m.qBar;
    const beat = Math.floor(r / m.qBeat) + 1; r -= (beat - 1) * m.qBeat;
    const div = Math.floor(r / m.qDiv) + 1; r -= (div - 1) * m.qDiv;
    const tick = Math.min(Math.round(m.qDiv * TICKS_PER_BEAT), Math.floor(r * TICKS_PER_BEAT) + 1);
    return [bar, beat, div, tick];
  };
  const lengthBeats = ([bar = 0, beat = 0, div = 0, tick = 1]) => {
    const m = meter();
    return bar * m.qBar + beat * m.qBeat + div * m.qDiv + (tick - 1) / TICKS_PER_BEAT;
  };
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
        let beats = msg.source === 'midi' ? msg.beats : toBeats(msg.barPosition);
        // MIDI positions are as of the packet's arrival; bring them up to now.
        if (msg.source === 'midi' && msg.playing && msg.age > 0 && msg.age < 0.2) beats += msg.age * ((tempo() || msg.bpm || 120) / 60);
        if (msg.bpm) learnTempo(msg.bpm);
        const prev = state.position.beats;
        const wasPlaying = state.position.playing;
        state.position = { beats, playing: !!msg.playing, source: msg.source, bpm: msg.bpm ?? state.position.bpm };
        checkLanding(beats);
        state.currentIndex = indexAt(beats);
        // Logic sends a brief Stop/Continue when it cycles or the cycle is toggled:
        // only drop the queue if playback really stopped.
        if (wasPlaying && !state.position.playing && state.queued) {
          clearTimeout(stopTimer);
          stopTimer = setTimeout(() => { if (!state.position.playing && state.queued) cancelQueue(); }, 700);
        }
        const changed = checkQueue(prev);
        if (changed) broadcast(); else broadcastPosition();
        return;
      }
      case 'project': {
        const p = { tempo: msg.tempo, signature: msg.signature, division: msg.division };
        const meterChanged = !state.project || String(state.project.signature) !== String(p.signature) || state.project.division !== p.division;
        state.project = p;
        if (!meterChanged) { broadcastPosition(true); return; }
        break; // positions of everything change: full broadcast
      }
      case 'audio':
        state.outputLatencyMs = msg.outputLatencyMs;
        break;
      case 'cycle': {
        const q = state.queued;
        if (q && q.cycle === 'arming' && msg.left) {
          if (msg.armed) q.cycle = 'armed';
          else { q.cycle = 'none'; disarm(); } // fall back to a timed jump
        }
        break;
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
  // Manual override, else Logic's project tempo (exact), else estimated from MIDI clock.
  const tempo = () => settings.tempo || (state.project && state.project.tempo) || learnedBpm;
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
    disarm();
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
      const { qBar } = meter();
      atBeats = (Math.floor(beats / qBar + 1e-6) + 1) * qBar;
    } else {
      const cur = sections()[state.currentIndex];
      const { qBar } = meter();
      atBeats = cur && cur.endBeats != null ? cur.endBeats : (Math.floor(beats / qBar) + 1) * qBar;
    }
    // Toggle off if same target is clicked again.
    if (state.queued && state.queued.index === index) return cancelQueue();
    const target = toBeats(state.markers[index].position);
    const bpm = tempo() || state.position.bpm || 120;
    const secsTo = (b) => ((b - beats) * 60) / bpm;
    const minArm = Math.max(0.5, settings.minArmMs / 1000);
    let deferred = false;
    if (settings.seamless && Math.abs(target - atBeats) > 1e-3 && secsTo(atBeats) < minArm) {
      // Logic has already committed the audio up to ~2 s ahead (measured), so a cycle
      // set later than that leaks the old section's audio, and under ~0.45 s Logic
      // doesn't jump at all. Default: move the jump to the next bar line that is far
      // enough ahead (always clean). 'onTime': arm anyway, accepting a short leak.
      const lateOk = settings.lateClicks === 'onTime' && secsTo(atBeats) > LOGIC_MIN_ARM_S;
      if (!lateOk) {
        const { qBar } = meter();
        while (secsTo(atBeats) < minArm) atBeats += qBar;
        deferred = true;
      }
    }
    const q = { index, atBeats, mode, target, cycle: 'none', deferred };
    if (Math.abs(target - atBeats) < 1e-3) {
      q.cycle = 'natural'; // playback reaches the target on its own
      disarm();
    } else if (settings.seamless && secsTo(atBeats) > LOGIC_MIN_ARM_S) {
      q.cycle = 'arming';
      cycleActive = true;
      send({ cmd: 'arm_cycle', left: state.markers[index].position, right: toBarPos(atBeats) });
    } else disarm(); // timed jump (seamless off)
    state.queued = q;
    broadcast();
  }

  // ---------- seamless (cycle) jumps ----------
  let cycleActive = false;
  let stopTimer = null;
  function disarm() {
    if (!cycleActive) return;
    cycleActive = false;
    send({ cmd: 'disarm_cycle' });
  }
  function cancelQueue() {
    state.queued = null;
    disarm();
    broadcast();
  }

  /** Returns true when the queue changed (needs a full broadcast). */
  function checkQueue(prevBeats) {
    const q = state.queued;
    if (!q) return false;
    const { beats } = state.position;
    const bpm = tempo() || state.position.bpm || 120;
    if (q.cycle === 'armed' || q.cycle === 'arming') {
      // Logic did the jump: the playhead leapt to the target (checked even while
      // "stopped", since the jump arrives inside a Stop/Continue blip).
      if (Math.abs(beats - prevBeats) > 0.75 && Math.abs(beats - q.target) < 0.75) {
        state.queued = null;
        disarm();
        state.lastJump = { method: 'cycle', latencyMs: 0 };
        return true;
      }
    }
    if (!state.position.playing) return false;
    if (q.cycle === 'natural') {
      if (beats >= q.atBeats - 1e-3) { state.queued = null; return true; }
      return false;
    }
    if (q.cycle === 'armed' || q.cycle === 'arming') {
      // Missed it (armed too late or cycle changed by hand): jump right away.
      if (beats > q.atBeats + 0.5) {
        // Logic didn't take the cycle in time: re-arm for the next clean bar line.
        const { qBar } = meter();
        const minArm = Math.max(0.5, settings.minArmMs / 1000);
        let at = q.atBeats;
        while (((at - beats) * 60) / bpm < minArm) at += qBar;
        if (Math.abs(q.target - at) < 1e-3) { q.cycle = 'natural'; q.atBeats = at; disarm(); return true; }
        q.atBeats = at; q.deferred = true; q.cycle = 'arming'; cycleActive = true;
        send({ cmd: 'arm_cycle', left: state.markers[q.index].position, right: toBarPos(at) });
        return true;
      }
      return false;
    }
    const leadBeats = (leadMs() / 1000) * (bpm / 60);
    if (beats >= q.atBeats - leadBeats) { jumpNow(q.index); return true; }
    return false;
  }

  function handleCommand(c) {
    switch (c.cmd) {
      case 'jump': return c.now ? jumpNow(c.index) : queueJump(c.index, c.mode);
      case 'next': return queueJump(Math.min(state.currentIndex + 1, state.markers.length - 1), c.mode);
      case 'prev': return jumpNow(Math.max(state.currentIndex - 1, 0));
      case 'restart': return jumpNow(Math.max(state.currentIndex, 0));
      case 'cancel': return cancelQueue();
      case 'play': case 'stop': case 'toggle': return send({ cmd: c.cmd });
      case 'refresh': return send({ cmd: 'refresh' });
      case 'settings': {
        const allowed = ['beatsPerBar', 'divisionsPerBeat', 'quantize', 'navStrategy', 'activate', 'leadMs',
          'adaptiveLead', 'tempo', 'fps', 'smpteStart', 'seamless', 'minArmMs', 'visualDelayMs', 'lateClicks'];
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
    return { type: 'state', ...state, sections: sections(), lanUrls: lanUrls(), tempo: tempo(), meter: meter() };
  }
  function broadcast() {
    const s = JSON.stringify(snapshot());
    wss.clients.forEach((c) => c.readyState === 1 && c.send(s));
  }
  let lastPosSent = 0;
  function broadcastPosition(force = false) {
    const now = Date.now();
    if (!force && now - lastPosSent < 40) return;
    lastPosSent = now;
    const s = JSON.stringify({ type: 'position', position: state.position, currentIndex: state.currentIndex, queued: state.queued, tempo: tempo(), meter: meter() });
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
    stop: () => {
      clearTimeout(restartTimer);
      if (bridge) {
        // Closing stdin lets the bridge restore Logic's locators/cycle before exiting.
        const b = bridge; b.removeAllListeners('exit'); b.stdin.end();
        setTimeout(() => b.kill(), 1500).unref();
      }
      server.close();
    },
    handleCommand,
  };
}

function median(a) { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }
function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } }
function writeJSON(f, o) { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); } catch (e) { console.error(e); } }

module.exports = { createCore };
