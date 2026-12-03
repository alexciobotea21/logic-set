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

Core keeps the median of up to 40 tempo samples as the learned tempo (rounded to 0.1 bpm).

## Moving Logic's playhead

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
| `config` | `navStrategy?`, `activate?` | Update bridge options |
| `status` | | Emit a status message |

Messages (bridge → core, stdout):

| `type` | Fields |
| --- | --- |
| `status` | `trusted`, `logicRunning`, `midi` |
| `markers` | `markers: [{name, position, length?}]`, `source`, `reason?` (`logic_not_running`, `marker_list_not_found`) |
| `position` | `source: "midi"` with `beats`, `playing`, `bpm?` — or `source: "ax"` with `barPosition`, `playing` |
| `error` / `log` | `message` |

CLI for debugging: `bridge/logicbridge check` (Accessibility + Logic status), `markers` (print
markers once), `dump` (print Logic's AX tree).

## UI protocol

WebSocket at `/ws`. Server → client: `{type:"state", ...}` (full state: `bridge`, `markers`,
`sections`, `position`, `currentIndex`, `queued`, `settings`, `lastError`, `lastJump`, `lanUrls`)
and `{type:"position", position, currentIndex, queued}`.

Client → server commands:

| `cmd` | Fields |
| --- | --- |
| `jump` | `index`, `now?`, `mode?` (`section` / `bar` / `now`) |
| `next` (queued), `prev` / `restart` (immediate), `cancel` | |
| `play`, `stop`, `toggle`, `refresh` | |
| `settings` | `settings: {beatsPerBar, divisionsPerBeat, quantize, navStrategy, activate, leadMs, adaptiveLead, tempo, fps, smpteStart}` (any subset) |

When Logic is stopped (or no position source exists yet), `jump` and `next` act immediately.
