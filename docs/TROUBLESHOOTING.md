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

**Logic's control bar display changed to "Custom".**
That's LogicSet: the cycle locators are only editable there. Switch back with the display-mode menu
at the left of the LCD if you like; LogicSet switches it again when it next arms a jump. Turn off
*Seamless jumps* in Settings to avoid it (jumps are then timed instead of gapless).

**Cycle stayed on / locators moved after LogicSet crashed.**
LogicSet restores them when it quits normally. After a crash or force-quit, turn Cycle off (`C`) and
reset the locators by hand.

**A queued jump said QUEUED but never ARMED.**
LogicSet couldn't find or set the locators (see the error pill). It then falls back to a timed jump.
Check that the control bar shows the LCD.

**After a late click, a bit of the next section bleeds through.**
Make sure *Clicks too late for a clean jump* is *wait for the next bar*. If it still happens (heavier
projects may commit audio further ahead), raise *Logic needs the jump this early* to 2500–3000 ms.

**Beat dots are ahead of / behind the music.**
Tick **PDC** for the LogicSet destination (Project Settings › Synchronization › MIDI). Fine-tune
*Display delay* in Settings (raise it if the dots are early). The output device's latency is added
automatically, including Bluetooth headphones.

**Tempo or time signature in LogicSet doesn't match the project.**
LogicSet reads them from Logic's control-bar LCD; check that the control bar is visible and that the
*Tempo override* setting is blank.

**All my markers show up as one song.**
That's the default when no marker name starts with `#` or `>`. Name the first marker of each song
`# Song name` (or use AbleSet style: sections named `>Verse`, songs without `>`). See *Markers → songs
and sections* in the README.

**A song's last section can't be looped, or the song never "ends".**
The last marker of the project has no end. Give it a length in the Marker List (or add a marker after
it, e.g. `# End`).

**The loop key does nothing.**
The in-app key (`L` by default) only works while the LogicSet window or page has keyboard focus, and
not while typing in a field. From inside Logic use the global shortcut (`Ctrl+Option+L` by default).
If another app already owns that shortcut, LogicSet logs `"…" is taken by another app` — pick another
in Settings.

**The first loop pass jumps with a small gap.**
Loop was pressed less than ~0.4 s before the section's end, after Logic had already committed what
follows; LogicSet jumps back with MMC once. Every later pass is seamless. Press `L` earlier (≥ 2 s is
always clean).

**My arrangement / song order is gone.**
Setlists are saved per Logic project *name* in `setlists.json` next to `settings.json`. Renaming the
project (or opening a copy with a different name) starts a fresh setlist. Arrangement entries whose
marker was moved or renamed are dropped.

**LogicSet stops at the end of each song.**
That's *At the end of a song: stop and cue the next song*. Choose *play straight into the next song*
in Settings for continuous sets, or *keep playing the timeline*.
