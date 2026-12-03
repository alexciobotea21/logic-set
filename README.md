# LogicSet

An [AbleSet](https://ableset.app)-style setlist / section navigator for **Logic Pro** on macOS.

LogicSet reads the markers of the open Logic project and shows them as big tiles. Tap a tile while
Logic is playing and the jump is **queued**: it happens exactly at the end of the current section
(or at the next bar), so you can rearrange a song live — repeat a chorus, skip a bridge, jump to the
outro — without the music stopping or drifting off the grid.

It runs as a desktop window and as a web page, so you can also drive it from an iPad or phone on the
same Wi‑Fi.

![status: works with Logic Pro 11](https://img.shields.io/badge/Logic%20Pro-11-blue) ![macOS](https://img.shields.io/badge/macOS-14%2B-lightgrey)

## Features

- **Marker tiles** read live from Logic's Marker List (names, positions, lengths).
- **Quantized jumps** — at section end, at the next bar, or immediately. Tap the queued tile again to cancel.
- **Fast, accurate jumps** via MIDI Machine Control (MMC) Locate (~50 ms), with automatic fallback to
  Logic's *Go To › Position…* dialog (~0.35 s).
- **Self‑calibrating timing** — learns the project tempo from Logic's MIDI clock and learns how long
  each jump method takes to land, then fires the jump that much early.
- **Now playing** view with the current section, progress bar, bar.beat clock, tempo and the queued jump.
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

- **MIDI tab** — add a destination **LogicSet** and tick **Clock** (lets LogicSet follow the playhead
  and learn the tempo).
- **MIDI tab** — tick **Listen to MIDI Machine Control (MMC) input** (lets LogicSet move the playhead
  in ~50 ms).
- **General tab** — note the **Frame Rate** and **Bar position 1 1 1 1 plays at** SMPTE time; these
  must match LogicSet's *SMPTE frame rate* setting (defaults: 25 fps, `01:00:00:00`).

Save the project so these settings stick. Without this step LogicSet still works, using the slower
Go To Position dialog and reading the playhead from Logic's LCD.

### 3. Markers

Add markers in Logic (`Option-'` or the Marker track). LogicSet opens **Navigate › Open Marker List**
automatically if it cannot find the list; leave that window open (it can be behind other windows).

## Using it

| Action | How |
| --- | --- |
| Jump to a section | Click/tap its tile. While stopped it jumps now; while playing it is queued. |
| Jump immediately | Shift‑click or long‑press a tile, or set *Jump* to **immediately**. |
| Cancel a queued jump | Click the queued (yellow) tile again, **Cancel queue**, `Esc`, or `Ctrl+Option+↓` |
| Next section (queued) | **Next ▶▶**, `→`, or `Ctrl+Option+→` (global) |
| Previous section (now) | **◀◀ Prev**, `←`, or `Ctrl+Option+←` (global) |
| Play / stop | **▶ / ■** or `Space` |
| Jump to section 1–9 | Number keys `1`–`9` (Shift = immediately) |
| Re-read markers | **↻** |

The status pills in the header show whether the bridge is running, Accessibility is granted, Logic
is running, and whether position comes from **MIDI clock** (precise) or **LCD sync** (polled 4×/s).
A red **error** pill has a tooltip with details.

Tip: press play once at the start of a session. Logic only sends MIDI clock while playing; after a
few seconds LogicSet knows the tempo and switches from the dialog to MMC jumps.

## Settings (⚙)

| Setting | Default | Meaning |
| --- | --- | --- |
| Beats per bar | 4 | Time signature numerator, for bar math. |
| Divisions per beat | 4 | Logic's "Division" (the 3rd number in positions). |
| Navigation method | MMC Locate | `MMC Locate`, `Go to Position dialog`, or `Go to Position + highlight in Marker List`. MMC falls back to the dialog until the tempo is known, or after 2 jumps that don't land. |
| Learn jump lead time | on | Uses the median of the last 5 measured landing times per method. |
| Jump lead time (ms) | 60 | How early to fire a queued jump, until timings are learned. |
| Tempo for MMC | blank | Leave blank to learn from MIDI clock; set it if the project tempo is known. |
| SMPTE frame rate | 25 | Must match the project's Synchronization frame rate. |
| Bring Logic to front | on | Activate Logic before using the Go To dialog. |

Settings are saved to `~/Library/Application Support/logic-set/settings.json` (Electron) or
`~/.logicset/settings.json` (standalone server). The dialog also shows how the last jump was made
and how long it took to land, plus the LAN URLs.

## Limitations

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
src/core.js         Song state, queued jumps, timing, HTTP + WebSocket server
src/main.js         Electron entry: window + global shortcuts
src/standalone.js   Same server without Electron
ui/                 Web UI (index.html, app.js, style.css) served to the window and LAN clients
docs/               Architecture, protocol and troubleshooting notes
```
