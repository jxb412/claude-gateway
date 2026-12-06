import AppKit
import Darwin
import Foundation
import Security

let identity: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "io.github.jxb412.claude-gateway",
    kSecAttrAccount as String: "anthropic-api-key"
]

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func check(_ status: OSStatus) {
    if status == errSecItemNotFound || status == errSecUserCanceled { exit(3) }
    if status != errSecSuccess { fail("无法访问当前用户的钥匙串（\(status)）。") }
}

func readCredential() -> Data {
    var query = identity
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    check(SecItemCopyMatching(query as CFDictionary, &result))
    guard let data = result as? Data, !data.isEmpty else { exit(3) }
    return data
}

func promptForCredential() -> Data {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = "配置 Anthropic API 密钥"
    alert.informativeText = "请输入你自己的 Anthropic API 密钥。它将保存在当前 Mac 用户的钥匙串中。"
    let input = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
    alert.accessoryView = input
    alert.addButton(withTitle: "保存")
    alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
    alert.window.initialFirstResponder = input
    guard alert.runModal() == .alertFirstButtonReturn else { exit(3) }
    let value = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else { exit(3) }
    guard value.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }) else {
        fail("密钥包含无效字符。")
    }
    let data = Data(value.utf8)
    let fields = [kSecValueData as String: data] as CFDictionary
    var status = SecItemUpdate(identity as CFDictionary, fields)
    if status == errSecItemNotFound {
        var item = identity
        item[kSecValueData as String] = data
        status = SecItemAdd(item as CFDictionary, nil)
    }
    check(status)
    return data
}

let data: Data
if isatty(STDOUT_FILENO) != 0 { fail("请通过 Claude Gateway 配置钥匙串凭据。") }
switch Array(CommandLine.arguments.dropFirst()) {
case ["read"]: data = readCredential()
case ["prompt"]: data = promptForCredential()
default: fail("Usage: gateway-credential read|prompt")
}
FileHandle.standardOutput.write(data)
