// Core: owns the Swift bridge process, songs / setlist / arrangement state, queued
// jumps, loops, and the HTTP + WebSocket server used by the window and LAN clients.
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const { parseSongs, resolveSetlist, locate, newId } = require('./songs');

const UI_DIR = path.join(__dirname, '..', 'ui');
const TICKS_PER_BEAT = 960;
// Below this, Logic ignores a newly set cycle for the coming jump point (measured ~0.35–0.42 s).
const LOGIC_MIN_ARM_S = 0.45;

const DEFAULT_SETTINGS = {
  beatsPerBar: 4, divisionsPerBeat: 4, quantize: 'section',
  // Queued jumps use Logic's own cycle (left = target, right = jump point; swapped
  // = skip cycle), armed ahead of time: Logic jumps sample-accurately, no gap.
  seamless: true,
  // Logic commits its audio ~1.6–2 s ahead (measured): a cycle armed later than
  // this lets the old section leak through for ~1.5 s. Later clicks move to the
  // next bar line ('defer', clean) or jump on time with a short leak ('onTime').
  minArmMs: 2100,
  lateClicks: 'defer',
  // Play the song's arrangement: at the end of each section, continue with the next
  // section in the arrangement (seamless jump when it isn't the next one anyway).
  follow: true,
  // At the end of a song's arrangement: 'stop' (and cue the next song), 'next'
  // (play straight into the next song of the setlist) or 'continue' (do nothing).
  songEnd: 'stop',
  loopKey: 'l',                     // in-app key that toggles the loop
  loopShortcut: 'Control+Alt+L',    // global shortcut (works while Logic is in front)
  // The display runs behind Logic's MIDI clock so it matches what you hear:
  // Logic's audio leaves ~50 ms after its clock (measured, with PDC on), plus the
  // output device's latency, which the bridge reports and is added automatically.
  visualDelayMs: 50,
  // 'mmc' = MMC Locate via the LogicSet MIDI source (~50 ms; needs Logic's
  // "Listen to MIDI Machine Control (MMC) input"), falls back to the dialog.
  // 'gotoPosition' / 'select' = Navigate > Go To > Position… dialog (0.3–2 s).
  navStrategy: 'mmc',
  activate: true,
  leadMs: 60,            // used until a few real jumps have been timed
  adaptiveLead: true,    // learn lead time from measured jump latency
  tempo: null,           // bpm override; null = read from Logic (then MIDI clock)
  fps: 25,               // must match Project Settings > Synchronization frame rate
  smpteStart: [1, 0, 0, 0], // SMPTE time of bar 1 ("Bar Position 1 1 1 1 plays at")
};
const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);

function createCore({ bridgePath, port = 8787, host = '0.0.0.0', settingsFile, setlistsFile, onSettings }) {
  const settings = Object.assign({}, DEFAULT_SETTINGS, readJSON(settingsFile));
  setlistsFile = setlistsFile || path.join(path.dirname(settingsFile), 'setlists.json');
  const setlists = readJSON(setlistsFile); // { [projectName]: { order, arrangements } }

  const state = {
    bridge: { trusted: false, logicRunning: false, midi: false, connected: false },
    markers: [],
    markerReason: null,
    position: { beats: 0, playing: false, source: null, bpm: null },
    setlist: [],          // resolved songs with arrangement entries
    play: { songKey: null, entryId: null, sectionKey: null }, // what is playing now
    queued: null,         // { kind: 'manual'|'auto', target, atBeats, cycle, deferred, action? }
    loop: { on: false },  // { on, songKey, entryId, sectionKey, name, startBeats, endBeats, armed, passes }
    settings,
    lastError: null,
    lastJump: null,       // { method, latencyMs }
    project: null,        // { tempo, signature: [num, den], division, name } read from Logic
    outputLatencyMs: 0,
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
  const bpmNow = () => tempo() || state.position.bpm || 120;
  const secsTo = (b) => ((b - state.position.beats) * 60) / bpmNow();

  // ---------- songs / setlist ----------
  const projectKey = () => (state.project && state.project.name) || 'default';
  const store = () => (setlists[projectKey()] ||= { order: [], arrangements: {} });
  const saveStore = () => writeJSON(setlistsFile, setlists);

  function rebuild() {
    const songs = parseSongs(state.markers, { toBeats, lengthBeats, toBarPos, projectName: state.project && state.project.name });
    state.setlist = resolveSetlist(songs, store());
    // Keep the play pointer if its entry still exists; otherwise re-track.
    const cur = currentEntry();
    if (!cur || cur.entry.key !== state.play.sectionKey) { state.play = { songKey: null, entryId: null, sectionKey: null }; track(); }
    if (state.queued && !findEntry(state.queued.target.songKey, state.queued.target.entryId)) state.queued = null;
    if (state.loop.on && !state.setlist.some((s) => s.sections.some((x) => x.key === state.loop.sectionKey))) loopOff();
  }
  const songByKey = (k) => state.setlist.find((s) => s.key === k);
  function findEntry(songKey, entryId) {
    const song = songByKey(songKey);
    if (!song) return null;
    const idx = song.entries.findIndex((e) => e.id === entryId);
    return idx < 0 ? null : { song, entry: song.entries[idx], idx };
  }
  const currentEntry = () => findEntry(state.play.songKey, state.play.entryId);
  const targetOf = (song, entry) => ({
    songKey: song.key, entryId: entry.id, sectionKey: entry.key, name: entry.name, songName: song.name,
    beats: entry.startBeats, pos: entry.position, markerIndex: entry.markerIndex,
  });

  /** Follow the playhead: which song/section/arrangement entry is playing. */
  function track() {
    if (pending) return; // a jump is on its way: the pointer already shows its target
    const { song, section } = locate(state.setlist, state.position.beats);
    if (!song || !section) {
      if (state.play.sectionKey) state.play = { songKey: song ? song.key : null, entryId: null, sectionKey: null };
      return;
    }
    if (state.play.songKey === song.key && state.play.sectionKey === section.key) return; // unchanged
    let entry = null;
    const cur = currentEntry();
    if (cur && cur.song.key === song.key) {
      const next = cur.song.entries[cur.idx + 1];
      if (next && next.key === section.key) entry = next; // natural step in the arrangement
    }
    if (!entry) entry = song.entries.find((e) => e.key === section.key) || null;
    state.play = { songKey: song.key, entryId: entry ? entry.id : null, sectionKey: section.key };
  }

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
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        try { onBridge(msg); } catch (e) { console.error('[core]', e); }
      }
    });
    bridge.stderr.on('data', (d) => console.error('[bridge]', d.toString().trim()));
    bridge.on('exit', (code) => {
      state.bridge.connected = false;
      bridge = null;
      cycleActive = false;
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
        rebuild();
        break;
      case 'position': return onPosition(msg);
      case 'project': {
        const p = { tempo: msg.tempo, signature: msg.signature, division: msg.division, name: msg.name || '' };
        const old = state.project;
        state.project = p;
        const changed = !old || String(old.signature) !== String(p.signature) || old.division !== p.division || old.name !== p.name;
        if (!changed) { broadcastPosition(true); return; }
        rebuild(); // positions or the stored setlist change
        break;
      }
      case 'audio':
        state.outputLatencyMs = msg.outputLatencyMs;
        break;
      case 'cycle': {
        const q = state.queued;
        if (q && q.cycle === 'arming' && msg.left) {
          if (msg.armed) q.cycle = 'armed';
          else { q.cycle = 'none'; disarm(); } // fall back to a timed jump
        } else if (!q && state.loop.on && msg.left) {
          state.loop.armed = !!msg.armed;
          if (!msg.armed) { state.lastError = 'Could not set Logic\'s cycle for the loop'; state.loop = { on: false }; }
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

  function onPosition(msg) {
    let beats = msg.source === 'midi' ? msg.beats : toBeats(msg.barPosition);
    // MIDI positions are as of the packet's arrival; bring them up to now.
    if (msg.source === 'midi' && msg.playing && msg.age > 0 && msg.age < 0.2) beats += msg.age * ((tempo() || msg.bpm || 120) / 60);
    if (msg.bpm) learnTempo(msg.bpm);
    const prev = state.position.beats;
    const wasPlaying = state.position.playing;
    state.position = { beats, playing: !!msg.playing, source: msg.source, bpm: msg.bpm ?? state.position.bpm };
    const before = JSON.stringify([state.play, state.queued, state.loop]);

    checkLanding(beats);
    checkQueue(prev, wasPlaying);
    checkLoop(prev);
    // Right at an armed jump point a position report can run slightly past it before
    // Logic's jump shows up: don't treat that as having moved on.
    const q = state.queued;
    const L = state.loop;
    const holding = (q && (q.stopSent || ((q.cycle === 'armed' || q.cycle === 'arming') && beats >= q.atBeats - 1e-3 && beats < q.atBeats + 0.5)))
      || (L.on && L.armed && beats >= L.endBeats - 1e-3 && beats < L.endBeats + 0.25);
    if (!holding) { track(); planAuto(); }
    // Logic sends a brief Stop/Continue when it cycles or the cycle is toggled:
    // only drop a manual queue if playback really stopped.
    if (wasPlaying && !state.position.playing && state.queued) {
      clearTimeout(stopTimer);
      stopTimer = setTimeout(() => {
        const q = state.queued;
        if (!state.position.playing && q && !(q.action === 'stop' && q.stopSent)) cancelQueue();
      }, 700);
    }
    if (JSON.stringify([state.play, state.queued, state.loop]) !== before) broadcast();
    else broadcastPosition();
  }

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

  // ---------- immediate jumps (MMC / Go To Position) ----------
  // Each jump is timed from send until the playhead reports the target; the
  // median of recent timings becomes the lead for timed queued jumps.
  const latency = { mmc: [], dialog: [] };
  let pending = null; // { target, method, sentAt, timer }
  let mmcFailures = 0;
  const useMmc = () => settings.navStrategy === 'mmc' && !!tempo() && mmcFailures < 2;

  function jumpNow(target, { keepLoop = false } = {}) {
    if (!target) return;
    state.queued = null;
    if (!keepLoop && state.loop.on) state.loop = { on: false };
    disarm();
    state.lastError = null;
    if (!state.position.playing) setPlay(target); // stopped: the pointer moves right away
    if (useMmc()) {
      send({ cmd: 'mmc_locate', smpte: toSmpte(target.beats, tempo()), fps: settings.fps });
      startPending(target, 'mmc', 1000);
    } else {
      send({ cmd: 'goto', position: target.pos, index: target.markerIndex });
      startPending(target, 'dialog', 4000);
    }
    broadcast();
  }

  function startPending(target, method, timeoutMs) {
    if (pending) clearTimeout(pending.timer);
    pending = { target, method, sentAt: Date.now(), from: state.position.beats };
    pending.timer = setTimeout(() => {
      const p = pending; pending = null;
      if (p.method !== 'mmc') return;
      // MMC didn't land (Logic not listening to MMC, or tempo/SMPTE mismatch): use the dialog.
      mmcFailures++;
      console.warn(`[core] MMC jump to ${p.target.name} did not land; falling back to Go To Position`);
      if (mmcFailures >= 2) state.lastError = 'MMC jumps are not landing — check "Listen to MIDI Machine Control (MMC) input" in Logic\'s Synchronization settings, and the tempo/fps/SMPTE settings. Using Go To Position instead.';
      send({ cmd: 'goto', position: p.target.pos, index: p.target.markerIndex });
      startPending(p.target, 'dialog', 4000);
      broadcast();
    }, timeoutMs);
  }

  function checkLanding(beats) {
    if (!pending || Math.abs(beats - pending.target.beats) > 0.3) return;
    // Near the target already when sent (e.g. stopped just before it): wait for the move.
    if (Math.abs(beats - pending.from) < 0.005 && Math.abs(pending.from - pending.target.beats) > 0.002) return;
    const ms = Date.now() - pending.sentAt;
    clearTimeout(pending.timer);
    const list = latency[pending.method];
    list.push(ms); if (list.length > 5) list.shift();
    if (pending.method === 'mmc') mmcFailures = 0;
    state.lastJump = { method: pending.method, latencyMs: ms };
    setPlay(pending.target);
    pending = null;
  }

  function leadMs() {
    const list = latency[useMmc() ? 'mmc' : 'dialog'];
    return settings.adaptiveLead && list.length ? median(list) : settings.leadMs;
  }

  function setPlay(target) {
    state.play = { songKey: target.songKey, entryId: target.entryId, sectionKey: target.sectionKey };
  }

  // ---------- queued jumps ----------
  /** Jump point for a manual queue: end of the current section, or the next bar. */
  function jumpPoint(mode) {
    const { beats } = state.position;
    const { qBar } = meter();
    const nextBar = (Math.floor(beats / qBar + 1e-6) + 1) * qBar;
    if (mode === 'bar') return nextBar;
    const cur = currentEntry();
    const { section } = locate(state.setlist, beats);
    const end = cur ? cur.entry.endBeats : section ? section.endBeats : null;
    return end != null && end > beats ? end : nextBar;
  }

  function queueJump(target, { mode = settings.quantize, kind = 'manual', fromEntry = null, atBeats: autoAt } = {}) {
    if (!target) return;
    const { playing } = state.position;
    if (kind === 'manual') {
      if (!playing || mode === 'now' || !state.position.source) return jumpNow(target);
      // Clicking the queued target again cancels it.
      if (state.queued && state.queued.kind === 'manual' && state.queued.target.entryId === target.entryId) return cancelQueue();
      if (state.loop.on) { state.loop = { on: false }; } // a jump releases the loop
    }
    let atBeats = kind === 'manual' ? jumpPoint(mode || settings.quantize) : autoAt;
    const late = kind === 'manual' ? settings.lateClicks : 'onTime';
    let deferred = false;
    const minArm = Math.max(0.5, settings.minArmMs / 1000);
    // The arrangement never defers (it must leave the section on time); a jump planned
    // too late for the cycle falls back to a timed jump below.
    if (kind === 'manual' && settings.seamless && Math.abs(target.beats - atBeats) > 1e-3 && secsTo(atBeats) < minArm) {
      // Logic has already committed the audio up to ~2 s ahead (measured), so a cycle
      // set later than that leaks the old section's audio, and under ~0.45 s Logic
      // doesn't jump at all. Manual default: move the jump to the next bar line that is
      // far enough ahead (always clean). 'onTime' (and the arrangement): arm anyway.
      if (!(late === 'onTime' && secsTo(atBeats) > LOGIC_MIN_ARM_S)) {
        const { qBar } = meter();
        while (secsTo(atBeats) < minArm) atBeats += qBar;
        deferred = true;
      }
    }
    const q = { kind, target, atBeats, cycle: 'none', deferred, fromEntry };
    state.queued = q;
    if (Math.abs(target.beats - atBeats) < 1e-3) {
      q.cycle = 'natural'; // playback reaches the target on its own
      disarm();
    } else if (settings.seamless && secsTo(atBeats) > LOGIC_MIN_ARM_S) {
      q.cycle = 'arming';
      cycleActive = true;
      send({ cmd: 'arm_cycle', left: target.pos, right: toBarPos(atBeats) });
    } else disarm(); // timed jump (seamless off)
    broadcast();
  }

  // ---------- arrangement following ----------
  /** Plan the jump to the next arrangement entry at the end of the current one. */
  function planAuto() {
    if (!settings.follow || state.loop.on || !state.position.playing) return;
    const q = state.queued;
    if (q && (q.kind !== 'auto' || q.stopSent)) return; // a sent stop completes with its cue
    const cur = currentEntry();
    if (!cur) { if (q) cancelQueue(false); return; }
    if (q && q.fromEntry === cur.entry.id) return; // already planned
    const at = cur.entry.endBeats;
    if (at == null || at <= state.position.beats) { if (q) cancelQueue(false); return; }
    let song = cur.song, next = song.entries[cur.idx + 1];
    if (!next) {
      if (settings.songEnd === 'continue') { if (q) cancelQueue(false); return; }
      const si = state.setlist.indexOf(song);
      const nextSong = state.setlist.slice(si + 1).find((s) => s.entries.length);
      if (settings.songEnd === 'stop') {
        // Stop at the end and cue the next song (or this song's start).
        const cueSong = nextSong || song;
        state.queued = { kind: 'auto', action: 'stop', target: targetOf(cueSong, cueSong.entries[0]), atBeats: at, cycle: 'none', fromEntry: cur.entry.id };
        disarm();
        return;
      }
      if (!nextSong) { if (q) cancelQueue(false); return; }
      song = nextSong; next = nextSong.entries[0];
    }
    queueJump(targetOf(song, next), { kind: 'auto', fromEntry: cur.entry.id, atBeats: at });
  }

  // ---------- seamless (cycle) state ----------
  let cycleActive = false;
  let stopTimer = null;
  const stopLatency = []; // ms from sending Stop until Logic reports it stopped
  function disarm() {
    if (!cycleActive) return;
    cycleActive = false;
    send({ cmd: 'disarm_cycle' });
  }
  function cancelQueue(doBroadcast = true) {
    state.queued = null;
    if (!state.loop.on) disarm();
    if (doBroadcast) broadcast();
  }

  function landQueued(method) {
    const q = state.queued;
    state.queued = null;
    disarm();
    setPlay(q.target);
    state.lastJump = { method, latencyMs: 0 };
  }

  function checkQueue(prevBeats, wasPlaying) {
    const q = state.queued;
    if (!q) return;
    const { beats, playing } = state.position;
    if (q.cycle === 'armed' || q.cycle === 'arming') {
      // Logic did the jump: the playhead leapt to the target (checked even while
      // "stopped", since the jump arrives inside a Stop/Continue blip).
      if (Math.abs(beats - prevBeats) > 0.75 && Math.abs(beats - q.target.beats) < 0.75) return landQueued('cycle');
    }
    if (q.action === 'stop') {
      if (q.stopSent && !playing) {
        const ms = Date.now() - q.stopSentAt;
        if (ms > 0 && ms < 1000) { stopLatency.push(ms); if (stopLatency.length > 5) stopLatency.shift(); }
        state.queued = null; jumpNow(q.target); return;
      }
      // Stop early by the measured stop latency, so nothing of what follows sounds.
      const lead = ((stopLatency.length ? median(stopLatency) : 120) / 1000) * (bpmNow() / 60);
      if (playing && !q.stopSent && beats >= q.atBeats - lead) { q.stopSent = true; q.stopSentAt = Date.now(); send({ cmd: 'stop' }); }
      return;
    }
    if (!playing) return;
    if (q.cycle === 'natural') {
      if (beats >= q.atBeats - 1e-3) landQueued('natural');
      return;
    }
    if (q.cycle === 'armed' || q.cycle === 'arming') {
      if (beats > q.atBeats + 0.5) {
        // Logic didn't take the cycle in time: re-arm for the next clean bar line.
        const { qBar } = meter();
        const minArm = Math.max(0.5, settings.minArmMs / 1000);
        let at = q.atBeats;
        while (secsTo(at) < minArm) at += qBar;
        q.atBeats = at; q.deferred = true;
        if (Math.abs(q.target.beats - at) < 1e-3) { q.cycle = 'natural'; disarm(); return; }
        q.cycle = 'arming'; cycleActive = true;
        send({ cmd: 'arm_cycle', left: q.target.pos, right: toBarPos(at) });
      }
      return;
    }
    const leadBeats = (leadMs() / 1000) * (bpmNow() / 60);
    if (beats >= q.atBeats - leadBeats) jumpNow(q.target, { keepLoop: true });
  }

  // ---------- loop ----------
  function loopOn() {
    const { song, section } = locate(state.setlist, state.position.beats);
    if (!section) { state.lastError = 'Nothing to loop here (before the first marker).'; return broadcast(); }
    if (section.endBeats == null) { state.lastError = `"${section.name}" has no end (last marker without a length), so it can't be looped.`; return broadcast(); }
    state.queued = null;
    const cur = currentEntry();
    state.loop = {
      on: true, songKey: song.key, entryId: cur && cur.entry.key === section.key ? cur.entry.id : null,
      sectionKey: section.key, name: section.name, startBeats: section.startBeats, endBeats: section.endBeats,
      armed: false, passes: 0,
    };
    // Too close to the end for Logic to take the cycle this pass: jump back on time
    // (MMC, ~0.3 s gap) once; the cycle handles every pass after that seamlessly.
    if (state.position.playing && secsTo(section.endBeats) < LOGIC_MIN_ARM_S + 0.05) state.loop.timed = true;
    state.lastError = null;
    cycleActive = true;
    send({ cmd: 'arm_cycle', left: section.position, right: toBarPos(section.endBeats) });
    broadcast();
  }
  const loopTarget = () => {
    const L = state.loop;
    return { songKey: L.songKey, entryId: L.entryId, sectionKey: L.sectionKey, name: L.name, beats: L.startBeats, pos: toBarPos(L.startBeats), markerIndex: null };
  };
  function loopJumpBack() {
    const t = loopTarget();
    if (useMmc()) { send({ cmd: 'mmc_locate', smpte: toSmpte(t.beats, tempo()), fps: settings.fps }); startPending(t, 'mmc', 1000); }
    else { send({ cmd: 'goto', position: t.pos }); startPending(t, 'dialog', 4000); }
  }
  function loopOff() {
    if (!state.loop.on) return;
    state.loop = { on: false };
    disarm();
    broadcast();
  }
  function checkLoop(prevBeats) {
    const L = state.loop;
    if (!L.on) return;
    const { beats } = state.position;
    // Wrapped to the start (checked even while "stopped": Logic's jump arrives in a Stop/Continue blip).
    if (beats - prevBeats < -0.75 && Math.abs(beats - L.startBeats) < 0.75) { L.passes++; L.timed = false; return; }
    if (!state.position.playing) return;
    if (pending) return; // a jump back is on its way
    const leadBeats = (leadMs() / 1000) * (bpmNow() / 60);
    if (L.timed && beats >= L.endBeats - leadBeats && beats < L.endBeats + 1) { L.timed = false; return loopJumpBack(); }
    // Logic didn't take the cycle in time and played on: go back to the loop's start.
    if (beats > L.endBeats + 0.25 && beats - prevBeats >= 0 && beats - prevBeats < 1) loopJumpBack();
  }

  // ---------- commands ----------
  function entryTarget(songKey, entryId) {
    const f = findEntry(songKey, entryId);
    return f ? targetOf(f.song, f.entry) : null;
  }
  function songTarget(songKey) {
    const s = songByKey(songKey);
    return s && s.entries.length ? targetOf(s, s.entries[0]) : null;
  }
  function relativeEntry(delta) {
    const cur = currentEntry();
    const list = state.setlist.flatMap((s) => s.entries.map((e) => [s, e]));
    let i;
    if (cur) i = list.findIndex(([s, e]) => s.key === cur.song.key && e.id === cur.entry.id);
    else {
      const { song } = locate(state.setlist, state.position.beats);
      i = song ? list.findIndex(([s]) => s.key === song.key) - (delta > 0 ? 1 : 0) : -1;
    }
    const j = Math.max(0, Math.min(list.length - 1, i + delta));
    return list[j] ? targetOf(list[j][0], list[j][1]) : null;
  }
  function relativeSong(delta) {
    const k = state.play.songKey || (locate(state.setlist, state.position.beats).song || {}).key;
    const i = state.setlist.findIndex((s) => s.key === k);
    const j = Math.max(0, Math.min(state.setlist.length - 1, i + delta));
    return state.setlist[j] ? songTarget(state.setlist[j].key) : null;
  }

  function editArrangement(songKey, entries) {
    const song = songByKey(songKey);
    if (!song) return;
    const valid = new Set(song.sections.map((s) => s.key));
    const list = (entries || []).filter((e) => e && valid.has(e.key)).map((e) => ({ id: e.id && !String(e.id).startsWith('d:') ? String(e.id) : newId(), key: e.key }));
    // Keep the playing entry's identity when the default ids are replaced.
    if (state.play.songKey === songKey && String(state.play.entryId || '').startsWith('d:')) {
      const old = song.entries.findIndex((e) => e.id === state.play.entryId);
      const inEntries = (entries || []).findIndex((e) => e && e.id === state.play.entryId);
      if (inEntries >= 0 && list[inEntries]) state.play.entryId = list[inEntries].id;
      else if (old >= 0) state.play.entryId = null;
    }
    store().arrangements[songKey] = list;
    saveStore();
    if (state.queued && state.queued.kind === 'auto') cancelQueue(false);
    rebuild();
    broadcast();
  }

  function handleCommand(c) {
    switch (c.cmd) {
      case 'jump': {
        // { songKey, entryId } — or legacy { index } (marker index)
        let t = c.songKey ? entryTarget(c.songKey, c.entryId) : null;
        if (!t && typeof c.index === 'number') {
          for (const s of state.setlist) { const e = s.entries.find((x) => x.markerIndex === c.index); if (e) { t = targetOf(s, e); break; } }
        }
        return c.now ? jumpNow(t) : queueJump(t, { mode: c.mode });
      }
      case 'jumpSong': { const t = songTarget(c.songKey); return c.now ? jumpNow(t) : queueJump(t, { mode: c.mode }); }
      case 'next': return queueJump(relativeEntry(1), { mode: c.mode });
      case 'prev': return jumpNow(relativeEntry(-1));
      case 'nextSong': return queueJump(relativeSong(1), { mode: c.mode });
      case 'prevSong': return jumpNow(relativeSong(-1));
      case 'restart': { const cur = currentEntry(); return cur && jumpNow(targetOf(cur.song, cur.entry)); }
      case 'cancel': return cancelQueue();
      case 'loop': {
        const want = typeof c.on === 'boolean' ? c.on : !state.loop.on;
        return want ? loopOn() : loopOff();
      }
      case 'play': case 'stop': case 'toggle': return send({ cmd: c.cmd });
      case 'refresh': return send({ cmd: 'refresh' });
      case 'setlistOrder': {
        const keys = new Set(state.setlist.map((s) => s.key));
        store().order = (c.order || []).filter((k) => keys.has(k));
        saveStore(); rebuild(); return broadcast();
      }
      case 'arrangement': return editArrangement(c.songKey, c.entries);
      case 'resetArrangement': {
        delete store().arrangements[c.songKey];
        saveStore();
        if (state.queued && state.queued.kind === 'auto') cancelQueue(false);
        if (state.play.songKey === c.songKey) state.play = { songKey: null, entryId: null, sectionKey: null };
        rebuild(); return broadcast();
      }
      case 'resetSetlist': { store().order = []; saveStore(); rebuild(); return broadcast(); }
      case 'settings': {
        for (const k of SETTING_KEYS) if (c.settings && k in c.settings) settings[k] = c.settings[k];
        mmcFailures = 0;
        writeJSON(settingsFile, settings);
        send({ cmd: 'config', navStrategy: settings.navStrategy, activate: settings.activate });
        if (!settings.follow && state.queued && state.queued.kind === 'auto') cancelQueue(false);
        if (onSettings) onSettings(settings);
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
    const { markers, ...rest } = state;
    return { type: 'state', ...rest, markerCount: markers.length, lanUrls: lanUrls(), tempo: tempo(), meter: meter() };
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
    const s = JSON.stringify({ type: 'position', position: state.position, play: state.play, queued: state.queued, loop: state.loop, tempo: tempo(), meter: meter() });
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
    settings,
    state,
  };
}

function median(a) { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }
function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } }
function writeJSON(f, o) { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); } catch (e) { console.error(e); } }

module.exports = { createCore, DEFAULT_SETTINGS };
