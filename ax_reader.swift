import Cocoa
import ApplicationServices
import Foundation
import Vision

struct WindowDump: Codable {
    let win_index: Int
    let title: String
    let position: [Int]
    let size: [Int]
    let elem_count: Int
    let text: String
}

struct OutputPayload: Codable {
    let status: String
    let windows: [WindowDump]
}

if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--locate-placeholder" {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["en-US"]
    do {
        try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[2])).perform([request])
        let hits = (request.results ?? []).filter {
            $0.topCandidates(1).first?.string.lowercased().hasPrefix("ask anything") == true
        }
        guard hits.count == 1 else {
            print("OCR menemukan \(hits.count) label Ask anything di panel kanan bawah.")
            exit(1)
        }
        let box = hits[0].boundingBox
        print("[\(box.midX),\(1 - box.midY)]")
    } catch {
        print("OCR gagal: \(error.localizedDescription)")
        exit(1)
    }
    exit(0)
}

// Verify the Agent composer before the bridge pastes or submits a task.
func checkComposer(project: String, expected: String) -> String {
    guard AXIsProcessTrusted() else { return "Izin Accessibility belum tersedia." }
    guard let app = NSWorkspace.shared.frontmostApplication,
          app.bundleIdentifier == "com.google.antigravity-ide" else { return "IDE tidak aktif." }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    func read(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(el, key as CFString, &value)
        return value
    }
    func element(_ el: AXUIElement, _ key: String) -> AXUIElement? {
        guard let value = read(el, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }
    let roles = ["AXTextArea", "AXTextField", "AXComboBox"]
    var detail = "Kolom Agent belum ditemukan."
    for attempt in 0..<12 {
        guard app.isActive, let win = element(root, "AXFocusedWindow"),
              let title = read(win, "AXTitle") as? String,
              title == project || title.hasPrefix(project + " — ") || title.hasSuffix(" — " + project)
        else { return "Fokus jendela proyek berubah." }
        if CommandLine.arguments[1] == "--check-project" { return "OK" }
        if let field = element(root, "AXFocusedUIElement") {
            let role = read(field, "AXRole") as? String ?? "unknown"
            let value = read(field, "AXValue") as? String
            let labels = ["AXPlaceholderValue", "AXDescription", "AXTitle"].compactMap {
                read(field, $0) as? String
            }
            if roles.contains(role), value == expected,
               !expected.isEmpty || labels.contains(where: { $0.localizedCaseInsensitiveContains("Ask anything") }) {
                return "OK"
            }
            detail = "Fokus terbaca (\(role)); identitas atau isi kolom Agent belum cocok."
        } else {
            detail = "AXFocusedUIElement belum tersedia setelah Accessibility diaktifkan."
        }
        if expected.isEmpty && (attempt == 2 || attempt == 7) {
            var stack = [win]
            var remaining = 2500
            while let node = stack.popLast(), remaining > 0 {
                remaining -= 1
                let label = ["AXPlaceholderValue", "AXDescription", "AXTitle"].compactMap {
                    read(node, $0) as? String
                }.joined(separator: " ")
                if roles.contains(read(node, "AXRole") as? String ?? ""),
                   label.localizedCaseInsensitiveContains("Ask anything") {
                    AXUIElementSetAttributeValue(node, "AXFocused" as CFString, kCFBooleanTrue)
                    break
                }
                stack += read(node, "AXChildren") as? [AXUIElement] ?? []
            }
        }
        Thread.sleep(forTimeInterval: 0.12)
    }
    return detail
}

if CommandLine.arguments.count == 4, ["--check-composer", "--check-project"].contains(CommandLine.arguments[1]) {
    let status = checkComposer(project: CommandLine.arguments[2], expected: CommandLine.arguments[3])
    print(status)
    exit(status == "OK" ? 0 : 1)
}

let ws = NSWorkspace.shared
guard let app = ws.runningApplications.first(where: {
    $0.bundleIdentifier == "com.openai.codex" ||
    $0.bundleIdentifier == "com.openai.chat" ||
    $0.localizedName == "ChatGPT"
}) else {
    let out = OutputPayload(status: "NO_PROCESS", windows: [])
    if let data = try? JSONEncoder().encode(out), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
    exit(0)
}

let pid = app.processIdentifier
let appElem = AXUIElementCreateApplication(pid)

AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
AXUIElementSetAttributeValue(appElem, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

var winsRef: CFTypeRef?
let res = AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winsRef)
guard res == .success, let wins = winsRef as? [AXUIElement], !wins.isEmpty else {
    let status: String
    if !AXIsProcessTrusted() || res == .apiDisabled {
        status = "ACCESSIBILITY_PERMISSION_REQUIRED"
    } else if res != .success {
        status = "AX_WINDOWS_ERROR_\(res.rawValue)"
    } else {
        status = "NO_VISIBLE_WINDOW_IN_CURRENT_SPACE"
    }
    let out = OutputPayload(status: status, windows: [])
    if let data = try? JSONEncoder().encode(out), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
    exit(0)
}

let ignoreSet: Set<String> = [
    "group", "close button", "minimize button", "full screen button",
    "Unpin chat", "Chat actions", "Pin chat", "Sidebar", "New chat"
]

let goBack = CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--back-from"
let selectRoom = CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--select-room"
let roomProbe = goBack || selectRoom || (CommandLine.arguments.count >= 3 && CommandLine.arguments[1] == "--probe-room")
var candidates: [AXUIElement] = []
let wantedRooms = Set(CommandLine.arguments.dropFirst(2))
var roomMatches: [[String: String]] = []
var windowDumps: [WindowDump] = []

for (idx, win) in wins.enumerated() {
    var winTitle = "Untitled"
    var titleRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &titleRef) == .success,
       let t = titleRef as? String, !t.isEmpty {
        winTitle = t
    }

    var pos = [0, 0]
    var posRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(win, kAXPositionAttribute as CFString, &posRef) == .success,
       let pVal = posRef {
        var cgPt = CGPoint.zero
        if AXValueGetValue(pVal as! AXValue, .cgPoint, &cgPt) {
            pos = [Int(cgPt.x), Int(cgPt.y)]
        }
    }

    var sz = [0, 0]
    var szRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &szRef) == .success,
       let sVal = szRef {
        var cgSz = CGSize.zero
        if AXValueGetValue(sVal as! AXValue, .cgSize, &cgSz) {
            sz = [Int(cgSz.width), Int(cgSz.height)]
        }
    }

    var collected: [String] = []
    var seen = Set<CFHashCode>()
    var visitedCount = 0

    let readMessages = CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--pilot-messages"
    var userMessages = [[String]]()
    var webTitles = [String]()
    func attr(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
        var v: CFTypeRef?
        AXUIElementCopyAttributeValue(e, key as CFString, &v)
        return v
    }
    func walk(_ element: AXUIElement, depth: Int, messageIndex: Int? = nil, nav: Bool = false, inProject: Bool = false) {
        if depth > 65 || visitedCount > 15000 { return }
        let h = CFHash(element)
        if seen.contains(h) { return }
        seen.insert(h)
        visitedCount += 1

        let inNav = nav || (selectRoom && attr(element, "AXSubrole") as? String == "AXLandmarkNavigation")
        let inFolder = inProject || (selectRoom && (attr(element, "AXDOMClassList") as? [String] ?? []).contains("group/cwd"))
        var index = messageIndex
        if readMessages {
            let classes = attr(element, "AXDOMClassList") as? [String] ?? []
            if classes.contains("bg-user-message") {
                index = userMessages.count
                userMessages.append([])
            }
            let role = attr(element, "AXRole") as? String
            if role == "AXWebArea", let title = attr(element, "AXTitle") as? String { webTitles.append(title) }
            if let i = index, role == "AXStaticText", let text = attr(element, "AXValue") as? String {
                userMessages[i].append(text)
            }
        }
        for key in ["AXValue", "AXDescription", "AXTitle"] {
            var valRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, key as CFString, &valRef) == .success,
               let str = valRef as? String {
                let clean = str.trimmingCharacters(in: .whitespacesAndNewlines)
                if clean.count > 2 && !ignoreSet.contains(clean) {
                    if (roomProbe && wantedRooms.contains(clean)) || (goBack && clean == "Back" && wantedRooms.contains(winTitle)) {
                        var role: CFTypeRef?
                        AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
                        if goBack, clean == "Back", role as? String == "AXButton", !candidates.contains(where: { CFEqual($0, element) }) { candidates.append(element) }
                        if selectRoom, wins.count == 1, !wantedRooms.contains(winTitle),
                           role as? String == "AXButton", inNav, !inFolder, !candidates.contains(where: { CFEqual($0, element) }) {
                            candidates.append(element)
                        }
                        roomMatches.append(["room": clean, "window": winTitle, "attribute": key, "role": role as? String ?? "unknown"])
                    }
                    if collected.last != clean {
                        collected.append(clean)
                    }
                }
            }
        }

        for childKey in ["AXChildren", "AXContents", "AXVisibleChildren"] {
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, childKey as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children {
                    walk(child, depth: depth + 1, messageIndex: index, nav: inNav, inProject: inFolder)
                }
            }
        }
    }

    walk(win, depth: 0)

    if readMessages {
        guard wins.count == 1, webTitles == [winTitle] else { print("{}"); exit(0) }
        let payload: [String: Any] = ["title": winTitle, "messages": userMessages.map { $0.joined(separator: "\n") }]
        let data = try JSONSerialization.data(withJSONObject: payload)
        print(String(decoding: data, as: UTF8.self))
        exit(0)
    }
    windowDumps.append(WindowDump(
        win_index: idx,
        title: winTitle,
        position: pos,
        size: sz,
        elem_count: collected.count,
        text: collected.joined(separator: "\n")
    ))
}

if selectRoom || goBack {
    guard candidates.count == 1, AXUIElementPerformAction(candidates[0], kAXPressAction as CFString) == .success else {
        print("Pilihan Recents: \(candidates.count); AXPress belum terkonfirmasi.")
        exit(1)
    }
    print("AXPress OK")
    exit(0)
}
if roomProbe {
    let payload: [String: Any] = ["status": "OK", "window_count": wins.count, "matches": roomMatches]
    let data = try JSONSerialization.data(withJSONObject: payload)
    print(String(decoding: data, as: UTF8.self))
    exit(0)
}
let finalOut = OutputPayload(status: "OK", windows: windowDumps)
if let data = try? JSONEncoder().encode(finalOut), let str = String(data: data, encoding: .utf8) {
    print(str)
}
