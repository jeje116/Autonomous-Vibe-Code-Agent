import Cocoa
import ApplicationServices
import Foundation

func attr(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
    var v: CFTypeRef?
    AXUIElementCopyAttributeValue(el, key as CFString, &v)
    return v
}
func str(_ el: AXUIElement, _ key: String) -> String { attr(el,key) as? String ?? "" }
func fail(_ message: String) -> Never { FileHandle.standardError.write(Data(message.utf8)); exit(1) }
let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 2 else { fail("mode and room required") }
let ide = args[0].hasPrefix("ide")
let selectRoom = args[0] == "chat-select"
let bundle = ide ? "com.google.antigravity-ide" : "com.openai.codex"
guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else { fail("Missing app") }
let root = AXUIElementCreateApplication(app.processIdentifier)
AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
let wins = (attr(root,"AXWindows") as? [AXUIElement] ?? []).filter {
    let title = str($0,"AXTitle")
    return selectRoom || title == args[1] || (ide && (title.hasPrefix(args[1]+" — ") || title.hasSuffix(" — "+args[1])))
}
guard wins.count == 1 else { fail("Missing or ambiguous window " + args[1]) }
let win = wins[0]
let originalTitle = str(win,"AXTitle")
var seen = Set<AXUIElement>()
var elements = [AXUIElement]()
var rows = [[String:Any]]()
func walk(_ el: AXUIElement, _ parent: Int) {
    guard seen.count < 16000, seen.insert(el).inserted else { return }
    let index = rows.count
    var row: [String:Any] = ["p":parent, "r":str(el,"AXRole")]
    for key in ["AXValue","AXDescription","AXTitle","AXIdentifier","AXDOMIdentifier","AXPlaceholderValue"] {
        if let v = attr(el,key) as? String, !v.isEmpty { row[key] = v }
    }
    if let url = attr(el,"AXURL") as? URL { row["url"] = url.absoluteString }
    if let classes = attr(el,"AXDOMClassList") as? [String], !classes.isEmpty { row["classes"] = classes }
    rows.append(row)
    elements.append(el)
    for child in attr(el,"AXChildren") as? [AXUIElement] ?? [] { walk(child,index) }
}
walk(win,-1)
if args[0] == "chat-rename" {
    guard args.count == 3, ["DONE", "HOLD"].contains(args[2]) else { fail("Invalid room status") }
    let newTitle = originalTitle + " - " + args[2]
    func refresh() {
        rows.removeAll(); elements.removeAll(); seen.removeAll()
        walk(win,-1)
    }
    func press(_ index: Int) {
        guard str(win,"AXTitle") == originalTitle,
              AXUIElementPerformAction(elements[index],kAXPressAction as CFString) == .success
        else { fail("Room action unavailable") }
        Thread.sleep(forTimeInterval:0.4)
        refresh()
    }
    if !rows.contains(where: { $0["AXDescription"] as? String == "Rename chat" }) {
        let controls = rows.indices.filter { i in
            guard rows[i]["AXDescription"] as? String == "Chat actions" else { return false }
            var parent = rows[i]["p"] as? Int ?? -1
            while parent >= 0 {
                if rows[parent]["r"] as? String == "AXButton", rows[parent]["AXTitle"] as? String == originalTitle { return true }
                parent = rows[parent]["p"] as? Int ?? -1
            }
            return false
        }
        guard controls.count == 1 else { fail("Room action ambiguous") }
        press(controls[0])
        let rename = rows.indices.filter { i in
            ["AXMenuItem","AXButton"].contains(rows[i]["r"] as? String ?? "") &&
            ["AXTitle","AXDescription"].contains { (rows[i][$0] as? String)?.lowercased() == "rename" }
        }
        guard rename.count == 1 else { fail("Rename menu unavailable") }
        press(rename[0])
    }
    let fields = elements.filter { str($0,"AXRole") == "AXTextField" && str($0,"AXDescription") == "Chat title" }
    guard fields.count == 1, [originalTitle,newTitle].contains(str(fields[0],"AXValue")) else { fail("Rename field unavailable") }
    if str(fields[0],"AXValue") != newTitle {
        AXUIElementSetAttributeValue(fields[0],"AXValue" as CFString,newTitle as CFString)
        Thread.sleep(forTimeInterval:0.3)
        refresh()
    }
    guard rows.contains(where: { $0["AXDescription"] as? String == "Chat title" && $0["AXValue"] as? String == newTitle })
    else { fail("Title not set") }
    let save = rows.indices.filter { rows[$0]["r"] as? String == "AXButton" && rows[$0]["AXTitle"] as? String == "Save" }
    guard save.count == 1 else { fail("Save unavailable") }
    press(save[0])
    for _ in 0..<20 {
        if str(win,"AXTitle") == newTitle { print("renamed"); exit(0) }
        Thread.sleep(forTimeInterval:0.2)
    }
    fail("Rename not verified")
}
if selectRoom {
    let buttons = rows.indices.filter {
        rows[$0]["r"] as? String == "AXButton" &&
        rows[$0]["AXDescription"] as? String == args[1] &&
        rows[$0]["AXTitle"] as? String == args[1]
    }.map { elements[$0] }
    guard buttons.count == 1,
          AXUIElementPerformAction(buttons[0], kAXPressAction as CFString) == .success
    else { fail("Room choice missing or ambiguous") }
    for _ in 0..<20 {
        if str(win,"AXTitle") == args[1] { print("selected"); exit(0) }
        Thread.sleep(forTimeInterval:0.2)
    }
    fail("Room title did not update")
}
if args[0].hasSuffix("-send") {
    let payload = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    let fieldName = ide ? "Message input" : "Ask ChatGPT"
    let fields = elements.filter { str($0,"AXRole") == "AXTextArea" && str($0,"AXDescription") == fieldName }
    func idle() -> Bool {
        let labels = rows.filter { $0["r"] as? String == "AXButton" }.compactMap { ($0["AXDescription"] as? String)?.lowercased() }
        return !labels.contains(where: { $0.hasPrefix("stop ") || $0 == "stop" }) &&
            (!ide || labels.contains("send message"))
    }
    guard fields.count == 1, idle(), !payload.isEmpty else { fail("Composer unavailable or busy") }
    let field = fields[0]
    let old = str(field,"AXValue").trimmingCharacters(in:.whitespacesAndNewlines)
    guard old.isEmpty || (!ide && old == fieldName) || old == payload else { fail("Composer has another draft") }
    app.activate(options: [])
    AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(field,"AXFocused" as CFString,kCFBooleanTrue)
    Thread.sleep(forTimeInterval:0.25)
    func focused() -> Bool {
        guard app.isActive, str(win,"AXTitle") == originalTitle,
              let focusedWindow = attr(root,"AXFocusedWindow"),
              CFGetTypeID(focusedWindow) == AXUIElementGetTypeID(),
              str(focusedWindow as! AXUIElement,"AXTitle") == originalTitle else { return false }
        if let focusedElement = attr(root,"AXFocusedUIElement"),
           CFGetTypeID(focusedElement) == AXUIElementGetTypeID(),
           str(focusedElement as! AXUIElement,"AXRole") == "AXTextArea",
           str(focusedElement as! AXUIElement,"AXDescription") == fieldName {
            return true
        }
        return (attr(field,"AXFocused") as? Bool) == true
    }
    guard focused() else { fail("Focus not confirmed") }
    if old != payload {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(payload,forType:.string)
        for down in [true,false] {
            let e = CGEvent(keyboardEventSource:nil,virtualKey:9,keyDown:down)
            e?.flags = .maskCommand
            e?.postToPid(app.processIdentifier)
        }
        Thread.sleep(forTimeInterval:0.5)
    }
    guard focused(), str(field,"AXValue").trimmingCharacters(in:.whitespacesAndNewlines) == payload else { fail("Draft not verified") }
    seen.removeAll(); rows.removeAll(); elements.removeAll()
    walk(win,-1)
    let senders = rows.indices.filter { rows[$0]["r"] as? String == "AXButton" && ["send","send message","send prompt"].contains((rows[$0]["AXDescription"] as? String ?? "").lowercased()) }.map { elements[$0] }
    guard idle(), focused(), senders.count == 1, AXUIElementPerformAction(senders[0], kAXPressAction as CFString) == .success else { fail("Send not confirmed") }
    print("submitted")
    exit(0)
}
let data = try JSONSerialization.data(withJSONObject:rows)
print(String(decoding:data,as:UTF8.self))
