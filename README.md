# LogicSet

An [AbleSet](https://ableset.app)-style setlist / section navigator for **Logic Pro** on macOS.

LogicSet reads the markers of the open Logic project, groups them into **songs and sections**, and
shows them as a **setlist** and big section tiles. Reorder songs, rearrange the sections of each song,
loop a section with one key — and Logic plays it all **seamlessly**: every jump happens exactly at the
end of the current section (or at the next bar), on the beat, with no gap and no drift.

It runs as a desktop window and as a web page, so you can also drive it from an iPad or phone on the
same Wi‑Fi.

![status: works with Logic Pro 11](https://img.shields.io/badge/Logic%20Pro-11-blue) ![macOS](https://img.shields.io/badge/macOS-14%2B-lightgrey)

## Features

- **Setlist** — songs in a sidebar, in any order you like (drag ⋮⋮). Expand a song to see its
  sections. Saved per Logic project; your Logic project is never modified.
- **Arrangements** — per song, drag sections into any order, repeat (⧉) or remove (✕) them, add any
  section again (*+ Add section…*). LogicSet plays the arrangement on its own, jumping seamlessly
  wherever it isn't the timeline order. *Reset* goes back to the timeline.
- **Loop** — press **`L`** (or click **⟳ Loop**, or `Ctrl+Option+L` from inside Logic) to loop the
  current section seamlessly; press again to release it and carry on with the arrangement. The key is
  configurable.
- **Song ends** — stop and cue the next song (default), play straight into the next song, or keep
  playing the timeline.
- **Section tiles** read live from Logic's Marker List (names, positions, lengths).
- **Quantized jumps** — at section end, at the next bar, or immediately. Tap the queued tile again to cancel.
- **Seamless, gapless jumps** — a queued jump is handed to Logic itself: LogicSet arms Logic's cycle
  locators ahead of time (left = target, right = jump point; swapped for forward jumps, which Logic
  plays as a *skip cycle*), so Logic jumps sample‑accurately on the beat with no audio gap. Your
  locators and cycle setting are restored right after.
- **Fast immediate jumps** via MIDI Machine Control (MMC) Locate (~50 ms), with automatic fallback to
  Logic's *Go To › Position…* dialog (~0.35 s).
- **Reads the project's tempo and time signature** from Logic's control bar (exact, e.g. `100.0000`,
  `6/8`, division `/16`), so bars, beats, countdowns and jump points always match Logic.
- **Late clicks stay clean** — Logic commits its audio about 2 s ahead, so a click later than that
  moves the jump to the next bar line that can still be jumped cleanly (the tile shows *NEXT BAR*).
  Optionally jump on time and accept a short bleed instead.
- **Self‑calibrating timing** — learns how long immediate jumps take to land.
- **Live stage view** — now playing / next (or jumping to), a smooth progress bar, a bars → beats
  countdown, beat dots and a draining countdown on the queued tile, animated at the display's frame
  rate. The display is delayed to match what you **hear** (Logic's ~50 ms render-ahead + your output
  device's latency, read automatically), so the beat dots land on the beat.
- **Transport** — play / stop / toggle from the app.
- **Global shortcuts** that work while Logic is in front.
- **LAN remote** — open the printed URL on any device on your network.

## Requirements

- macOS 14 or later, Logic Pro (tested with Logic Pro 11).
- Xcode Command Line Tools (`xcode-select --install`) to compile the Swift bridge.
- Node.js 18+.

## Install & run

```bash
git clone https://github.com/alexciobotea21/logic-set.git
cd logic-set
npm install
npm start          # builds the Swift bridge, then opens the LogicSet window
```

Without Electron (open the printed URL in any browser):

```bash
npm run build:bridge
npm run server
```

Build a standalone `LogicSet.app` (ad‑hoc signed, in `dist/`):

```bash
npm run dist
```

Environment variables: `LOGICSET_PORT` (default `8787`), `LOGICSET_HOST` (default `0.0.0.0`; use
`127.0.0.1` to disable LAN access).

## One-time setup

### 1. Accessibility permission

LogicSet reads Logic's UI through the macOS Accessibility API. On first start macOS asks for
permission. Grant it in **System Settings › Privacy & Security › Accessibility** to the app that
launches LogicSet (Electron / LogicSet.app, or Terminal when using `npm run server`), then restart
LogicSet.

### 2. Logic project settings (for fast MMC jumps and tempo sync)

In **File › Project Settings › Synchronization**:

- **MIDI tab** — add a destination **LogicSet** and tick **Clock** and **PDC** (lets LogicSet follow
  the playhead; PDC delays the clock by your plugins' latency so the display matches the audio).
- **MIDI tab** — tick **Listen to MIDI Machine Control (MMC) input** (lets LogicSet move the playhead
  in ~50 ms).
- **General tab** — note the **Frame Rate** and **Bar position 1 1 1 1 plays at** SMPTE time; these
  must match LogicSet's *SMPTE frame rate* setting (defaults: 25 fps, `01:00:00:00`).

Save the project so these settings stick. Without this step LogicSet still works, using the slower
Go To Position dialog and reading the playhead from Logic's LCD.

### 3. Markers → songs and sections

Add markers in Logic (`Option-'` or the Marker track). LogicSet opens **Navigate › Open Marker List**
automatically if it cannot find the list; leave that window open (it can be behind other windows).

How markers become songs (the first rule that applies):

| Marker names | Songs | Sections |
| --- | --- | --- |
| Some start with `#` (`# Shakira`, `# Hips Don't Lie`) | each `#` marker starts a song | all other markers, in the song they fall in |
| Some start with `>` (AbleSet style: `Shakira`, `>Intro`, `>Verse`) | markers **without** `>` | markers with `>` |
| Neither | the whole project is one song (named after the project) | every marker |

If a song marker comes before its first section, that stretch is a section named after the song. A
section ends at the next section (or song) marker, or after its marker **length** if it has one; the
last marker of a project needs a length to have an end (otherwise it can't be looped or followed).

## Using it

| Action | How |
| --- | --- |
| Jump to a section | Click/tap its tile (or the section in the sidebar). While stopped it jumps now; while playing it is queued (tile turns yellow, *ARMED* once Logic's cycle is set). |
| Jump to a song | Click/tap the song in the sidebar (queued like a section; long‑press = now). |
| Loop the current section | `L` (configurable), **⟳ Loop**, or `Ctrl+Option+L` (global). Again to release. |
| Repeat the current section once | Tap the current tile: playback goes back to its start when it ends. |
| Jump immediately | Shift‑click or long‑press a tile, or set *Jump* to **immediately**. |
| Cancel a queued jump | Click the queued (yellow) tile again, **Cancel**, `Esc`, or `Ctrl+Option+↓` |
| Next section (queued) | **▶▶**, `→`, or `Ctrl+Option+→` (global) — follows the setlist into the next song |
| Previous section (now) | **◀◀**, `←`, or `Ctrl+Option+←` (global) |
| Next song (queued) / previous song (now) | `↓` / `↑`, or `Ctrl+Option+↑` (global, next song) |
| Play / stop | **▶ / ■** or `Space` |
| Jump to section 1–9 of the current song | Number keys `1`–`9` (Shift = immediately) |
| Reorder songs / sections | Drag the ⋮⋮ handle in the sidebar (mouse or touch) |
| Repeat / remove / add a section | Hover a section in the sidebar: ⧉ / ✕; *+ Add section…* under the song |
| Show / hide the setlist | **☰** (a drawer on phones) |
| Re-read markers | **↻** |

While playing, the tiles show **NOW**, **NEXT** (what the arrangement plays next), **QUEUED** /
**ARMED** / **NEXT BAR** (your jump), **LOOP**, and **CUED** while stopped. The *NEXT* panel names the
next section — with the song name when it's in another song — or *STOP · THEN* at a song end.

The status pills in the header show whether the bridge is running, Accessibility is granted, Logic
is running, whether position comes from **MIDI clock** (precise) or **LCD sync** (polled 4×/s), and
**seamless** when cycle-based jumps are on.
A red **error** pill has a tooltip with details.

LogicSet reads tempo and time signature from the control-bar LCD (and switches it to the *Custom*
display mode if those fields aren't visible), so immediate jumps can use MMC right away.

## Settings (⚙)

| Setting | Default | Meaning |
| --- | --- | --- |
| Play each song's arrangement | on | Jump between sections automatically to follow the arrangement. Off = Logic just plays the timeline. |
| At the end of a song | stop and cue the next song | Or *play straight into the next song* (a seamless jump to the next song in the setlist), or *keep playing the timeline*. |
| Loop key | `L` | Click the field and press any key (not digits, arrows or Space). Works when the LogicSet window/page has focus. |
| Loop shortcut (global) | `Control+Alt+L` | An Electron accelerator; works while Logic is in front. Empty = none. |
| Beats per bar / Divisions per beat | 4 / 4 | Fallback only — normally the time signature and division are read from Logic. |
| Seamless jumps | on | Queued jumps use Logic's cycle (gapless, on the beat). Off = timed jumps with the method below. |
| Clicks too late for a clean jump | wait for the next bar | Or *jump on time*: the old section may bleed for ~1.5 s. |
| Logic needs the jump this early (ms) | 2100 | Measured: armed ≥ 2 s ahead is clean, ≤ 1.6 s bleeds, < ~0.4 s Logic doesn't jump. |
| Display delay (ms) | 50 | Added to the output device latency so the display matches the audio. |
| Immediate jumps | MMC Locate | `MMC Locate`, `Go to Position dialog`, or `Go to Position + highlight in Marker List`. MMC falls back to the dialog until the tempo is known, or after 2 jumps that don't land. |
| Learn jump lead time | on | Uses the median of the last 5 measured landing times per method. |
| Jump lead time (ms) | 60 | How early to fire a queued jump, until timings are learned. |
| Tempo override | blank | Blank = read from Logic (then MIDI clock as a last resort). |
| SMPTE frame rate | 25 | Must match the project's Synchronization frame rate. |
| Bring Logic to front | on | Activate Logic before using the Go To dialog. |

Settings are saved to `~/Library/Application Support/logic-set/settings.json` (Electron) or
`~/.logicset/settings.json` (standalone server); the setlist (song order and arrangements, per Logic
project name) next to it in `setlists.json`. The dialog also shows how the last jump was made and
how long it took to land, plus the LAN URLs.

## Limitations

- **Seamless jumps edit the control bar.** The cycle locators can only be set from the LCD's
  *Custom* display mode, so LogicSet switches the LCD to *Custom* the first time it needs them. While
  a jump is armed, Logic's cycle is on and the locators show the jump; both are restored afterwards
  (also when LogicSet quits normally).
- Logic commits its audio about 2 s ahead of the playhead. A cycle armed later than that still jumps
  on time but lets ~1.5 s of the skipped section through; armed under ~0.4 s it doesn't jump at all.
  That's why late clicks move to the next clean bar line by default. (A timed locate is worse: it
  measured ~0.3 s of silence and a different-sounding first seconds.)
- **Loop late = one rough pass.** Press `L` at least ~2 s before the section ends for a clean first
  pass. Later than ~0.4 s, Logic has already committed what comes next, so LogicSet jumps back with
  MMC (a short gap); every later pass is seamless.
- At a song end set to *stop*, LogicSet presses Stop a little early (by the measured stop latency) so
  nothing of the next song sounds; the last few milliseconds of the song's tail may be cut.
- Setlists are stored by Logic **project name**; renaming the project starts a fresh setlist.
- Tempo and time signature are read at the playhead. With **signature changes** inside a song, bar
  math for other sections uses the current signature; seamless jumps are still exact (they use
  Logic's own bar positions).
- **MMC assumes a constant tempo.** Bars are converted to SMPTE time with one tempo. With tempo
  changes, set *Navigation method* to the Go To Position dialog.
- The learned tempo is not saved; the first jump of a session (before playback) uses the dialog.
- After LogicSet starts, Logic can take a few seconds to reconnect to the **LogicSet** MIDI port.
- Accessibility element names are from an English Logic Pro UI; other UI languages may not be found.
- The web server has no authentication. Anyone on your network who can reach port 8787 can control
  Logic's transport. Set `LOGICSET_HOST=127.0.0.1` on untrusted networks.

## Troubleshooting

See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md). How it works internally:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Project layout

```
bridge/main.swift   Swift helper: Accessibility + CoreMIDI, JSON over stdin/stdout
src/core.js         Playhead, setlist/arrangement following, loop, queued jumps, timing, HTTP + WebSocket server
src/songs.js        Markers → songs/sections, setlist + arrangement model (pure functions)
src/main.js         Electron entry: window + global shortcuts
src/standalone.js   Same server without Electron
ui/                 Web UI (index.html, app.js, style.css) served to the window and LAN clients
docs/               Architecture, protocol and troubleshooting notes
tests/              Fake Logic bridge + scenario tests (`npm test`, no Logic needed)
```

## Tests

`npm test` runs the real server against `tests/fake-bridge.js`, a stand-in for the Swift bridge that
emulates Logic's transport, MIDI-clock positions, MMC and cycle (including "armed too late → ignored")
and checks arrangements, song ends, loops, queued jumps and persistence end to end.
