// Isolation engine for macOS. Speaks JSON lines on stdin/stdout, the same protocol as GhostHost.exe.
//
// macOS offers no second desktop, so this keeps the app out of the way instead:
//   - it never becomes the active app: whenever it tries, the user's app gets the focus straight back
//   - its windows are parked past the corner of the screen, where they still draw and can be pictured
//   - its sound is cut at the source by a muted process tap (macOS 14.4 or newer)
//   - input goes to the app's process only; the user's pointer and keyboard are never touched
import AppKit
import ApplicationServices
import AudioToolbox
import CoreAudio
import Vision

typealias Dict = [String: Any]
struct Fail: Error { let text: String; init(_ t: String) { text = t } }

func num(_ q: Dict, _ k: String) -> Double? { (q[k] as? NSNumber)?.doubleValue }
func str(_ q: Dict, _ k: String) -> String? { q[k] as? String }

// MARK: Accessibility helpers

func axGet(_ e: AXUIElement, _ name: String) -> AnyObject? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func axText(_ e: AXUIElement, _ name: String) -> String { (axGet(e, name) as? String) ?? "" }
func axRect(_ e: AXUIElement) -> CGRect {
    var p = CGPoint.zero, s = CGSize.zero
    if let v = axGet(e, kAXPositionAttribute) { AXValueGetValue(v as! AXValue, .cgPoint, &p) }
    if let v = axGet(e, kAXSizeAttribute) { AXValueGetValue(v as! AXValue, .cgSize, &s) }
    return CGRect(origin: p, size: s)
}
func axMove(_ e: AXUIElement, _ point: CGPoint) {
    var p = point
    if let v = AXValueCreate(.cgPoint, &p) { AXUIElementSetAttributeValue(e, kAXPositionAttribute as CFString, v) }
}
func axResize(_ e: AXUIElement, _ size: CGSize) {
    var s = size
    if let v = AXValueCreate(.cgSize, &s) { AXUIElementSetAttributeValue(e, kAXSizeAttribute as CFString, v) }
}

let roleNames = ["AXButton": "Button", "AXTextField": "Edit", "AXTextArea": "Edit", "AXCheckBox": "CheckBox", "AXRadioButton": "RadioButton", "AXPopUpButton": "ComboBox",
                 "AXComboBox": "ComboBox", "AXStaticText": "Text", "AXSlider": "Slider", "AXLink": "Hyperlink", "AXMenuItem": "MenuItem", "AXWindow": "Window", "AXImage": "Image"]

func axName(_ e: AXUIElement) -> String {
    for a in [kAXTitleAttribute, kAXDescriptionAttribute] { let t = axText(e, a); if !t.isEmpty { return t } }
    if let label = axGet(e, kAXTitleUIElementAttribute) { let t = axText(label as! AXUIElement, kAXValueAttribute); if !t.isEmpty { return t } }
    return axText(e, kAXRoleAttribute) == "AXStaticText" ? axText(e, kAXValueAttribute) : ""
}

let keyCodes: [String: CGKeyCode] = ["a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, " ": 49, "`": 50, "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111, "home": 115, "pageup": 116, "delete": 117, "end": 119,
    "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126, "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126, "shift": 56, "control": 59, "ctrl": 59, "alt": 58, "option": 58, "meta": 55, "cmd": 55, "command": 55]
let modifierFlags: [String: CGEventFlags] = ["shift": .maskShift, "control": .maskControl, "ctrl": .maskControl, "alt": .maskAlternate, "option": .maskAlternate, "meta": .maskCommand, "cmd": .maskCommand, "command": .maskCommand]

struct Win { let id: CGWindowID; let pid: pid_t; let title: String; let rect: CGRect; let layer: Int }

final class Host {
    let app = Process()
    var launched = false
    var pid: pid_t = 0
    var tree: Set<pid_t> = []
    var userApp = NSWorkspace.shared.frontmostApplication
    var focusReturned = 0
    var parked = 0
    var muted: [pid_t: AudioObjectID] = [:]
    var lateMute = false
    var unmuted = false
    var dialogs: [String: Dict] = [:]
    var tmp = NSTemporaryDirectory() + "ghost-test-mac-\(getpid())"
    var held: CGEventFlags = []
    let lock = NSRecursiveLock()

    init() {
        try? FileManager.default.createDirectory(atPath: tmp, withIntermediateDirectories: true)
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] n in
            guard let self = self, let a = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self.lock.lock(); defer { self.lock.unlock() }
            if self.launched && self.descendants().contains(a.processIdentifier) {
                self.userApp?.activate(options: [])
                self.focusReturned += 1
            } else { self.userApp = a }
        }
    }

    // MARK: processes

    func descendants() -> Set<pid_t> {
        guard launched else { return [] }
        var all: Set<pid_t> = [pid], queue = [pid]
        while let p = queue.popLast() {
            var kids = [pid_t](repeating: 0, count: 512)
            let n = Int(proc_listchildpids(p, &kids, Int32(kids.count * MemoryLayout<pid_t>.size)))
            for k in kids.prefix(max(0, min(n, kids.count))) where k > 0 && all.insert(k).inserted { queue.append(k) }
        }
        tree.formUnion(all)
        return tree.filter { kill($0, 0) == 0 }
    }

    // MARK: windows

    func windows() -> [Win] {
        let mine = descendants()
        let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [Dict] ?? []
        return list.compactMap { w in
            guard let owner = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, mine.contains(owner),
                  let id = (w[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b),
                  let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue, layer >= 0, layer < 25,
                  (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false, r.width > 1, r.height > 1 else { return nil }
            return Win(id: id, pid: owner, title: w[kCGWindowName as String] as? String ?? "", rect: r, layer: layer)
        }
    }

    func describe(_ w: Win) -> Dict {
        ["hwnd": Int(w.id), "title": w.title, "class": "", "rect": [Int(w.rect.minX), Int(w.rect.minY), Int(w.rect.width), Int(w.rect.height)], "pid": Int(w.pid),
         "visible": true, "minimized": false, "enabled": true, "notResponding": false]
    }

    /// Windows are pushed past the bottom right corner. One point stays on the screen, or macOS would pull them back.
    func park() {
        guard let screen = NSScreen.screens.map({ $0.frame }).max(by: { $0.maxX < $1.maxX }), let main = NSScreen.screens.first else { return }
        let corner = CGPoint(x: screen.maxX - 1, y: main.frame.maxY - screen.minY - 1)
        for p in descendants() {
            let e = AXUIElementCreateApplication(p)
            AXUIElementSetMessagingTimeout(e, 0.2)
            for w in (axGet(e, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
                let r = axRect(w)
                if r.width > 0 && r.minX < corner.x - 60 { axMove(w, corner); parked += 1 }
            }
        }
    }

    func pick(_ q: Dict) throws -> Win {
        var all = windows()
        if let h = num(q, "hwnd") { all = all.filter { Double($0.id) == h } }
        if let t = str(q, "window") { all = all.filter { $0.title.lowercased().contains(t.lowercased()) } }
        guard let w = all.first(where: { $0.rect.width > 40 && $0.rect.height > 30 }) ?? all.first else { throw Fail("no visible window") }
        return w
    }

    func axWindow(_ w: Win) -> AXUIElement? {
        let all = (axGet(AXUIElementCreateApplication(w.pid), kAXWindowsAttribute) as? [AXUIElement]) ?? []
        return all.first { axText($0, kAXTitleAttribute) == w.title && abs(axRect($0).width - w.rect.width) < 2 } ?? all.first
    }

    // MARK: sound

    func muteNew() {
        guard #available(macOS 14.4, *) else { unmuted = true; return }
        for p in descendants() where muted[p] == nil {
            var q = p, obj = AudioObjectID(kAudioObjectUnknown), size = UInt32(MemoryLayout<AudioObjectID>.size)
            var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, UInt32(MemoryLayout<pid_t>.size), &q, &size, &obj) == noErr, obj != kAudioObjectUnknown else { continue }
            let d = CATapDescription(stereoMixdownOfProcesses: [obj])
            d.muteBehavior = .muted
            d.isPrivate = true
            var tap = AudioObjectID(kAudioObjectUnknown)
            if AudioHardwareCreateProcessTap(d, &tap) == noErr { muted[p] = tap; if isPlaying(obj) { lateMute = true } } else { unmuted = true }
        }
    }

    func isPlaying(_ obj: AudioObjectID) -> Bool {
        var v: UInt32 = 0, size = UInt32(4)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyIsRunningOutput, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        return AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, &v) == noErr && v != 0
    }

    func audio() -> Dict { ["ok": true, "producedAudio": lateMute, "metered": false, "allSessionsMuted": !unmuted, "error": "sound level is not measured on macOS"] }

    // MARK: launch and state

    func launch(_ q: Dict) throws -> Dict {
        guard !launched, let command = str(q, "command") else { throw Fail("nothing to launch") }
        if let bundle = command.range(of: ".app/").map({ String(command[..<$0.lowerBound]) + ".app" }), q["refuseIfRunning"] != nil,
           NSWorkspace.shared.runningApplications.contains(where: { $0.bundleURL?.path == bundle }) {
            return ["ok": false, "alreadyRunning": true, "error": "This app is already running. Testing it now could disturb the copy in use."]
        }
        app.executableURL = URL(fileURLWithPath: command)
        app.arguments = q["args"] as? [String] ?? []
        if let c = str(q, "cwd") { app.currentDirectoryURL = URL(fileURLWithPath: c) }
        if let e = q["env"] as? Dict { app.environment = e.mapValues { "\($0)" } }
        app.standardInput = str(q, "stdin").flatMap { FileHandle(forReadingAtPath: $0) } ?? FileHandle.nullDevice
        for (k, set) in [("stdout", { (h: FileHandle) in self.app.standardOutput = h }), ("stderr", { (h: FileHandle) in self.app.standardError = h })] {
            if let f = str(q, k) { FileManager.default.createFile(atPath: f, contents: nil); if let h = FileHandle(forWritingAtPath: f) { set(h) } }
        }
        try app.run()
        pid = app.processIdentifier
        launched = true
        Thread.detachNewThread { [weak self] in
            // Fast while the app starts, which is when windows and sound first appear.
            var n = 0
            while let me = self {
                me.lock.lock(); me.muteNew(); me.park(); me.lock.unlock()
                n += 1
                usleep(n < 1500 ? 8000 : 60000)
            }
        }
        return ["pid": Int(pid)]
    }

    func state() -> Dict {
        let wins = windows(), pids = descendants()
        for p in pids {
            for w in (axGet(AXUIElementCreateApplication(p), kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
                let sheets = (axGet(w, kAXChildrenAttribute) as? [AXUIElement] ?? []).filter { axText($0, kAXRoleAttribute) == "AXSheet" }
                for d in sheets + (["AXDialog", "AXSystemDialog"].contains(axText(w, kAXSubroleAttribute)) ? [w] : []) {
                    var words: [String] = []
                    walk(d, 0) { e, _ in if axText(e, kAXRoleAttribute) == "AXStaticText" { words.append(axText(e, kAXValueAttribute)) }; return words.count < 40 }
                    let title = axText(w, kAXTitleAttribute), text = words.joined(separator: " ")
                    dialogs[title + text] = ["title": title, "text": text]
                }
            }
        }
        var bytes: UInt64 = 0, cpu: UInt64 = 0, handles = 0
        for p in pids {
            var u = rusage_info_v2()
            let ok = withUnsafeMutablePointer(to: &u) { $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(p, RUSAGE_INFO_V2, $0) } }
            if ok == 0 { bytes += u.ri_phys_footprint; cpu += (u.ri_user_time + u.ri_system_time) / 1_000_000 }
            handles += max(0, Int(proc_pidinfo(p, PROC_PIDLISTFDS, 0, nil, 0)) / MemoryLayout<proc_fdinfo>.size)
        }
        let exited = launched && !app.isRunning
        return ["exited": exited, "exitCode": exited ? Int(app.terminationStatus) as Any : NSNull(), "windows": wins.map(describe), "dialogs": Array(dialogs.values), "processCount": pids.count, "childProcesses": [String](),
                "privateBytes": bytes, "cpuMs": cpu, "handles": handles, "gdiObjects": 0, "notResponding": false, "maxNotRespondingMs": 0, "audio": audio(), "blockedLaunches": [Dict]()]
    }

    // MARK: pictures

    func image(_ w: Win) throws -> CGImage {
        let file = tmp + "/shot.png"
        try? FileManager.default.removeItem(atPath: file)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        p.arguments = ["-x", "-o", "-l\(w.id)", file] // -x: without the shutter sound
        p.standardError = FileHandle.nullDevice
        try p.run(); p.waitUntilExit()
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil), let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { throw Fail("the window could not be pictured") }
        return img
    }

    func pixels(_ img: CGImage) -> [UInt8] {
        var data = [UInt8](repeating: 0, count: img.width * img.height * 4)
        data.withUnsafeMutableBytes { b in
            let c = CGContext(data: b.baseAddress, width: img.width, height: img.height, bitsPerComponent: 8, bytesPerRow: img.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            c?.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
        }
        return data
    }

    func screenshot(_ q: Dict) throws -> Dict {
        let w = try pick(q), img = try image(w), px = pixels(img)
        var colors = Set<UInt32>(), top = Int(30 * Double(img.width) / Double(w.rect.width)) // the title bar does not count as content
        if top >= img.height { top = 0 }
        var i = top * img.width * 4
        while i + 2 < px.count && colors.count < 64 { colors.insert(UInt32(px[i]) << 16 | UInt32(px[i + 1]) << 8 | UInt32(px[i + 2])); i += 4 * 101 }
        if let path = str(q, "path") { try? FileManager.default.removeItem(atPath: path); try FileManager.default.copyItem(atPath: tmp + "/shot.png", toPath: path) }
        return ["width": img.width, "height": img.height, "title": w.title, "method": "screencapture", "contentColors": colors.count, "blank": colors.count <= 1, "path": str(q, "path") as Any]
    }

    /// Positions are in window points, the same unit that clicks use, whatever the display's pixel density.
    func look(_ q: Dict) throws -> Dict {
        let w = try pick(q), full = try image(w), k = Double(full.width) / Double(w.rect.width)
        let region = (q["region"] as? [NSNumber])?.map { $0.doubleValue } ?? [0, 0, Double(w.rect.width), Double(w.rect.height)]
        guard region.count == 4, let img = full.cropping(to: CGRect(x: region[0] * k, y: region[1] * k, width: region[2] * k, height: region[3] * k)) else { throw Fail("the region lies outside the window") }
        var out: Dict = ["width": Int(w.rect.width), "height": Int(w.rect.height)]
        if q["text"] as? Bool == true {
            let r = VNRecognizeTextRequest()
            r.recognitionLevel = .accurate
            r.usesLanguageCorrection = false
            try VNImageRequestHandler(cgImage: img, options: [:]).perform([r])
            func rect(_ b: CGRect) -> [Int] { [Int(region[0] + Double(b.minX) * region[2]), Int(region[1] + (1 - Double(b.maxY)) * region[3]), Int(Double(b.width) * region[2]), Int(Double(b.height) * region[3])] }
            out["lines"] = (r.results ?? []).compactMap { o -> Dict? in
                guard let c = o.topCandidates(1).first else { return nil }
                var words: [Dict] = []
                c.string.enumerateSubstrings(in: c.string.startIndex..., options: .byWords) { s, range, _, _ in
                    if let s = s, let b = try? c.boundingBox(for: range) { words.append(["text": s, "rect": rect(b.boundingBox)]) }
                }
                return ["text": c.string, "rect": rect(o.boundingBox), "words": words]
            }
        }
        if let x = num(q, "x"), let y = num(q, "y") {
            let px = pixels(full), i = (min(full.height - 1, max(0, Int(y * k))) * full.width + min(full.width - 1, max(0, Int(x * k)))) * 4
            out["color"] = [Int(px[i]), Int(px[i + 1]), Int(px[i + 2])]
        }
        if q["fingerprint"] as? Bool == true {
            let px = pixels(img)
            var d = Data(capacity: 96 * 54 * 3)
            for j in 0..<54 { for c in 0..<96 { let i = (j * img.height / 54 * img.width + c * img.width / 96) * 4; d.append(contentsOf: px[i..<(i + 3)]) } }
            out["fingerprint"] = d.base64EncodedString()
        }
        return out
    }

    // MARK: controls

    func walk(_ e: AXUIElement, _ depth: Int, _ visit: (AXUIElement, Int) -> Bool) {
        guard depth < 40, visit(e, depth) else { return }
        for c in (axGet(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { walk(c, depth + 1, visit) }
    }

    func node(_ e: AXUIElement, _ origin: CGPoint) -> Dict {
        let role = axText(e, kAXRoleAttribute), r = axRect(e)
        let value = axGet(e, kAXValueAttribute)
        return ["type": roleNames[role] ?? String(role.dropFirst(2)), "name": axName(e), "automationId": axText(e, "AXIdentifier"), "value": (value as? String) ?? (value as? NSNumber)?.stringValue ?? "",
                "enabled": (axGet(e, kAXEnabledAttribute) as? Bool) ?? true, "rect": [Int(r.minX - origin.x), Int(r.minY - origin.y), Int(r.width), Int(r.height)]]
    }

    func find(_ q: Dict) throws -> AXUIElement? {
        let w = try pick(q)
        guard let root = axWindow(w) else { throw Fail("the window has no readable controls") }
        var hits: [AXUIElement] = []
        let index = Int(num(q, "index") ?? 0)
        walk(root, 0) { e, _ in
            let n = node(e, .zero), name = n["name"] as! String, value = n["value"] as! String
            if let x = str(q, "name"), name != x { return true }
            if let x = str(q, "text"), !name.lowercased().contains(x.lowercased()) && !value.lowercased().contains(x.lowercased()) { return true }
            if let x = str(q, "automationId"), n["automationId"] as! String != x { return true }
            if let x = str(q, "controlType"), (n["type"] as! String).lowercased() != x.lowercased() { return true }
            hits.append(e)
            return hits.count <= index
        }
        return index < hits.count ? hits[index] : nil
    }

    func tree(_ q: Dict) -> Dict {
        var count = 0
        let limit = Int(num(q, "maxNodes") ?? 800)
        func build(_ e: AXUIElement, _ origin: CGPoint, _ depth: Int) -> Dict {
            count += 1
            var n = node(e, origin)
            var kids: [Dict] = []
            if depth < 40 { for c in (axGet(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] where count < limit { kids.append(build(c, origin, depth + 1)) } }
            if !kids.isEmpty { n["children"] = kids }
            return n
        }
        let all = windows().compactMap { w -> Dict? in axWindow(w).map { build($0, w.rect.origin, 0) } }
        return ["windows": all, "nodeCount": count]
    }

    var hasTarget: (Dict) -> Bool = { q in ["name", "text", "automationId", "controlType"].contains { q[$0] != nil } }

    // MARK: input, sent to the app's process only

    func post(_ e: CGEvent?, _ w: Win) {
        guard let e = e else { return }
        e.flags = held
        for f: UInt32 in [91, 92] { if let field = CGEventField(rawValue: f) { e.setIntegerValueField(field, value: Int64(w.id)) } } // the window under the pointer, without which many apps ignore the click
        e.postToPid(w.pid)
    }

    func mouse(_ q: Dict) throws -> Dict {
        let w = try pick(q), op = str(q, "op") ?? "click", b = str(q, "button") ?? "left"
        var p = CGPoint(x: w.rect.minX + (num(q, "x") ?? Double(w.rect.width) / 2), y: w.rect.minY + (num(q, "y") ?? Double(w.rect.height) / 2))
        let kinds: (CGEventType, CGEventType, CGEventType, CGMouseButton) = b == "right" ? (.rightMouseDown, .rightMouseUp, .rightMouseDragged, .right) : b == "middle" ? (.otherMouseDown, .otherMouseUp, .otherMouseDragged, .center) : (.leftMouseDown, .leftMouseUp, .leftMouseDragged, .left)
        func send(_ t: CGEventType, _ clicks: Int = 1) { let e = CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: kinds.3); e?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)); post(e, w) }
        switch op {
        case "click":
            send(.mouseMoved)
            for n in 1...(q["dblClick"] as? Bool == true ? 2 : 1) { send(kinds.0, n); usleep(UInt32(num(q, "holdMs") ?? 30) * 1000); send(kinds.1, n) }
        case "move": send(.mouseMoved)
        case "down": send(kinds.0)
        case "up": send(kinds.1)
        case "wheel": post(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: Int32((num(q, "delta") ?? -120) / 40), wheel2: 0, wheel3: 0), w)
        case "drag":
            let from = p, to = CGPoint(x: w.rect.minX + (num(q, "toX") ?? 0), y: w.rect.minY + (num(q, "toY") ?? 0)), steps = max(2, Int(num(q, "steps") ?? 12))
            send(kinds.0)
            for i in 1...steps { let t = CGFloat(i) / CGFloat(steps); p = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t); send(kinds.2); usleep(12000) }
            send(kinds.1)
        default: throw Fail("unknown mouse op: \(op)")
        }
        usleep(30000)
        return ["method": "event-to-process"]
    }

    func click(_ q: Dict) throws -> Dict {
        guard hasTarget(q) else { return try mouse(q) }
        guard let e = try find(q) else { throw Fail("element not found") }
        if (axGet(e, kAXEnabledAttribute) as? Bool) == false && q["force"] as? Bool != true { throw Fail("element is disabled") }
        if q["mouse"] as? Bool != true && q["button"] == nil && AXUIElementPerformAction(e, kAXPressAction as CFString) == .success { return ["method": "press"] }
        let w = try pick(q), r = axRect(e)
        var m = q
        m["x"] = NSNumber(value: Double(r.midX - w.rect.minX)); m["y"] = NSNumber(value: Double(r.midY - w.rect.minY))
        return try mouse(m)
    }

    func fill(_ q: Dict) throws -> Dict {
        guard let e = try find(q) else { throw Fail("element not found") }
        let v = str(q, "value") ?? ""
        AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        guard AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, v as CFString) == .success else { throw Fail("the element does not accept text") }
        return ["value": axText(e, kAXValueAttribute)]
    }

    func key(_ q: Dict) throws -> Dict {
        let w = try pick(q), raw = str(q, "key") ?? "Enter", op = str(q, "op") ?? "press"
        let parts = raw.count > 1 ? raw.split(separator: "+").map { $0.lowercased() } : [raw.lowercased()]
        let codes = try parts.map { p -> CGKeyCode in
            let name = p.hasPrefix("key") && p.count == 4 ? String(p.dropFirst(3)) : p
            guard let c = keyCodes[name] else { throw Fail("unknown key: \(p)") }
            return c
        }
        if op != "up" { for (i, c) in codes.enumerated() { if let f = modifierFlags[parts[i]] { held.insert(f) }; post(CGEvent(keyboardEventSource: nil, virtualKey: c, keyDown: true), w) } }
        if op == "press" { usleep(UInt32(num(q, "holdMs") ?? 20) * 1000) }
        if op != "down" { for (i, c) in codes.enumerated().reversed() { if let f = modifierFlags[parts[i]] { held.remove(f) }; post(CGEvent(keyboardEventSource: nil, virtualKey: c, keyDown: false), w) } }
        return ["key": raw]
    }

    func text(_ q: Dict) throws -> Dict {
        let w = try pick(q), value = str(q, "value") ?? ""
        for ch in value {
            let units = Array(String(ch).utf16), code: CGKeyCode = ch == "\n" ? 36 : 0
            for down in [true, false] {
                let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
                if ch != "\n" { e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units) }
                post(e, w)
            }
            usleep(UInt32(num(q, "delayMs") ?? 5) * 1000)
        }
        return ["typed": value.count]
    }

    func window(_ q: Dict) throws -> Dict {
        let w = try pick(q), op = str(q, "op") ?? ""
        if op == "activate" { return [:] } // it must never become the active app
        guard let e = axWindow(w) else { throw Fail("the window cannot be controlled") }
        switch op {
        case "close":
            guard let b = axGet(e, kAXCloseButtonAttribute) else { throw Fail("the window has no close button") }
            AXUIElementPerformAction(b as! AXUIElement, kAXPressAction as CFString)
            usleep(200_000)
            if windows().isEmpty { NSRunningApplication(processIdentifier: pid)?.terminate() } // Mac apps keep running without windows, so quit as well
        case "resize": axResize(e, CGSize(width: num(q, "width") ?? 800, height: num(q, "height") ?? 600))
        case "maximize": if let s = NSScreen.main?.visibleFrame { axResize(e, s.size) }
        case "minimize", "restore": AXUIElementSetAttributeValue(e, kAXMinimizedAttribute as CFString, op == "minimize" ? kCFBooleanTrue : kCFBooleanFalse)
        default: throw Fail("unknown window op: \(op)")
        }
        return [:]
    }

    // MARK: protocol

    func handle(_ cmd: String, _ q: Dict) throws -> Dict {
        switch cmd {
        case "launch": return try launch(q)
        case "poll": return ["exited": launched && !app.isRunning, "exitCode": launched && !app.isRunning ? Int(app.terminationStatus) as Any : NSNull()]
        case "state": return state()
        case "windows": return ["windows": windows().map(describe)]
        case "screenshot": return try screenshot(q)
        case "look": return try look(q)
        case "tree": return tree(q)
        case "find":
            let w = try? pick(q)
            guard w != nil, let e = try find(q) else { return ["found": false] }
            return ["found": true, "element": node(e, w!.rect.origin)]
        case "click": return try click(q)
        case "fill": return try fill(q)
        case "mouse": return try mouse(q)
        case "key": return try key(q)
        case "text": return try text(q)
        case "window": return try window(q)
        case "audio": return audio()
        default: throw Fail("unknown command: \(cmd)")
        }
    }

    func stop() -> Dict {
        var last = state()
        for sig in [SIGTERM, SIGKILL] {
            for p in descendants() { kill(p, sig) }
            let end = Date().addingTimeInterval(1.5)
            while !descendants().isEmpty && Date() < end { usleep(50000) }
        }
        if #available(macOS 14.4, *) { for t in muted.values { AudioHardwareDestroyProcessTap(t) } }
        try? FileManager.default.removeItem(atPath: tmp)
        last["remainingProcesses"] = descendants().count
        last["leakedWindows"] = [String]()
        last["leakCheck"] = false // windows may show for a moment before they are parked, so no claim is made
        last["clipboard"] = ["mode": "shared", "intact": NSNull()] as Dict
        last["isolation"] = ["method": "parked-windows", "focusReturned": focusReturned, "muted": !unmuted, "hidden": parked > 0 || windows().isEmpty] as Dict
        return last
    }
}

setvbuf(stdout, nil, _IOLBF, 0)
func send(_ d: Dict) {
    if let data = try? JSONSerialization.data(withJSONObject: d), let s = String(data: data, encoding: .utf8) { print(s) } else { print("{\"id\":\(d["id"] as? Int ?? 0),\"ok\":false,\"error\":\"the answer could not be encoded\"}") }
}

if CommandLine.arguments.contains("--check") {
    // Only looks at the permissions; asking for them would pop up a dialog in front of the user.
    print("{\"accessibility\":\(AXIsProcessTrusted()),\"screenRecording\":\(CGPreflightScreenCaptureAccess())}")
    exit(0)
}

_ = NSApplication.shared
NSApp.setActivationPolicy(.prohibited)
let host = Host()
signal(SIGTERM) { _ in for p in host.tree { kill(p, SIGKILL) }; _exit(0) }
Thread.detachNewThread {
    while let line = readLine() {
        guard let q = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? Dict, let cmd = q["cmd"] as? String else { continue }
        host.lock.lock()
        var r: Dict
        do { r = cmd == "quit" ? host.stop() : try host.handle(cmd, q) } catch let f as Fail { r = ["ok": false, "error": f.text] } catch { r = ["ok": false, "error": error.localizedDescription] }
        host.lock.unlock()
        if r["ok"] == nil { r["ok"] = true }
        r["id"] = q["id"]
        send(r)
        if cmd == "quit" { exit(0) }
    }
    host.lock.lock()
    _ = host.stop()
    exit(0)
}
send(["ready": true])
RunLoop.main.run()
