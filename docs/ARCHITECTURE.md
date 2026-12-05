# Architecture

```
┌──────────────┐  WebSocket /ws   ┌─────────────────────┐  JSON lines   ┌──────────────────┐
│ UI (ui/)     │ ◄──────────────► │ core (src/core.js)  │ ◄───────────► │ logicbridge      │
│ Electron win │   HTTP :8787     │ Node: state, queue, │  stdin/stdout │ (Swift)          │
│ iPad / phone │                  │ timing, server      │               │ AX API + CoreMIDI│
└──────────────┘                  └─────────────────────┘               └────────┬─────────┘
                                                                     Accessibility│  MIDI port
                                                                                  ▼  "LogicSet"
                                                                            ┌───────────┐
                                                                            │ Logic Pro │
                                                                            └───────────┘
```

- **`bridge/main.swift`** → `bridge/logicbridge`: a small daemon that does everything that needs
  macOS APIs. It reads markers and the playhead through Accessibility, presses transport buttons,
  drives the Go To Position dialog, receives MIDI clock and sends MMC. Core spawns it and restarts it
  if it exits; it exits when its stdin closes.
- **`src/core.js`**: owns the song state (markers → sections, current index, playhead), the jump
  queue, tempo/latency learning, settings persistence and the HTTP + WebSocket server.
- **`src/main.js`**: Electron shell — a window pointed at the local server, plus global shortcuts.
  **`src/standalone.js`** runs the same core without Electron.
- **`ui/`**: plain HTML/JS/CSS, no build step. Every client gets the full state on connect and
  incremental `position` messages (max 25/s).

## Reading Logic

### Markers

The bridge finds the Marker List table (windows titled *Marker List* first, then any window), and
caches the AX element while it stays valid. If no table is found it re-searches at most every 10 s
(a full search can take ~3.5 s, which would block other commands). If the list isn't open at all,
it opens it with *Navigate › Open Marker List*.

Logic exposes each position cell as four `AXSlider` segments (bar, beat, division, tick), so
`rowTexts()` joins the leaf texts of each cell with spaces — e.g. `"2 1 1 1"`. Markers are refreshed
every 1.5 s.

Core turns markers into sections: a section ends at `start + length` if the marker has a non-zero
length (Logic shows zero length as `0 0 0 1`), otherwise at the next marker.

### Playhead

Two sources, MIDI clock preferred:

1. **MIDI clock + Song Position Pointer** on the virtual destination *LogicSet*. Position comes from
   SPP and 24-ppqn clock ticks. Tempo = median of consecutive clock intervals (using the packets'
   host timestamps, not arrival time), needing ≥12 intervals; the buffer is reset on Start/Continue/
   Stop. MIDI is handled on its own high-priority queue so slow Accessibility calls on the main
   thread can't delay it.
2. **LCD polling** (4×/s): the control bar's `AXSlider`s titled *bar*, *beat*, *division*, *tick*.
   *Playing* is the value of the *Play* `AXCheckBox`.

### Tempo and meter

Every 0.5 s the bridge reads the LCD's `Tempo` `AXSlider` (`AXValueDescription` has the decimals, e.g.
`100,0000`), the `Time Signature` pop-up (`4/4`) and the division pop-up (`/16`) and emits
`{type:"project", tempo, signature, division}` when they change. Core's internal unit is the quarter
note (as MIDI clock/SPP); positions convert with

- quarters per bar = `num × 4 / den`, per beat = `4 / den`, per division = `4 / division`
- 960 ticks per quarter note.

Tempo priority: manual override › Logic's project tempo › median of MIDI-clock estimates.

## Seamless queued jumps (Logic's cycle)

Timed jumps — sending a locate a little before the boundary — always leave a small gap or a
slightly early/late landing, because Logic has to stop and restart playback at the new place. Logic's
own **cycle** jump has none of that: it is pre-scheduled by the audio engine and sample-accurate.

So when a jump is queued while playing and the boundary is more than `minArmMs` (default 1 s) away,
core sends
`arm_cycle {left: target, right: jumpPoint}`:

| Case | Locators | Logic does |
| --- | --- | --- |
| Target before jump point (repeat, go back) | left < right | normal cycle: at *right* it jumps to *left* |
| Target after jump point (skip ahead) | left > right | *skip cycle*: the range between is skipped |
| Target == jump point (plain "next") | — | nothing to arm; playback just continues |

The bridge:

1. finds the locator fields — in the control-bar LCD's **Custom** display mode they are two `AXGroup`s
   of `bar/beat/division/tick` `AXSlider`s after the playhead groups (it switches the LCD to Custom if
   they're missing);
2. saves the user's locators and cycle state (once per armed sequence);
3. turns Cycle off, steps each slider to its value (a write moves a slider at most to its
   `AXMinValue/AXMaxValue`, i.e. ±1 bar, so it repeats until the value matches — ~0.2 ms per step,
   60–80 ms per arm), turns Cycle on, reads everything back and reports `{type:"cycle", armed}`.

**Why the deadline (measured):** Logic's audio output was recorded with a Core Audio process tap and
compared, in 40-band spectrograms, against a take that played into the target section normally:

| Cycle armed before the jump point | Result (extra difference in the 1.5 s after the jump) |
| --- | --- |
| 2 s or more | clean (+0.3 to +0.6 dB, the take-to-take baseline) |
| 0.45 – 1.6 s | jumps on time, but the skipped section bleeds through (+1.2 to +1.6 dB for ~1.5 s) |
| under ~0.4 s | Logic ignores the new cycle and plays on |
| timed MMC locate instead | ~0.3 s of silence, then 4–5 dB off for seconds |

So clicks later than `minArmMs` (2100 ms) move the jump point to the next bar line at least that far
ahead (`lateClicks: 'defer'`, the default; `'onTime'` arms anyway if > 0.45 s). If Logic still misses
an armed jump, core re-arms for the next clean bar line instead of locating.

## Display timing

Measured with Logic's metronome (take with click − take without, aligned): the audio leaves Logic
~51 ms after the MIDI clock packet for the same beat (PDC on), and the speakers add the output
device's latency (buffer + device + stream latency + safety offset, read by the bridge via Core Audio
and sent as `{type:"audio", outputLatencyMs}`). The bridge also sends each MIDI position's age, core
advances it to "now", and the UI shows the playhead `visualDelayMs (50) + outputLatencyMs` behind the
clock. Measured result: beat dots change within ~5 ms of the audible click.

The **Cycle** `AXCheckBox` value is a bit set: `1` = on, `4` = skip cycle (2 off, 3 on, 6/7 skip off/on).
Its value updates a moment after a press, so the bridge polls it after pressing.

Core detects the landing as a discontinuity in the playhead that ends within ¾ beat of the target —
this is checked even while "stopped", because Logic sends a brief MIDI Stop/Continue around a cycle
jump (for the same reason a stop shorter than 0.7 s doesn't cancel the queue). It then sends
`disarm_cycle`, which restores the saved locators and cycle state. If the playhead passes the jump
point by ½ beat without jumping, core falls back to an immediate jump. The bridge also disarms when
its stdin closes, so quitting LogicSet restores Logic's settings.

Marker reads are debounced (a changed list must be read twice in a row) because the Marker List
redraws during playback and a read can catch only some rows.

## Songs, setlist and arrangements

`src/songs.js` (pure functions) turns markers into songs: `#` markers start songs, or else (AbleSet
style) `>` markers are sections and the rest songs, or else the project is one song. Each section has
a key `name@bar.beat.div.tick`, `startBeats` and `endBeats` (its marker length, else the next marker).

The **setlist store** (`setlists.json`, keyed by Logic project name) holds
`{order: [songKey], arrangements: {songKey: [{id, key}]}}`. `resolveSetlist` applies it to the current
songs: stored order first, new songs appended; a song's arrangement is its stored entries whose
section still exists, or the default (every section once, ids `d:<key>`). Entries have their own ids,
so the same section can appear several times.

**Where are we?** `play = {songKey, entryId, sectionKey}`. A landed jump sets it to its target entry.
Otherwise core follows the playhead: `locate()` finds the section in timeline order, and the entry is
the *next* arrangement entry if that matches (so repeated sections advance correctly), else the first
entry for that section, else none (off-arrangement). Tracking pauses while a jump is in flight and
right at an armed jump point, so the display never flickers to the section after it.

**Following** (`follow: true`): whenever the current entry has no plan, `planAuto` queues an `auto`
jump at the entry's end to the next entry — `natural` if it's contiguous, else a seamless cycle jump
(armed as early as possible, never deferred; too late for the cycle → timed MMC). At the end of a song:

- `songEnd: 'stop'` — press Stop early by the measured stop latency (default 120 ms), then locate to
  the next song's first entry (or this song's, for the last song) so it's cued;
- `'next'` — a seamless jump into the next song's first entry;
- `'continue'` — no plan; Logic plays on.

A manual jump (`kind: 'manual'`) always wins over the arrangement; the arrangement resumes from
wherever it lands.

## Loop

`loop` arms a **normal** cycle around the current section (`left` = its start, `right` = its end), so
Logic repeats it sample-accurately until released, and clears any queued jump. While the loop is on,
following is paused; core counts passes (wraps to the start, detected even inside Logic's
Stop/Continue blip). Turning it off sends `disarm_cycle` (restoring the user's locators) and the
arrangement plans the next jump again. A manual jump or immediate jump also ends the loop.

Too late for the cycle (< ~0.45 s left, Logic would ignore it): core still arms it, and once jumps
back with MMC at the end (`loop.timed`). If Logic plays past the end anyway, core jumps back too.

## Moving Logic's playhead immediately

| Method | How | Measured landing time |
| --- | --- | --- |
| MMC Locate | SysEx `F0 7F 7F 06 44 06 01 hr mn sc fr sf F7` from virtual source *LogicSet* (frame-rate bits in `hr`) | ~50 ms |
| Go To Position | *Navigate › Go To › Position…*, type bar/beat, Return | ~340–380 ms |

For MMC, core converts the target in beats to SMPTE: `seconds = beats × 60 / tempo`, offset by the
project's *bar 1* SMPTE time (`smpteStart`, default `01:00:00:00`) at `fps`. Example at 100 bpm,
4/4, 25 fps: bar 15 → 56 beats → 33.6 s → `01:00:33:15`.

The *select* strategy additionally highlights the marker row in the Marker List; selecting a row
alone doesn't move the playhead, so it always uses the dialog too.

### Fallbacks

- MMC is used only when the strategy is `mmc`, a tempo is known (setting or learned), and fewer than
  2 MMC jumps have failed in a row.
- Every jump is watched: it "lands" when the playhead comes within 0.3 beats of the target. MMC has
  a 1 s timeout, the dialog 4 s. A timed-out MMC jump is retried via the dialog; after 2 failures
  LogicSet shows an error and keeps using the dialog until settings are saved again.

### Queued jumps and lead time

A queued jump has a target time `atBeats` (current section end, or next bar line). On every
position update core checks `beats >= atBeats − lead`, where
`lead (beats) = leadMs / 1000 × bpm / 60`. With *adaptive lead* on, `leadMs` is the median of the
last 5 measured landing times for the method that will be used; until then the configured value
(default 60 ms).

## Transport

Play/stop press Logic's control-bar buttons through Accessibility (cached, 3–40 ms):

- **Play** is pressed only if not already playing (pressing it while playing restarts playback).
- **Stop**: the button left of Play is titled *Stop* while playing and *Go to Beginning* when
  stopped; it's pressed only when it says *Stop*.
- If the controls can't be found, the bridge falls back to sending Space to Logic.

Note: *Navigate › Stop Button Options › Stop* is a preference, not the Stop command.

## Bridge protocol

Newline-delimited JSON. Commands (core → bridge, stdin):

| `cmd` | Fields | Effect |
| --- | --- | --- |
| `refresh` | | Re-read markers (opens the Marker List if needed) |
| `goto` | `position: [bar,beat,div,tick]`, `index?` | Go To Position dialog (and highlight row for `select`) |
| `mmc_locate` | `smpte: [h,m,s,f]`, `fps` | Send MMC Locate (handled off the main thread) |
| `play` / `stop` / `toggle` | | Transport |
| `arm_cycle` | `left`, `right`: `[bar,beat,div,tick]` | Save locators/cycle, set locators, Cycle on |
| `disarm_cycle` | | Restore saved locators and cycle state |
| `config` | `navStrategy?`, `activate?` | Update bridge options |
| `status` | | Emit a status message |

Messages (bridge → core, stdout):

| `type` | Fields |
| --- | --- |
| `status` | `trusted`, `logicRunning`, `midi` |
| `markers` | `markers: [{name, position, length?}]`, `source`, `reason?` (`logic_not_running`, `marker_list_not_found`) |
| `position` | `source: "midi"` with `beats`, `playing`, `bpm?`, `t` (packet host time), `age` (s) — or `source: "ax"` with `barPosition`, `playing` |
| `cycle` | `armed`, `left?`, `right?`, `ms?`, `error?` |
| `project` | `tempo`, `signature: [num, den]`, `division`, `name` (window title without `.logicx`) |
| `audio` | `outputLatencyMs` |
| `error` / `log` | `message` |

CLI for debugging: `bridge/logicbridge check` (Accessibility + Logic status), `markers` (print
markers once), `dump` (print Logic's AX tree).

## UI protocol

WebSocket at `/ws`. Server → client: `{type:"state", ...}` (full state: `bridge`, `setlist`, `play`,
`queued`, `loop`, `position`, `settings`, `project`, `lastError`, `lastJump`, `lanUrls`, `tempo`,
`meter`, `outputLatencyMs`, `markerCount`) and the frequent
`{type:"position", position, play, queued, loop, tempo, meter}`.

- `setlist`: `[{key, name, startBeats, endBeats, custom, sections: [...], entries: [{id, key, name, position, startBeats, endBeats, markerIndex}]}]` in setlist order.
- `queued`: `{kind: 'manual'|'auto', target: {songKey, entryId, sectionKey, name, songName, beats, pos}, atBeats, cycle, deferred, action?: 'stop'}` with `cycle` = `arming` / `armed` / `natural` / `none`.
- `loop`: `{on: false}` or `{on, songKey, entryId, sectionKey, name, startBeats, endBeats, armed, passes}`.

The UI re-renders discrete state (names, tile/sidebar classes) on messages and continuous state
(progress, clock, countdowns) every animation frame, extrapolating the playhead from the last update
with the tempo. Small backwards corrections are hidden; jumps show immediately. The sidebar and
tiles are only rebuilt when the setlist changes (never during a drag). Drag-to-reorder uses pointer
events on the ⋮⋮ handle, so it works with mouse and touch.

Client → server commands:

| `cmd` | Fields |
| --- | --- |
| `jump` | `songKey`, `entryId`, `now?`, `mode?` (`section` / `bar` / `now`) — or legacy `index` (marker index) |
| `jumpSong` | `songKey`, `now?`, `mode?` — to the song's first entry |
| `next` (queued), `prev` / `restart` (immediate) | next/previous entry across the setlist |
| `nextSong` (queued), `prevSong` (immediate) | |
| `loop` | `on?` (omit to toggle) |
| `cancel` | |
| `setlistOrder` | `order: [songKey]` |
| `arrangement` | `songKey`, `entries: [{id?, key}]` (new entries get ids; `d:` ids are replaced) |
| `resetArrangement` | `songKey` |
| `resetSetlist` | |
| `play`, `stop`, `toggle`, `refresh` | |
| `settings` | any subset of the settings (see README), e.g. `{follow, songEnd, loopKey, loopShortcut, quantize, seamless, ...}` |

When Logic is stopped (or no position source exists yet), `jump` and `next` act immediately.

## Tests

`tests/fake-bridge.js` speaks the bridge protocol and emulates Logic: a playhead advancing at the
project tempo with 10 ms MIDI-style position updates, MMC/Go-To locates, transport, and the cycle —
it jumps from `right` to `left` when the playhead reaches `right`, unless the cycle was armed less
than 0.45 s before (Logic ignores those), and optionally sends Stop/Continue around each jump
(`FAKE_BLIP=1`). Every event goes to `FAKE_LOG`. `tests/run.js` starts `src/standalone.js` with
`LOGICSET_BRIDGE` pointing at the fake (240 bpm, two songs) and asserts the sequence of sections and
jumps for arrangements, song ends, loops (including a late press), manual jumps and persistence.
