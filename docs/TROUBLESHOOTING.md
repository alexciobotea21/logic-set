# Troubleshooting

**`npm start` exits immediately / Electron is killed (SIGKILL) on launch.**
The Electron binary in `node_modules` has a quarantine flag (common after copying the project via
AirDrop or a download). Reinstall the Electron binary:

```bash
rm -rf node_modules/electron/dist
node node_modules/electron/install.js
```

**No tiles, "Grant Accessibility permission".**
System Settings › Privacy & Security › Accessibility: enable the app that launched LogicSet
(Electron, LogicSet, or your terminal), then quit and restart LogicSet. If it's already enabled,
remove it with `−` and add it again — macOS ties the permission to the binary, so a rebuild can
invalidate it. `bridge/logicbridge check` prints the current state.

**"Could not find the marker list".**
Open *Navigate › Open Marker List* in Logic and leave it open, then press ↻. The app's UI language
must be English.

**Header shows "LCD sync" instead of "MIDI clock".**
Normal while Logic is stopped — it only sends clock while playing. Otherwise check Project Settings ›
Synchronization › MIDI: destination **LogicSet** with **Clock** ticked. After restarting LogicSet,
Logic can take a few seconds to see the port again.

**Jumps land in the wrong place (MMC).**
- Tempo: the project must have a constant tempo; check the bpm in the header or set *Tempo for MMC*.
- Frame rate and *Bar position 1 1 1 1 plays at* in Project Settings › Synchronization › General must
  match LogicSet's *SMPTE frame rate* (and the default start `01:00:00:00`).
- Or switch *Navigation method* to the Go To Position dialog.

**"MMC jumps are not landing" error.**
Tick **Listen to MIDI Machine Control (MMC) input** in Project Settings › Synchronization › MIDI,
then save the settings in LogicSet (this resets the failure counter).

**Queued jumps are late or early.**
Leave *Learn jump lead time* on and do a few jumps; the Settings dialog shows the last jump's method
and landing time. Without learning, adjust *Jump lead time (ms)*.

**Stop button in the app doesn't stop Logic.**
LogicSet presses the control-bar Stop button; make sure Logic's control bar shows the transport
buttons (Customize Control Bar). It falls back to sending Space otherwise.

**Can't open the UI from an iPad/phone.**
Both devices must be on the same network, and macOS may ask to allow incoming connections for
Electron/node. The URLs are listed at the bottom of the Settings dialog.
