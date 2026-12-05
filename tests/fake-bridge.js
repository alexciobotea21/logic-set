#!/usr/bin/env node
// A stand-in for bridge/logicbridge that emulates Logic Pro well enough to test the
// core without Logic: transport, MIDI-clock positions, markers, project tempo/meter,
// MMC locate / Go To Position, and Logic's cycle (normal and skip cycle) including the
// rule that a cycle set less than ~0.45 s before its jump point is ignored.
//
// Env: FAKE_PROJECT  JSON file { name, tempo, signature:[n,d], markers:[{name, position, length?}] }
//      FAKE_LOG      file that receives one JSON line per event (jumps, arms, transport)
//      FAKE_BLIP     "1" = send Stop/Continue around cycle jumps like Logic's MIDI sync mode
const fs = require('fs');

const project = process.env.FAKE_PROJECT
  ? JSON.parse(fs.readFileSync(process.env.FAKE_PROJECT, 'utf8'))
  : {
    name: 'Fake Live Set', tempo: 240, signature: [4, 4],
    markers: [
      { name: '# Alpha', position: [1, 1, 1, 1] },
      { name: 'Intro', position: [1, 1, 1, 1] },
      { name: 'Verse', position: [3, 1, 1, 1] },
      { name: 'Chorus', position: [5, 1, 1, 1] },
      { name: '# Beta', position: [7, 1, 1, 1] },
      { name: 'Intro', position: [7, 1, 1, 1] },
      { name: 'Drop', position: [9, 1, 1, 1] },
      { name: 'Outro', position: [11, 1, 1, 1], length: [2, 0, 0, 1] },
    ],
  };
const blip = process.env.FAKE_BLIP === '1';
const qBar = (project.signature[0] * 4) / project.signature[1];
const qBeat = 4 / project.signature[1];
const toBeats = ([bar = 1, beat = 1, div = 1, tick = 1]) => (bar - 1) * qBar + (beat - 1) * qBeat + (div - 1) * (qBeat / 4) + (tick - 1) / 960;
const bps = () => project.tempo / 60;

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const logFile = process.env.FAKE_LOG;
const t0 = Date.now();
const event = (o) => logFile && fs.appendFileSync(logFile, JSON.stringify({ t: (Date.now() - t0) / 1000, beats: round(pos()), ...o }) + '\n');
const round = (x) => Math.round(x * 1000) / 1000;

// transport
let playing = false;
let anchorBeats = 0, anchorTime = 0;
const now = () => Date.now() / 1000;
const pos = () => (playing ? anchorBeats + (now() - anchorTime) * bps() : anchorBeats);
function setPos(b) { anchorBeats = Math.max(0, b); anchorTime = now(); }

// cycle: { left, right, armedAt } in beats; Logic jumps left when the playhead reaches right
let cycle = null;
let paused = 0; // stop/continue blip in progress

function send(type = 'position') {
  emit({ type, source: 'midi', beats: pos(), playing: playing && !paused, bpm: project.tempo, age: 0 });
}

function tick() {
  if (playing && cycle) {
    const b = pos();
    if (b >= cycle.right && cycle.prev < cycle.right) {
      const lead = (cycle.right - cycle.armedBeats) / bps();
      if (lead < 0.45) {
        event({ ev: 'cycle_ignored', lead: round(lead) });
        cycle.prev = b; // too late: Logic plays through this time
      } else {
        const over = b - cycle.right;
        event({ ev: 'cycle_jump', from: round(cycle.right), to: round(cycle.left), lead: round(lead) });
        setPos(cycle.left + over);
        cycle.prev = cycle.left + over;
        cycle.armedBeats = cycle.left + over - 100; // repeats of a normal cycle are always "armed early"
        if (blip) { paused++; send(); setTimeout(() => { paused--; send(); }, 30); }
        return send();
      }
    } else cycle.prev = b;
  }
  send();
}
setInterval(tick, 10);

function mmcToBeats([h, m, s, f, sf = 0], fps) {
  const t = h * 3600 + m * 60 + s + (f + sf / 100) / fps - 3600; // SMPTE start 01:00:00:00
  return t * bps();
}

const status = () => emit({ type: 'status', trusted: true, logicRunning: true, midi: true });
function markers() { emit({ type: 'markers', markers: project.markers, source: 'ax' }); }
function proj() { emit({ type: 'project', tempo: project.tempo, signature: project.signature, division: 16, name: project.name }); }

status(); proj(); markers();
emit({ type: 'audio', outputLatencyMs: 0 });

let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    let c; try { c = JSON.parse(line); } catch { continue; }
    handle(c);
  }
});
process.stdin.on('end', () => { event({ ev: 'exit' }); process.exit(0); });

function handle(c) {
  switch (c.cmd) {
    case 'play': if (!playing) { setPos(pos()); playing = true; event({ ev: 'play' }); } break;
    case 'stop': if (playing) { setPos(pos()); playing = false; event({ ev: 'stop' }); } break;
    case 'toggle': handle({ cmd: playing ? 'stop' : 'play' }); break;
    case 'goto': event({ ev: 'goto', to: round(toBeats(c.position)) }); setTimeout(() => setPos(toBeats(c.position)), 300); break;
    case 'mmc_locate': {
      const b = mmcToBeats(c.smpte, c.fps);
      event({ ev: 'mmc', to: round(b) });
      // A relocate makes Logic reschedule, so an armed cycle is live from here on.
      setTimeout(() => { setPos(b); if (cycle) { cycle.prev = b; cycle.armedBeats = -1e9; } }, 40);
      break;
    }
    case 'arm_cycle': {
      const left = toBeats(c.left), right = toBeats(c.right);
      cycle = { left, right, armedBeats: pos(), prev: pos() };
      event({ ev: 'arm', left: round(left), right: round(right), lead: round((right - pos()) / bps()) });
      setTimeout(() => emit({ type: 'cycle', armed: true, left: c.left, right: c.right, ms: 80 }), 80);
      break;
    }
    case 'disarm_cycle':
      if (cycle) event({ ev: 'disarm' });
      cycle = null;
      emit({ type: 'cycle', armed: false });
      break;
    case 'refresh': proj(); markers(); break;
    case 'status': status(); break;
  }
}
