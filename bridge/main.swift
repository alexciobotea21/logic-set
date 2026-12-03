// logicbridge: talks to Logic Pro via the macOS Accessibility API and CoreMIDI.
//
// Protocol: newline-delimited JSON.
//   stdin  -> {"cmd":"refresh"} | {"cmd":"goto","position":"17 1 1 1","index":3}
//             {"cmd":"play"} | {"cmd":"stop"} | {"cmd":"toggle"} | {"cmd":"dump"}
//             {"cmd":"config","navStrategy":"gotoPosition"|"select","activate":true}
//   stdout -> {"type":"status",...} | {"type":"markers",...} | {"type":"position",...}
//             {"type":"log",...} | {"type":"error",...}
//
// CLI one-shots (for debugging without Electron):
//   logicbridge dump      print Logic's AX tree (windows + menus)
//   logicbridge markers   print markers once
//   logicbridge check     print permission/Logic status

import Cocoa
import ApplicationServices
import CoreMIDI

let logicBundleIDs = ["com.apple.logic10", "com.apple.logic"]

// MARK: - Output

let outQueue = DispatchQueue(label: "out")
func emit(_ obj: [String: Any]) {
    outQueue.sync {
        guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
              let s = String(data: data, encoding: .utf8) else { return }
        FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
    }
}
func log(_ msg: String) { emit(["type": "log", "message": msg]) }
func fail(_ msg: String) { emit(["type": "error", "message": msg]) }

// MARK: - AX helpers

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    (axAttr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}
func axString(_ el: AXUIElement, _ name: String) -> String? {
    guard let v = axAttr(el, name) else { return nil }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}
func axRole(_ el: AXUIElement) -> String { axString(el, kAXRoleAttribute) ?? "" }
func axText(_ el: AXUIElement) -> String? {
    for a in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
        if let s = axString(el, a)?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { return s }
    }
    return nil
}
func axPress(_ el: AXUIElement) -> Bool {
    AXUIElementPerformAction(el, kAXPressAction as CFString) == .success
}

/// Depth-first walk. Return false from `visit` to skip an element's children.
func axWalk(_ el: AXUIElement, depth: Int = 0, maxDepth: Int = 30, _ visit: (AXUIElement, Int) -> Bool) {
    if depth > maxDepth { return }
    if !visit(el, depth) { return }
    for c in axChildren(el) { axWalk(c, depth: depth + 1, maxDepth: maxDepth, visit) }
}

// Bar position like "17 1 1 1" or "17.1.1.1" (Logic shows bar beat division tick)
let posRegex = try! NSRegularExpression(pattern: #"^\s*(-?\d+)[\s\.]+(\d+)[\s\.]+(\d+)[\s\.]+(\d+)\s*$"#)
func parsePosition(_ s: String) -> [Int]? {
    let r = NSRange(s.startIndex..., in: s)
    guard let m = posRegex.firstMatch(in: s, range: r) else { return nil }
    return (1...4).compactMap { Int((s as NSString).substring(with: m.range(at: $0))) }
}

// MARK: - Logic access

func logicApp() -> (AXUIElement, NSRunningApplication)? {
    for id in logicBundleIDs {
        if let app = NSRunningApplication.runningApplications(withBundleIdentifier: id).first {
            let el = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(el, 1.5)
            return (el, app)
        }
    }
    return nil
}

func findMenuItem(_ app: AXUIElement, matching pred: (String) -> Bool) -> AXUIElement? {
    guard let bar = axAttr(app, kAXMenuBarAttribute) else { return nil }
    var found: AXUIElement?
    axWalk(bar as! AXUIElement, maxDepth: 8) { el, _ in
        if found != nil { return false }
        if axRole(el) == "AXMenuItem", let t = axString(el, kAXTitleAttribute), pred(t) {
            found = el; return false
        }
        return true
    }
    return found
}

/// Walk menu bar -> submenus by case-insensitive title prefix, e.g.
/// ["navigate", "go to", "position"] for Navigate > Go To > Position…
func findMenuPath(_ app: AXUIElement, _ path: [String]) -> AXUIElement? {
    guard let bar = axAttr(app, kAXMenuBarAttribute) else { return nil }
    var cur = bar as! AXUIElement
    for comp in path {
        var next: AXUIElement?
        axWalk(cur, maxDepth: 3) { el, d in
            if next != nil { return false }
            let role = axRole(el)
            if d > 0, role == "AXMenuItem" || role == "AXMenuBarItem",
               let t = axString(el, kAXTitleAttribute), t.lowercased().hasPrefix(comp) {
                next = el; return false
            }
            return true
        }
        guard let n = next else { return nil }
        cur = n
    }
    return cur
}

struct Marker { let name: String; let position: [Int]; let length: [Int]? }

/// Locate the Marker List table (standalone window or List Editors pane).
/// Searching every window takes seconds while Logic plays (the Tracks window is
/// huge), and it blocks commands. Cache the table; re-search only if it goes away.
var markerTableCache: AXUIElement?
var lastTableSearch = Date.distantPast

func findMarkerTable(_ app: AXUIElement, force: Bool = false) -> AXUIElement? {
    if let t = markerTableCache, ["AXTable", "AXOutline"].contains(axRole(t)), axAttr(t, kAXRowsAttribute) != nil {
        return t
    }
    // Not open: the full search is slow, so the background poll retries it only every 10 s.
    if !force && Date().timeIntervalSince(lastTableSearch) < 10 { return nil }
    lastTableSearch = Date()
    markerTableCache = searchMarkerTable(app)
    return markerTableCache
}

func searchMarkerTable(_ app: AXUIElement) -> AXUIElement? {
    // Standalone Marker List window first, then everything else (List Editors pane).
    let windows = ((axAttr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []).sorted {
        let a = (axString($0, kAXTitleAttribute) ?? "").localizedCaseInsensitiveContains("marker list")
        let b = (axString($1, kAXTitleAttribute) ?? "").localizedCaseInsensitiveContains("marker list")
        return a && !b
    }
    var best: AXUIElement?
    for w in windows {
        axWalk(w, maxDepth: 25) { el, _ in
            if best != nil { return false }
            let role = axRole(el)
            if role == "AXTable" || role == "AXOutline" {
                // Look at header/column titles for "Marker"/"Name" + "Position".
                var titles: [String] = []
                if let header = axAttr(el, "AXHeader") {
                    axWalk(header as! AXUIElement, maxDepth: 4) { h, _ in
                        if let t = axText(h) { titles.append(t.lowercased()) }; return true
                    }
                }
                for c in (axAttr(el, kAXColumnsAttribute) as? [AXUIElement]) ?? [] {
                    if let t = axText(c) { titles.append(t.lowercased()) }
                }
                let joined = titles.joined(separator: "|")
                let isMarker = joined.contains("marker") || (joined.contains("name") && joined.contains("position"))
                if isMarker { best = el; return false }
                // Fallback: table whose rows look like "<position> <name>".
                if titles.isEmpty, looksLikeMarkerRows(el) { best = el; return false }
            }
            return true
        }
        if best != nil { break }
    }
    return best
}

/// One string per column cell. Logic exposes positions as four AXSlider
/// segments ("2","1","1","1") inside a cell, so leaf texts of each cell are
/// joined with spaces ("2 1 1 1") before parsing.
func rowTexts(_ row: AXUIElement) -> [String] {
    var texts: [String] = []
    for cell in axChildren(row) {
        var leaves: [String] = []
        axWalk(cell, maxDepth: 6) { el, _ in
            if axChildren(el).isEmpty, let t = axText(el) { leaves.append(t) }
            return true
        }
        let joined = leaves.joined(separator: " ")
        if !joined.isEmpty { texts.append(joined) }
    }
    return texts
}

func looksLikeMarkerRows(_ table: AXUIElement) -> Bool {
    let rows = (axAttr(table, kAXRowsAttribute) as? [AXUIElement]) ?? []
    guard let first = rows.first else { return false }
    let t = rowTexts(first)
    return t.contains { parsePosition($0) != nil } && t.contains { parsePosition($0) == nil }
}

func readMarkers(_ table: AXUIElement) -> [Marker] {
    let rows = (axAttr(table, kAXRowsAttribute) as? [AXUIElement]) ?? []
    var out: [Marker] = []
    for r in rows {
        let texts = rowTexts(r)
        let positions = texts.compactMap(parsePosition)
        guard let pos = positions.first else { continue }
        // Name = first non-position, non-numeric text in the row.
        let name = texts.first { parsePosition($0) == nil && Double($0) == nil } ?? "Marker \(out.count + 1)"
        out.append(Marker(name: name, position: pos, length: positions.count > 1 ? positions[1] : nil))
    }
    return out.sorted { $0.position.lexicographicallyPrecedes($1.position) }
}

var lastMarkerSignature = ""

func refreshMarkers(openIfMissing: Bool, force: Bool = false) {
    guard AXIsProcessTrusted() else { return }
    guard let (app, _) = logicApp() else {
        if force || lastMarkerSignature != "nologic" {
            lastMarkerSignature = "nologic"
            emit(["type": "markers", "markers": [], "source": "none", "reason": "logic_not_running"])
        }
        return
    }
    var table = findMarkerTable(app, force: force)
    if table == nil && openIfMissing {
        if let item = findMenuItem(app, matching: { $0.localizedCaseInsensitiveContains("marker list") }) {
            log("Opening Marker List via menu")
            _ = axPress(item)
            Thread.sleep(forTimeInterval: 0.6)
            table = findMarkerTable(app, force: true)
        }
    }
    guard let t = table else {
        if force || lastMarkerSignature != "notable" {
            lastMarkerSignature = "notable"
            emit(["type": "markers", "markers": [], "source": "none", "reason": "marker_list_not_found"])
        }
        return
    }
    let markers = readMarkers(t)
    let payload: [[String: Any]] = markers.map {
        var m: [String: Any] = ["name": $0.name, "position": $0.position]
        if let l = $0.length { m["length"] = l }
        return m
    }
    let sig = markers.map { "\($0.name)@\($0.position)" }.joined(separator: ";")
    if force || sig != lastMarkerSignature {
        lastMarkerSignature = sig
        emit(["type": "markers", "markers": payload, "source": "ax"])
    }
}

// MARK: - Navigation & transport

var navStrategy = "gotoPosition"
var activateOnNavigate = true

func postKey(_ pid: pid_t, keyCode: CGKeyCode, flags: CGEventFlags = []) {
    let src = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        let e = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: down)
        e?.flags = flags
        e?.postToPid(pid)
        usleep(8000)
    }
}
func postText(_ pid: pid_t, _ text: String) {
    let src = CGEventSource(stateID: .hidSystemState)
    for ch in text.utf16 {
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down)
            var c = ch
            e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
            e?.postToPid(pid)
            usleep(8000)
        }
    }
}

func gotoPosition(_ pos: [Int], index: Int?) {
    guard let (app, running) = logicApp() else { return fail("Logic Pro is not running") }
    if activateOnNavigate && !running.isActive {
        running.activate()
        usleep(120_000)
    }
    if navStrategy == "select", let idx = index, let table = findMarkerTable(app) {
        let rows = (axAttr(table, kAXRowsAttribute) as? [AXUIElement]) ?? []
        if idx < rows.count {
            // Selecting a row only highlights it in the Marker List; Logic does not
            // move the playhead. Keep the highlight, then always do the real jump.
            let r = AXUIElementSetAttributeValue(table, kAXSelectedRowsAttribute as CFString, [rows[idx]] as CFArray)
            if r != .success { log("Marker List row select failed (\(r.rawValue))") }
        }
    }
    // Navigate > Go to Position… then type "bar beat div tick" + Return.
    guard let item = findMenuPath(app, ["navigate", "go to", "position"])
            ?? findMenuItem(app, matching: { $0.lowercased().hasPrefix("go to position") }) else {
        return fail("Could not find 'Go to Position…' menu item")
    }
    guard axPress(item) else { return fail("Could not press 'Go to Position…'") }
    usleep(150_000)
    let text = pos.prefix(4).map(String.init).joined(separator: " ")
    postText(running.processIdentifier, text)
    postKey(running.processIdentifier, keyCode: 36) // Return
}

/// Walking every window takes 0.5–1.5 s while Logic plays, so controls are cached
/// and only re-searched when the cached element no longer matches.
var transportCache: [String: AXUIElement] = [:]

func findTransportControl(_ app: AXUIElement, role: String, titles: [String]) -> AXUIElement? {
    let key = role + ":" + titles.joined(separator: "|")
    if let el = transportCache[key], axRole(el) == role, titles.contains(axLabel(el)) { return el }
    transportCache[key] = nil
    var found: AXUIElement?
    for w in (axAttr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
        axWalk(w, maxDepth: 12) { el, _ in
            if found != nil { return false }
            let r = axRole(el)
            if r == "AXTable" || r == "AXOutline" || r == "AXScrollArea" { return false }
            if r == role, titles.contains(axLabel(el)) { found = el; return false }
            return true
        }
        if found != nil { break }
    }
    transportCache[key] = found
    return found
}

func transport(_ action: String) {
    guard let (app, running) = logicApp() else { return fail("Logic Pro is not running") }
    // Use the control-bar transport buttons. (Don't match menu titles: "Stop" in the
    // menus is Navigate > Stop Button Options > Stop, a preference, not transport.)
    // "Play" is a checkbox (value 1 while playing). While playing, the button left of
    // it is titled "Stop"; pressing Play while playing restarts playback instead.
    if let play = findTransportControl(app, role: "AXCheckBox", titles: ["play"]) {
        let isPlaying = axString(play, kAXValueAttribute) == "1"
        let wantPlay = action == "play" || (action == "toggle" && !isPlaying)
        if wantPlay {
            if !isPlaying, !axPress(play) { fail("Play press failed") }
            return
        }
        guard isPlaying else { return }
        // Same button is titled "Go to Beginning" when stopped: only press it as "Stop".
        if let stop = findTransportControl(app, role: "AXButton", titles: ["stop", "go to beginning"]),
           axLabel(stop) == "stop" {
            if !axPress(stop) { fail("Stop press failed") }
        } else { fail("Could not find Logic's Stop button") }
        return
    }
    if action == "toggle" || (action == "play" && !midi.playing) || (action == "stop" && midi.playing) || !midi.receiving {
        if activateOnNavigate && !running.isActive { running.activate(); usleep(120_000) }
        postKey(running.processIdentifier, keyCode: 49) // Space
    }
}

// MARK: - Playhead: MIDI clock (preferred) + AX LCD fallback

final class MidiClock {
    var client = MIDIClientRef()
    var dest = MIDIEndpointRef()
    var sixteenths = 0      // from Song Position Pointer
    var clocks = 0          // 24 ppq clocks since last SPP / start
    var playing = false
    var lastEvent = Date.distantPast
    var lastEmit = Date.distantPast
    var clockTimes: [TimeInterval] = []
    var receiving: Bool { Date().timeIntervalSince(lastEvent) < 2.5 }

    var beats: Double { Double(sixteenths) / 4.0 + Double(clocks) / 24.0 }
    /// Tempo from the median spacing of recent clock ticks, using the packets'
    /// own timestamps (ticks often arrive batched). Gaps (> 0.25 s) are skipped.
    var bpm: Double? {
        guard clockTimes.count >= 13 else { return nil }
        let gaps = zip(clockTimes.dropFirst(), clockTimes).map { $0 - $1 }.filter { $0 > 0 && $0 < 0.25 }
        guard gaps.count >= 12 else { return nil }
        let med = gaps.sorted()[gaps.count / 2]
        return 60.0 / (med * 24.0)
    }
    static let hostTicksToSec: Double = {
        var tb = mach_timebase_info_data_t(); mach_timebase_info(&tb)
        return Double(tb.numer) / Double(tb.denom) / 1e9
    }()

    func start() {
        var st = MIDIClientCreateWithBlock("LogicSet" as CFString, &client) { _ in }
        guard st == noErr else { return fail("MIDIClientCreate failed: \(st)") }
        st = MIDIDestinationCreateWithBlock(client, "LogicSet" as CFString, &dest) { [weak self] list, _ in
            self?.handle(list)
        }
        if st != noErr { fail("MIDIDestinationCreate failed: \(st)") }
        else { log("Virtual MIDI destination 'LogicSet' created") }
        st = MIDISourceCreate(client, "LogicSet" as CFString, &source)
        if st != noErr { fail("MIDISourceCreate failed: \(st)") }
        else { log("Virtual MIDI source 'LogicSet' created") }
    }

    var source = MIDIEndpointRef()

    /// MMC Locate (F0 7F 7F 06 44 06 01 hr mn sc fr sf F7). `fps` sets the rate bits.
    func mmcLocate(_ smpte: [Int], fps: Int) {
        let rate: UInt8 = fps == 24 ? 0 : fps == 25 ? 1 : fps == 29 ? 2 : 3
        let t = (smpte + [0, 0, 0, 0, 0]).prefix(5).map { UInt8(clamping: max(0, $0)) }
        let bytes: [UInt8] = [0xF0, 0x7F, 0x7F, 0x06, 0x44, 0x06, 0x01,
                              (rate << 5) | (t[0] & 0x1F), t[1] & 0x7F, t[2] & 0x7F, t[3] & 0x7F, t[4] & 0x7F, 0xF7]
        var list = MIDIPacketList()
        let pkt = MIDIPacketListInit(&list)
        _ = MIDIPacketListAdd(&list, MemoryLayout<MIDIPacketList>.size, pkt, 0, bytes.count, bytes)
        let st = MIDIReceived(source, &list)
        if st != noErr { fail("MMC send failed: \(st)") }
    }

    func handle(_ list: UnsafePointer<MIDIPacketList>) {
        var packets: [([UInt8], TimeInterval)] = []
        for p in list.unsafeSequence() {
            let len = Int(p.pointee.length)
            var bytes: [UInt8] = []
            withUnsafeBytes(of: p.pointee.data) { bytes.append(contentsOf: $0.prefix(len)) }
            let ts = p.pointee.timeStamp
            let t = ts == 0 ? Double(mach_absolute_time()) * MidiClock.hostTicksToSec : Double(ts) * MidiClock.hostTicksToSec
            packets.append((bytes, t))
        }
        // Own queue: the main thread is busy with slow Accessibility walks
        // (marker refresh), which would delay the playhead.
        midiQueue.async { for (b, t) in packets { self.process(b, at: t) } }
    }

    func process(_ bytes: [UInt8], at time: TimeInterval) {
        var i = 0
        var important = false
        while i < bytes.count {
            let b = bytes[i]
            switch b {
            case 0xF8:
                lastEvent = Date()
                if playing {
                    clocks += 1
                    clockTimes.append(time)
                    if clockTimes.count > 48 { clockTimes.removeFirst() }
                }
            case 0xFA: playing = true; sixteenths = 0; clocks = 0; clockTimes.removeAll(); important = true; lastEvent = Date()
            case 0xFB: playing = true; clockTimes.removeAll(); important = true; lastEvent = Date()
            case 0xFC: playing = false; clockTimes.removeAll(); important = true; lastEvent = Date()
            case 0xF2 where i + 2 < bytes.count:
                sixteenths = Int(bytes[i + 1]) | (Int(bytes[i + 2]) << 7)
                clocks = 0; important = true; lastEvent = Date(); i += 2
            default: break
            }
            i += 1
        }
        let now = Date()
        if important || now.timeIntervalSince(lastEmit) > 0.05 {
            lastEmit = now
            var msg: [String: Any] = ["type": "position", "source": "midi", "beats": beats, "playing": playing]
            if let bpm = bpm { msg["bpm"] = bpm }
            emit(msg)
        }
    }
}
let midiQueue = DispatchQueue(label: "midi", qos: .userInteractive)
let midi = MidiClock()

// Logic's LCD exposes each field as its own AXSlider titled "bar", "beat",
// ("division", "tick" when shown), next to a "Play" checkbox.
let lcdFieldNames = ["bar", "beat", "division", "tick"]
var lcdFields: [String: AXUIElement] = [:]
var playButton: AXUIElement?
var lastLCD = ""
var lastLCDChange = Date.distantPast

func axLabel(_ el: AXUIElement) -> String {
    (axString(el, kAXTitleAttribute) ?? axString(el, kAXDescriptionAttribute) ?? "").lowercased()
}

func findLCD(_ app: AXUIElement) {
    lcdFields = [:]; playButton = nil
    for w in (axAttr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
        axWalk(w, maxDepth: 12) { el, _ in
            let role = axRole(el)
            if role == "AXTable" || role == "AXOutline" || role == "AXScrollArea" { return false }
            let label = axLabel(el)
            if role == "AXSlider", lcdFieldNames.contains(label), lcdFields[label] == nil { lcdFields[label] = el }
            if role == "AXCheckBox", label == "play", playButton == nil { playButton = el }
            return true
        }
        if lcdFields["bar"] != nil { return }
        lcdFields = [:]; playButton = nil
    }
}

func readLCD() -> [Int]? {
    guard let barEl = lcdFields["bar"], let bar = axString(barEl, kAXValueAttribute).flatMap({ Int($0) }) else { return nil }
    let rest = lcdFieldNames.dropFirst().map { name -> Int in
        lcdFields[name].flatMap { axString($0, kAXValueAttribute) }.flatMap { Int($0) } ?? 1
    }
    return [bar] + rest
}

func pollLCD() {
    guard !midi.receiving, AXIsProcessTrusted(), let (app, _) = logicApp() else { return }
    var pos = readLCD()
    if pos == nil { findLCD(app); pos = readLCD() }
    guard let p = pos else { return }
    let sig = p.map(String.init).joined(separator: " ")
    if sig != lastLCD { lastLCD = sig; lastLCDChange = Date() }
    let playing: Bool
    if let pb = playButton, let v = axString(pb, kAXValueAttribute) { playing = v == "1" }
    else { playing = Date().timeIntervalSince(lastLCDChange) < 0.6 }
    // Beats are computed in the app (needs time signature); send raw bar position.
    emit(["type": "position", "source": "ax", "barPosition": p, "playing": playing])
}

// MARK: - Diagnostics

func dump() {
    guard let (app, _) = logicApp() else { print("Logic Pro is not running"); return }
    func describe(_ el: AXUIElement) -> String {
        var parts = [axRole(el)]
        if let s = axString(el, kAXSubroleAttribute) { parts.append("[\(s)]") }
        if let t = axString(el, kAXTitleAttribute), !t.isEmpty { parts.append("title=\"\(t)\"") }
        if let v = axString(el, kAXValueAttribute), !v.isEmpty { parts.append("value=\"\(v.prefix(60))\"") }
        if let d = axString(el, kAXDescriptionAttribute), !d.isEmpty { parts.append("desc=\"\(d)\"") }
        return parts.joined(separator: " ")
    }
    print("=== WINDOWS ===")
    for w in (axAttr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
        axWalk(w, maxDepth: 18) { el, d in print(String(repeating: "  ", count: d) + describe(el)); return true }
    }
    print("=== MENUS ===")
    if let bar = axAttr(app, kAXMenuBarAttribute) {
        axWalk(bar as! AXUIElement, maxDepth: 8) { el, d in
            if axRole(el) == "AXMenuItem" || axRole(el) == "AXMenuBarItem" {
                print(String(repeating: "  ", count: d) + (axString(el, kAXTitleAttribute) ?? ""))
            }
            return true
        }
    }
}

func statusMessage() -> [String: Any] {
    ["type": "status", "trusted": AXIsProcessTrusted(), "logicRunning": logicApp() != nil, "midi": midi.receiving]
}

// MARK: - Main

let args = CommandLine.arguments.dropFirst()
if let cmd = args.first {
    switch cmd {
    case "dump": dump()
    case "markers": refreshMarkers(openIfMissing: true, force: true)
    case "check":
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        print("Accessibility trusted: \(AXIsProcessTrustedWithOptions(opts))")
        print("Logic running: \(logicApp() != nil)")
    default: print("usage: logicbridge [dump|markers|check]")
    }
    exit(0)
}

// Daemon mode
let promptOpts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
_ = AXIsProcessTrustedWithOptions(promptOpts)
midi.start()
emit(statusMessage())

DispatchQueue.global().async {
    while let line = readLine() {
        guard let data = line.data(using: .utf8),
              let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let cmd = msg["cmd"] as? String else { continue }
        if cmd == "mmc_locate" {  // no Accessibility needed: don't wait behind the main thread
            if let smpte = msg["smpte"] as? [Int] { midiQueue.async { midi.mmcLocate(smpte, fps: msg["fps"] as? Int ?? 25) } }
            else { fail("mmc_locate: bad smpte") }
            continue
        }
        DispatchQueue.main.async {
            switch cmd {
            case "refresh": refreshMarkers(openIfMissing: true, force: true)
            case "goto":
                if let p = msg["position"] as? [Int] { gotoPosition(p, index: msg["index"] as? Int) }
                else if let s = msg["position"] as? String, let p = parsePosition(s) { gotoPosition(p, index: msg["index"] as? Int) }
                else { fail("goto: bad position") }
            case "play", "stop", "toggle": transport(cmd)
            case "config":
                if let s = msg["navStrategy"] as? String { navStrategy = s }
                if let a = msg["activate"] as? Bool { activateOnNavigate = a }
            case "status": emit(statusMessage())
            default: fail("unknown cmd \(cmd)")
            }
        }
    }
    exit(0) // stdin closed: parent went away
}

var lastStatus = ""
Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { _ in
    let s = statusMessage()
    let sig = "\(s)"
    if sig != lastStatus { lastStatus = sig; emit(s) }
    refreshMarkers(openIfMissing: false)
}
Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in pollLCD() }
refreshMarkers(openIfMissing: true, force: true)
RunLoop.main.run()
