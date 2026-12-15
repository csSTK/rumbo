import SwiftUI
import Capacitor

/// Bumped by the RumboShell plugin so SwiftUI builds a fresh CAPBridgeViewController, which reads the stored server URL again.
final class ShellState: ObservableObject {
    static let restartNotification = Notification.Name("app.rumbo.trips.restartShell")
    @Published var generation = 0
}

/// Validates a stored Rumbo server address and rebuilds its origin (scheme, host, port). The WebView only ever gets
/// the rebuilt origin, never the stored string. Mirrors ServerOrigin.java; no XCTest target exists yet.
enum ServerOrigin {
    /// https always; http only when `debuggable` and only for the host localhost. Rejects userinfo, backslashes,
    /// control characters, a path other than empty or "/", a query, a fragment and an empty host.
    /// Mirrors the cases of ServerOriginTest.java (no XCTest runs here): javascript:, file:, ftp:, a bare host,
    /// "//host", http://evil in release and debug, https://good.com@evil.com (and with a password), backslashes
    /// (https://good.com\@evil.com, https:\\evil.com), https://, https:///path, https://:443, any path, query
    /// or fragment (https://x/y, https://x?a=1, https://x#t), control characters and spaces, ports 0 and 99999,
    /// percent escapes in the host (https://a%2Fb.com), IPv6 literals (https://[::1]), host characters outside
    /// [a-z0-9.-], a host outside `allowedDomains` (exact host or "*.host" for subdomains; an empty list allows no
    /// host, so a value written behind the setup screen's back cannot bypass RUMBO_IOS_SERVER_DOMAINS), and http on 127.0.0.1, localhost.evil.com or 10.0.2.2 (iOS: only localhost in debug).
    static func normalize(_ value: String?, debuggable: Bool, allowedDomains: [String]) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        if trimmed.unicodeScalars.contains(where: { $0 == "\\" || $0.value <= 0x20 || $0.value >= 0x7f }) { return nil }
        guard let parts = URLComponents(string: trimmed),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/",
              let scheme = parts.scheme?.lowercased(),
              let host = parts.percentEncodedHost?.lowercased(), !host.isEmpty,
              host.range(of: "^[a-z0-9.-]+$", options: .regularExpression) != nil
        else { return nil }
        if let port = parts.port, !(1...65535).contains(port) { return nil }
        guard hostAllowed(host, allowedDomains) else { return nil }
        let allowed = scheme == "https" || (debuggable && scheme == "http" && host == "localhost")
        guard allowed else { return nil }
        return scheme + "://" + host + (parts.port.map { ":\($0)" } ?? "")
    }
}

extension ServerOrigin {
    /// Same matching rules as validateServer.ts: exact host, or "*.host" for any subdomain of host.
    static func hostAllowed(_ host: String, _ allowed: [String]) -> Bool {
        allowed.contains { entry in
            entry.hasPrefix("*.") ? host.hasSuffix(String(entry.dropFirst())) : host == entry
        }
    }
}

/// The build-time server domains (Info.plist RumboServerDomains, from the RUMBO_IOS_SERVER_DOMAINS build setting,
/// comma separated). Empty when unset: the app then accepts no server.
enum ServerDomains {
    static func configured() -> [String] {
        let raw = Bundle.main.object(forInfoDictionaryKey: "RumboServerDomains") as? String ?? ""
        return raw.split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty && !$0.hasPrefix("$(") }
    }
}

/// Capacitor Preferences keeps iOS values in UserDefaults under "<group>.<key>" (group "CapacitorStorage").
enum StoredServerURL {
    static let defaultsKey = "CapacitorStorage.rumbo.serverUrl"

    static func read() -> String? {
        #if DEBUG
        let debuggable = true
        #else
        let debuggable = false
        #endif
        return ServerOrigin.normalize(UserDefaults.standard.string(forKey: defaultsKey), debuggable: debuggable,
                                    allowedDomains: ServerDomains.configured())
    }
}

/// Starts the WebView on the stored Rumbo server; without one the bundled app starts locally.
class RumboViewController: CAPBridgeViewController {
    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        if let serverURL = StoredServerURL.read() {
            descriptor.serverURL = serverURL
        }
        return descriptor
    }

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(RumboShellPlugin())
    }
}

/// Native call used by the web layer after it changed the stored server URL: reloads the WebView on the new start URL.
@objc(RumboShellPlugin)
public class RumboShellPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RumboShellPlugin"
    public let jsName = "RumboShell"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "restart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "info", returnType: CAPPluginReturnPromise)
    ]

    @objc func restart(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: ShellState.restartNotification, object: nil)
        }
        call.resolve()
    }

    /// Build facts for the first-run screen: debug build, and the server domains this build may connect to
    /// (Info.plist RumboServerDomains, filled from the RUMBO_IOS_SERVER_DOMAINS build setting, comma separated).
    @objc func info(_ call: CAPPluginCall) {
        #if DEBUG
        let debuggable = true
        #else
        let debuggable = false
        #endif
        call.resolve(["debuggable": debuggable, "domains": ServerDomains.configured()])
    }
}

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        RumboViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}
