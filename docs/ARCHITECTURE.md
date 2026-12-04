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
| `project` | `tempo`, `signature: [num, den]`, `division` |
| `audio` | `outputLatencyMs` |
| `error` / `log` | `message` |

CLI for debugging: `bridge/logicbridge check` (Accessibility + Logic status), `markers` (print
markers once), `dump` (print Logic's AX tree).

## UI protocol

WebSocket at `/ws`. Server → client: `{type:"state", ...}` (full state: `bridge`, `markers`,
`sections`, `position`, `currentIndex`, `queued`, `settings`, `lastError`, `lastJump`, `lanUrls`, `tempo`, `meter`, `project`)
and `{type:"position", position, currentIndex, queued, tempo, meter}`. `queued` is
`{index, atBeats, target, mode, cycle}` with `cycle` = `arming` / `armed` / `natural` / `none`.

The UI re-renders discrete state (names, tile classes) on messages and continuous state (progress,
clock, countdowns) every animation frame, extrapolating the playhead from the last update with the
tempo (from MIDI clock, the settings/learned tempo, or estimated from LCD updates). Small backwards
corrections are hidden; jumps show immediately. Tiles are only rebuilt when the markers change.

Client → server commands:

| `cmd` | Fields |
| --- | --- |
| `jump` | `index`, `now?`, `mode?` (`section` / `bar` / `now`) |
| `next` (queued), `prev` / `restart` (immediate), `cancel` | |
| `play`, `stop`, `toggle`, `refresh` | |
| `settings` | `settings: {beatsPerBar, divisionsPerBeat, quantize, seamless, minArmMs, lateClicks, visualDelayMs, navStrategy, activate, leadMs, adaptiveLead, tempo, fps, smpteStart}` (any subset) |

When Logic is stopped (or no position source exists yet), `jump` and `next` act immediately.
