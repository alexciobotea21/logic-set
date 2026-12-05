// Scenario tests: runs the real server (src/standalone.js) against tests/fake-bridge.js
// and drives it over the WebSocket, like the UI does. `npm test`
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { parseSongs, resolveSetlist, locate } = require('../src/songs');

const ROOT = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-bridge.js');
fs.chmodSync(FAKE, 0o755);
let nextPort = 18800 + Math.floor(Math.random() * 100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function session({ home, settings = {}, env = {} } = {}) {
  home = home || fs.mkdtempSync(path.join(os.tmpdir(), 'logicset-test-'));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ minArmMs: 2100, ...settings }));
  const log = path.join(home, 'fake.log');
  fs.writeFileSync(log, '');
  const port = nextPort++;
  const proc = spawn(process.execPath, [path.join(ROOT, 'src/standalone.js')], {
    env: { ...process.env, LOGICSET_BRIDGE: FAKE, LOGICSET_PORT: String(port), LOGICSET_HOST: '127.0.0.1', LOGICSET_HOME: home, FAKE_LOG: log, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => (out += d));
  proc.stderr.on('data', (d) => (out += d));
  for (let i = 0; i < 50 && !out.includes('LogicSet UI'); i++) await sleep(50);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  const s = { state: null, history: [] };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.type === 'state') s.state = m;
    else if (m.type === 'position' && s.state) Object.assign(s.state, m);
    const p = s.state && s.state.play;
    const last = s.history[s.history.length - 1];
    if (p && p.sectionKey && (!last || last.entryId !== p.entryId || last.sectionKey !== p.sectionKey || last.songKey !== p.songKey)) {
      s.history.push({ songKey: p.songKey, entryId: p.entryId, sectionKey: p.sectionKey, beats: s.state.position.beats });
    }
  });
  s.send = (c) => ws.send(JSON.stringify(c));
  s.until = async (pred, ms = 10000, what = 'condition') => {
    const t = Date.now();
    while (Date.now() - t < ms) { if (s.state && pred(s.state)) return; await sleep(10); }
    throw new Error(`timeout waiting for ${what}\nstate: ${JSON.stringify(s.state && { play: s.state.play, queued: s.state.queued, loop: s.state.loop, position: s.state.position, err: s.state.lastError })}\nlog:\n${s.log().map((e) => JSON.stringify(e)).join('\n')}\nserver:\n${out}`);
  };
  s.log = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  s.song = (k) => s.state.setlist.find((x) => x.key === k);
  s.entry = (k, name, n = 0) => s.song(k).entries.filter((e) => e.name === name)[n];
  s.home = home;
  s.close = async () => { ws.close(); proc.kill('SIGINT'); await new Promise((r) => proc.once('exit', r)); };
  await s.until((st) => st.setlist && st.setlist.length, 5000, 'setlist');
  return s;
}
const names = (s) => s.history.map((h) => `${h.songKey}/${h.sectionKey.split('@')[0]}`);
const jumps = (s) => s.log().filter((e) => e.ev === 'cycle_jump');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------- pure model ----------
test('songs: "#" songs, ">" sections, single song', async () => {
  const ctx = { toBeats: ([b]) => (b - 1) * 4, lengthBeats: ([b]) => b * 4, toBarPos: (x) => [x / 4 + 1, 1, 1, 1], projectName: 'Proj' };
  const m = (name, bar, length) => ({ name, position: [bar, 1, 1, 1], length: length ? [length, 0, 0, 1] : undefined });
  let songs = parseSongs([m('# A', 1), m('Intro', 1), m('Verse', 5), m('# B', 9), m('Hook', 11), m('# A', 20)], ctx);
  assert.deepStrictEqual(songs.map((s) => s.key), ['A', 'B', 'A#2']);
  assert.deepStrictEqual(songs[1].sections.map((s) => s.name), ['B', 'Hook']); // implicit lead-in
  assert.strictEqual(songs[0].sections[1].endBeats, 32);
  songs = parseSongs([m('Song 1', 1), m('>Intro', 1), m('>Drop', 3), m('Song 2', 9)], ctx);
  assert.deepStrictEqual(songs.map((s) => s.name), ['Song 1', 'Song 2']);
  assert.deepStrictEqual(songs[0].sections.map((s) => s.name), ['Intro', 'Drop']);
  songs = parseSongs([m('INTRO', 2), m('VERSE', 7, 4)], ctx);
  assert.strictEqual(songs.length, 1);
  assert.strictEqual(songs[0].name, 'Proj');
  assert.strictEqual(songs[0].sections[1].endBeats, 40);
  assert.strictEqual(songs[0].endBeats, 40);
  const set = resolveSetlist(songs, { arrangements: { Proj: [{ id: 'x', key: songs[0].sections[1].key }, { id: 'gone', key: 'nope@1' }] } });
  assert.deepStrictEqual(set[0].entries.map((e) => e.id), ['x']);
  assert.strictEqual(locate(set, 30).section.name, 'VERSE');
  assert.strictEqual(locate(set, 0).song, null);
});

// ---------- against the fake Logic ----------
test('setlist is parsed from the project', async () => {
  const s = await session();
  try {
    assert.deepStrictEqual(s.state.setlist.map((x) => x.key), ['Alpha', 'Beta']);
    assert.deepStrictEqual(s.song('Alpha').entries.map((e) => e.name), ['Intro', 'Verse', 'Chorus']);
    assert.deepStrictEqual(s.song('Beta').entries.map((e) => e.name), ['Intro', 'Drop', 'Outro']);
    assert.strictEqual(s.song('Beta').endBeats, 48);
  } finally { await s.close(); }
});

test('follows the default arrangement, stops at the song end and cues the next song', async () => {
  const s = await session({ env: { FAKE_BLIP: '1' } });
  try {
    s.send({ cmd: 'jumpSong', songKey: 'Alpha', now: true });
    await s.until((st) => st.play.songKey === 'Alpha' && st.position.beats < 0.1, 3000, 'at Alpha');
    s.send({ cmd: 'play' });
    await s.until((st) => st.position.playing, 2000, 'playing');
    await s.until((st) => !st.position.playing && st.play.songKey === 'Beta' && Math.abs(st.position.beats - 24) < 0.01, 9000, 'stopped and cued Beta');
    assert.deepStrictEqual(names(s).slice(-4), ['Alpha/Intro', 'Alpha/Verse', 'Alpha/Chorus', 'Beta/Intro']);
    assert.strictEqual(jumps(s).length, 0, 'contiguous sections need no jumps');
  } finally { await s.close(); }
});

test('custom arrangement: reorder and repeat sections, seamless cycle jumps', async () => {
  const s = await session({ env: { FAKE_BLIP: '1' } });
  try {
    const A = s.song('Alpha');
    const key = (n) => A.sections.find((x) => x.name === n).key;
    s.send({ cmd: 'arrangement', songKey: 'Alpha', entries: [{ key: key('Chorus') }, { key: key('Intro') }, { key: key('Chorus') }] });
    await s.until((st) => s.song('Alpha').custom && s.song('Alpha').entries.length === 3, 2000, 'arrangement');
    const ids = s.song('Alpha').entries.map((e) => e.id);
    assert.strictEqual(new Set(ids).size, 3);
    s.send({ cmd: 'jumpSong', songKey: 'Alpha', now: true });
    await s.until((st) => Math.abs(st.position.beats - 16) < 0.01, 3000, 'at Chorus');
    s.send({ cmd: 'play' });
    await s.until((st) => !st.position.playing && st.play.songKey === 'Beta', 9000, 'end of Alpha');
    const alpha = s.history.filter((h) => h.songKey === 'Alpha').map((h) => h.entryId);
    assert.deepStrictEqual(alpha.slice(-3), ids);
    const j = jumps(s);
    assert.deepStrictEqual(j.map((e) => [e.from, e.to]), [[24, 0], [8, 16]]);
    assert.ok(j.every((e) => e.lead >= 0.45), 'cycles armed in time');
  } finally { await s.close(); }
});

test('songs reordered + songEnd "next" plays straight into the next song', async () => {
  const s = await session({ settings: { songEnd: 'next' } });
  try {
    s.send({ cmd: 'setlistOrder', order: ['Beta', 'Alpha'] });
    await s.until((st) => st.setlist[0].key === 'Beta', 2000, 'order');
    s.send({ cmd: 'jump', songKey: 'Beta', entryId: s.entry('Beta', 'Drop').id, now: true });
    await s.until((st) => Math.abs(st.position.beats - 32) < 0.01, 3000, 'at Drop');
    s.send({ cmd: 'play' });
    await s.until((st) => st.play.songKey === 'Alpha' && st.play.sectionKey.startsWith('Verse'), 9000, 'into Alpha');
    assert.deepStrictEqual(names(s).slice(-4), ['Beta/Drop', 'Beta/Outro', 'Alpha/Intro', 'Alpha/Verse']);
    assert.deepStrictEqual(jumps(s).map((e) => [e.from, e.to]), [[48, 0]]);
    s.send({ cmd: 'stop' });
  } finally { await s.close(); }
});

test('loop: L toggles a seamless loop of the current section; off resumes the arrangement', async () => {
  const s = await session();
  try {
    s.send({ cmd: 'jump', songKey: 'Alpha', entryId: s.entry('Alpha', 'Verse').id, now: true });
    await s.until((st) => Math.abs(st.position.beats - 8) < 0.01, 3000, 'at Verse');
    s.send({ cmd: 'play' });
    await sleep(300);
    s.send({ cmd: 'loop' });
    await s.until((st) => st.loop.on && st.loop.armed, 2000, 'loop armed');
    assert.ok(s.state.loop.sectionKey.startsWith('Verse'));
    await s.until(() => jumps(s).length >= 2, 6000, 'two loop passes');
    assert.ok(jumps(s).every((e) => e.from === 16 && e.to === 8));
    await s.until((st) => st.loop.passes >= 2, 500, 'passes counted');
    s.send({ cmd: 'loop' });
    await s.until((st) => !st.loop.on, 1000, 'loop off');
    await s.until((st) => st.play.sectionKey.startsWith('Chorus'), 4000, 'continues to Chorus');
    assert.ok(s.log().some((e) => e.ev === 'disarm'));
    s.send({ cmd: 'stop' });
  } finally { await s.close(); }
});

test('loop pressed too late for the cycle still loops the section (timed jump back once)', async () => {
  const s = await session();
  try {
    s.send({ cmd: 'jump', songKey: 'Alpha', entryId: s.entry('Alpha', 'Verse').id, now: true });
    await s.until((st) => Math.abs(st.position.beats - 8) < 0.01, 3000, 'at Verse');
    s.send({ cmd: 'play' });
    await s.until((st) => st.position.beats > 14.6, 4000, 'near the end of Verse');
    s.send({ cmd: 'loop' });
    await s.until(() => s.log().some((e) => e.ev === 'mmc' && e.to === 8), 3000, 'timed jump back');
    await s.until(() => jumps(s).some((e) => e.to === 8), 4000, 'then a cycle pass');
    assert.ok(s.state.loop.on && s.state.loop.sectionKey.startsWith('Verse'));
    assert.ok(s.history.every((h) => !h.sectionKey.startsWith('Drop')));
    s.send({ cmd: 'stop' });
  } finally { await s.close(); }
});

test('manual jump to another song queues at a clean bar line and wins over the arrangement', async () => {
  const s = await session();
  try {
    s.send({ cmd: 'jumpSong', songKey: 'Alpha', now: true });
    await s.until((st) => st.position.beats < 0.1, 3000, 'at start');
    s.send({ cmd: 'play' });
    await s.until((st) => st.position.beats > 0.6, 2000, 'playing');
    s.send({ cmd: 'jump', songKey: 'Beta', entryId: s.entry('Beta', 'Drop').id });
    await s.until((st) => st.queued && st.queued.kind === 'manual', 1000, 'queued');
    assert.ok(s.state.queued.deferred, 'too late for the section end: deferred');
    assert.strictEqual(s.state.queued.atBeats, 12);
    await s.until((st) => st.play.songKey === 'Beta' && st.play.sectionKey.startsWith('Drop'), 6000, 'landed on Drop');
    assert.deepStrictEqual(jumps(s).map((e) => [e.from, e.to]), [[12, 32]]);
    s.send({ cmd: 'stop' });
  } finally { await s.close(); }
});

test('clicking the queued section again cancels it; loop cancels a queue', async () => {
  const s = await session({ settings: { follow: false } });
  try {
    s.send({ cmd: 'jumpSong', songKey: 'Alpha', now: true });
    await s.until((st) => st.position.beats < 0.1, 3000, 'at start');
    s.send({ cmd: 'play' });
    await sleep(100);
    const t = { cmd: 'jump', songKey: 'Beta', entryId: s.entry('Beta', 'Outro').id };
    s.send(t);
    await s.until((st) => st.queued, 1000, 'queued');
    s.send(t);
    await s.until((st) => !st.queued, 1000, 'cancelled');
    s.send(t);
    await s.until((st) => st.queued, 1000, 'queued again');
    s.send({ cmd: 'loop', on: true });
    await s.until((st) => st.loop.on && !st.queued, 1000, 'loop replaced queue');
    s.send({ cmd: 'stop' });
  } finally { await s.close(); }
});

test('setlist order and arrangements persist per project', async () => {
  const s = await session();
  const home = s.home;
  const A = s.song('Alpha');
  s.send({ cmd: 'setlistOrder', order: ['Beta', 'Alpha'] });
  s.send({ cmd: 'arrangement', songKey: 'Alpha', entries: [{ key: A.sections[2].key }, { key: A.sections[0].key }] });
  await s.until((st) => st.setlist[0].key === 'Beta' && s.song('Alpha').custom, 2000, 'edits');
  await s.close();
  const s2 = await session({ home });
  try {
    assert.deepStrictEqual(s2.state.setlist.map((x) => x.key), ['Beta', 'Alpha']);
    assert.deepStrictEqual(s2.song('Alpha').entries.map((e) => e.name), ['Chorus', 'Intro']);
    s2.send({ cmd: 'resetArrangement', songKey: 'Alpha' });
    await s2.until(() => !s2.song('Alpha').custom, 2000, 'reset');
    assert.deepStrictEqual(s2.song('Alpha').entries.map((e) => e.name), ['Intro', 'Verse', 'Chorus']);
  } finally { await s2.close(); }
});

(async () => {
  const only = process.argv[2];
  let failed = 0;
  for (const t of tests) {
    if (only && !t.name.includes(only)) continue;
    const t0 = Date.now();
    try { await t.fn(); console.log(`✓ ${t.name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`); }
    catch (e) { failed++; console.log(`✗ ${t.name}\n  ${String(e.stack || e).split('\n').join('\n  ')}`); }
  }
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
