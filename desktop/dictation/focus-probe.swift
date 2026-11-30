// desktop/dictation/focus-probe.swift
//
// Probe the system-wide focused UI element via AXUIElement and report whether
// it accepts text input. Used by dictation-service to decide between
// clipboard-only (no focused field) and clipboard+paste (focused text field).
//
// Output: a single line of JSON on stdout, e.g.
//   {"isTextInput":true,"role":"AXTextField","subrole":""}
// Exit code is always 0 — failure is conveyed as isTextInput:false so the
// caller never has to disambiguate "no focus" from "probe crashed".
//
// Requires macOS Accessibility permission (shared with uiohook-napi). Without
// it AXUIElementCopyAttributeValue returns kAXErrorAPIDisabled and we report
// isTextInput:false, which preserves clipboard-only behavior.

import ApplicationServices
import Cocoa
import Foundation

struct ProbeResult {
    let isTextInput: Bool
    let role: String
    let subrole: String
    let axError: Int  // AXError raw value from FocusedUIElement read, 0 = success
    let axTrusted: Bool  // AXIsProcessTrusted() — does TCC see *this binary* as accessibility-trusted?
    let frontmostApp: String  // NSWorkspace's idea of frontmost — sanity check vs AX
}

func copyString(_ element: AXUIElement, _ attribute: String) -> String {
    var ref: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &ref)
    guard err == .success else { return "" }
    return (ref as? String) ?? ""
}

func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable: DarwinBoolean = false
    let err = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
    return err == .success && settable.boolValue
}

func probe() -> ProbeResult {
    let trusted = AXIsProcessTrusted()
    let frontmost = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""

    let system = AXUIElementCreateSystemWide()
    var focusedRef: CFTypeRef?
    var err = AXUIElementCopyAttributeValue(
        system, kAXFocusedUIElementAttribute as CFString, &focusedRef
    )
    // Electron apps (Claude desktop) publish no tree until a client asks for it
    // on the app element. Opt-in (`--app`): it keeps that tree built while the app runs (#394).
    if err != .success, CommandLine.arguments.contains("--app"),
       let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        for _ in 0..<5 {
            err = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focusedRef)
            if err == .success { break }
            usleep(100_000)
        }
    }
    guard err == .success, let focusedRef = focusedRef else {
        return ProbeResult(
            isTextInput: false, role: "", subrole: "",
            axError: Int(err.rawValue), axTrusted: trusted, frontmostApp: frontmost
        )
    }

    let element = focusedRef as! AXUIElement
    let role = copyString(element, kAXRoleAttribute as String)
    let subrole = copyString(element, kAXSubroleAttribute as String)

    // Strong, unambiguous text-input roles. Covers native AppKit text fields,
    // multi-line text views, search bars, and combo boxes' text portion.
    let textRoles: Set<String> = [
        "AXTextField",
        "AXTextArea",
        "AXComboBox",
        "AXSearchField"
    ]
    if textRoles.contains(role) {
        return ProbeResult(
            isTextInput: true, role: role, subrole: subrole,
            axError: 0, axTrusted: trusted, frontmostApp: frontmost
        )
    }

    // Fallback for web / Electron renderers: contenteditable elements often
    // surface as generic AXGroup / AXScrollArea but still mark AXValue as
    // settable. Querying settability is the canonical AX way to ask
    // "can I type into this?" without exhaustively enumerating Chromium's
    // role mapping.
    if isSettable(element, kAXValueAttribute as String) {
        return ProbeResult(
            isTextInput: true, role: role, subrole: subrole,
            axError: 0, axTrusted: trusted, frontmostApp: frontmost
        )
    }

    return ProbeResult(
        isTextInput: false, role: role, subrole: subrole,
        axError: 0, axTrusted: trusted, frontmostApp: frontmost
    )
}

func escape(_ value: String) -> String {
    // Minimal JSON string escaping — role/subrole are AX constants like
    // "AXTextField"; backslashes and quotes never occur in practice but we
    // handle them anyway so a malformed third-party app can't break the JSON.
    var out = ""
    out.reserveCapacity(value.count)
    for ch in value {
        switch ch {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if ch.asciiValue.map({ $0 < 0x20 }) ?? false {
                out += String(format: "\\u%04x", Int(ch.asciiValue ?? 0))
            } else {
                out.append(ch)
            }
        }
    }
    return out
}

// Titles of the Claude Code sessions open in Claude desktop's front window (`--titles`, #569):
// each chat tile has a "Session tools" toolbar whose heading is the session title, and the
// web area's title starts with the focused one. Other apps report none.
func openSessionTitles() -> [String] {
    guard let front = NSWorkspace.shared.frontmostApplication,
          front.bundleIdentifier == "com.anthropic.claudefordesktop" else { return [] }
    let app = AXUIElementCreateApplication(front.processIdentifier)
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    func children(_ element: AXUIElement) -> [AXUIElement] {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &ref) == .success else { return [] }
        return (ref as? [AXUIElement]) ?? []
    }
    func text(_ element: AXUIElement) -> String {
        let title = copyString(element, kAXTitleAttribute as String)
        return title.isEmpty ? copyString(element, kAXDescriptionAttribute as String) : title
    }
    // A freshly enabled Electron tree fills in over a few hundred ms.
    for _ in 0..<5 {
        var windowRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &windowRef) == .success,
              let windowRef = windowRef else { usleep(100_000); continue }
        var titles: [String] = []
        var budget = 8_000
        func walk(_ element: AXUIElement, inToolbar: Bool) {
            budget -= 1
            guard budget > 0 else { return }
            let role = copyString(element, kAXRoleAttribute as String)
            if role == "AXWebArea" {
                let title = text(element)
                if !title.isEmpty { titles.append(title) }
            }
            if role == "AXHeading" && inToolbar {
                let title = text(element)
                if !title.isEmpty { titles.append(title) }
            }
            for child in children(element) { walk(child, inToolbar: inToolbar || role == "AXToolbar") }
        }
        walk(windowRef as! AXUIElement, inToolbar: false)
        if !titles.isEmpty { return titles }
        usleep(100_000)
    }
    return []
}

let result = probe()
let titlesField = CommandLine.arguments.contains("--titles")
    ? "\"titles\":[" + openSessionTitles().map { "\"\(escape($0))\"" }.joined(separator: ",") + "],"
    : ""
let json = "{\(titlesField)\"isTextInput\":\(result.isTextInput ? "true" : "false")," +
    "\"role\":\"\(escape(result.role))\"," +
    "\"subrole\":\"\(escape(result.subrole))\"," +
    "\"axError\":\(result.axError)," +
    "\"axTrusted\":\(result.axTrusted ? "true" : "false")," +
    "\"frontmostApp\":\"\(escape(result.frontmostApp))\"," +
    // localizedName is translated ("Термінал"); the bundle path is not (#394).
    "\"frontmostPath\":\"\(escape(NSWorkspace.shared.frontmostApplication?.bundleURL?.path ?? ""))\"}"
print(json)
exit(0)
