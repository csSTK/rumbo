import SwiftUI
import Capacitor
import WebKit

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

/// What the shell stores for the web layer: the server URL and the native push switch and token, in UserDefaults under
/// the keys Capacitor Preferences used before it was removed ("<group>.<key>", group "CapacitorStorage"), so existing
/// installs keep their values. Only these fixed keys are ever touched; the web layer never names a key. Mirrors
/// ShellStore.java and its JVM test (no XCTest target exists yet).
enum ShellStore {
    static let serverKey = "CapacitorStorage.rumbo.serverUrl"
    static let pushEnabledKey = "CapacitorStorage.rumbo.push.enabled"
    static let pushTokenKey = "CapacitorStorage.rumbo.push.token"
    static let maxTokenLength = 4096

    static var debuggable: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    /// The stored server origin, or nil when none is stored or it is not acceptable.
    static func server() -> String? {
        ServerOrigin.normalize(UserDefaults.standard.string(forKey: serverKey), debuggable: debuggable,
                               allowedDomains: ServerDomains.configured())
    }

    /// scheme://host[:port] of `url`, for comparing the calling page with the bundled app origin.
    static func originKey(_ url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        return scheme + "://" + host + (url.port.map { ":\($0)" } ?? "")
    }

    /// True when `caller` (the calling WebView's current URL) is the bundled app origin `bundled` (Capacitor's
    /// localURL: capacitor://localhost, or the configured ios scheme). A page served by a server is not.
    static func isBundledOrigin(caller: URL?, bundled: URL?) -> Bool {
        guard let callerKey = originKey(caller), let bundledKey = originKey(bundled) else { return false }
        return callerKey == bundledKey
    }

    /// Stores the server only for the bundled app and only an acceptable value that is not the bundled origin itself.
    static func setServer(caller: URL?, bundled: URL?, value: String?) -> Bool {
        guard isBundledOrigin(caller: caller, bundled: bundled),
              let origin = ServerOrigin.normalize(value, debuggable: debuggable, allowedDomains: ServerDomains.configured()),
              originKey(URL(string: origin)) != originKey(bundled) else { return false }
        UserDefaults.standard.set(origin, forKey: serverKey)
        return true
    }

    /// Allowed from any origin: it only returns to the first-run screen.
    static func clearServer() {
        UserDefaults.standard.removeObject(forKey: serverKey)
    }

    static func pushEnabled() -> Bool { UserDefaults.standard.string(forKey: pushEnabledKey) == "1" }
    static func pushToken() -> String? { UserDefaults.standard.string(forKey: pushTokenKey) }

    static func setPush(token: String?) -> Bool {
        guard let token, !token.isEmpty, token.count <= maxTokenLength else { return false }
        UserDefaults.standard.set(token, forKey: pushTokenKey)
        UserDefaults.standard.set("1", forKey: pushEnabledKey)
        return true
    }

    static func clearPush() {
        UserDefaults.standard.removeObject(forKey: pushEnabledKey)
        UserDefaults.standard.removeObject(forKey: pushTokenKey)
    }
}

/// Decides when a failed cold start of the stored Rumbo server falls back to the bundled app, and holds the one-shot
/// flag of that fallback launch. Mirrors LoadFallback.java and its JVM test; no XCTest target exists yet, so the
/// cases are covered by the README manual check. WebKit reports only main-frame failures through didFail and
/// didFailProvisionalNavigation (never subframes, subresources or HTTP statuses), so `mainFrame` is always true here.
/// Cases: a network error on the stored origin falls back; another origin (other host, scheme or port), a
/// non-network error (cancelled -999, bad URL) and a launch without a stored server (the bundled and the fallback
/// launch) do not; the flag is taken once, so the next launch (Retry or an app restart) loads the server again.
enum LoadFallback {
    /// NSURLError codes that mean "the server could not be reached": no internet, DNS, connect, connection lost,
    /// timeout, data not allowed, and TLS failures (secure connection failed, bad date, untrusted, unknown root,
    /// not yet valid).
    static let networkErrorCodes: Set<Int> = [
        NSURLErrorTimedOut, NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost,
        NSURLErrorDNSLookupFailed, NSURLErrorNotConnectedToInternet, NSURLErrorDataNotAllowed,
        NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateUntrusted,
        NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid
    ]

    /// The host of the stored server while the current launch is the fallback launch; read by RumboShell.info().
    static var unreachableHost: String?
    private static var pendingHost: String?

    static func isNetworkError(domain: String, code: Int) -> Bool {
        domain == NSURLErrorDomain && networkErrorCodes.contains(code)
    }

    /// scheme://host[:port] of an http(s) URL, lowercase, default port dropped.
    static func origin(of url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        var port = url.port
        if port == (scheme == "https" ? 443 : 80) { port = nil }
        return scheme + "://" + host + (port.map { ":\($0)" } ?? "")
    }

    /// `storedOrigin` is nil on a launch that did not start from the stored server: then nothing falls back.
    static func shouldFallback(mainFrame: Bool, failingURL: URL?, storedOrigin: String?, errorDomain: String, errorCode: Int) -> Bool {
        guard mainFrame, let storedOrigin, isNetworkError(domain: errorDomain, code: errorCode) else { return false }
        return origin(of: failingURL) == storedOrigin
    }

    /// Cold start only (mirrors LoadFallback.ColdStart): armed until the stored server's main frame has loaded once
    /// without an error, so a later failing reload or navigation never leaves the app.
    final class ColdStart {
        private let storedOrigin: String
        private(set) var armed = true
        private var mainFrameFailed = false

        /// `storedOrigin` must be in `origin(of:)` form (default port dropped).
        init(storedOrigin: String) { self.storedOrigin = storedOrigin }

        func onError(mainFrame: Bool, failingURL: URL?, errorDomain: String, errorCode: Int) -> Bool {
            guard armed else { return false }
            let fallback = LoadFallback.shouldFallback(mainFrame: mainFrame, failingURL: failingURL, storedOrigin: storedOrigin,
                                                       errorDomain: errorDomain, errorCode: errorCode)
            if fallback { mainFrameFailed = true }
            return fallback
        }

        func onFinish(url: URL?) {
            if armed, !mainFrameFailed, LoadFallback.origin(of: url) == storedOrigin { armed = false }
        }
    }

    /// Arms the one-shot flag for the next launch; false when already armed (a repeated failure callback).
    static func request(host: String) -> Bool {
        guard pendingHost == nil else { return false }
        pendingHost = host
        return true
    }

    /// The stored host when the launch being built is the fallback launch, else nil; clears the flag.
    static func take() -> String? {
        defer { pendingHost = nil }
        return pendingHost
    }
}

/// Forwards every navigation callback to Capacitor's own delegate and, on a cold-start main-frame network failure of the
/// stored server, relaunches once on the bundled app (see LoadFallback). WKWebView holds its delegate weakly, so the view
/// controller keeps this object alive.
final class FallbackNavigationDelegate: NSObject, WKNavigationDelegate {
    private let inner: WKNavigationDelegate
    private let storedOrigin: String
    private let coldStart: LoadFallback.ColdStart

    init(inner: WKNavigationDelegate, storedOrigin: String) {
        self.inner = inner
        self.storedOrigin = storedOrigin
        self.coldStart = LoadFallback.ColdStart(storedOrigin: storedOrigin)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        inner.webView?(webView, didFinish: navigation)
        coldStart.onFinish(url: webView.url)
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || inner.responds(to: aSelector)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        inner.responds(to: aSelector) ? inner : super.forwardingTarget(for: aSelector)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        inner.webView?(webView, didFailProvisionalNavigation: navigation, withError: error)
        relaunchIfUnreachable(webView, error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        inner.webView?(webView, didFail: navigation, withError: error)
        relaunchIfUnreachable(webView, error)
    }

    private func relaunchIfUnreachable(_ webView: WKWebView, _ error: Error) {
        let nsError = error as NSError
        let failing = (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL) ?? webView.url
        guard coldStart.onError(mainFrame: true, failingURL: failing, errorDomain: nsError.domain, errorCode: nsError.code),
              let host = URL(string: storedOrigin)?.host,
              LoadFallback.request(host: host) else { return }
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: ShellState.restartNotification, object: nil)
        }
    }
}

/// Starts the WebView on the stored Rumbo server; without one the bundled app starts locally. When the previous
/// launch on the stored server failed to load, this launch stays on the bundled app once and RumboShell.info()
/// reports it as unreachable.
class RumboViewController: CAPBridgeViewController {
    private var storedOrigin: String?
    private var fallbackDelegate: FallbackNavigationDelegate?

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        let fallbackHost = LoadFallback.take()
        let serverURL = ShellStore.server()
        // Set on every launch, so only the fallback launch reports unreachable and the next one is normal again.
        LoadFallback.unreachableHost = serverURL != nil ? fallbackHost : nil
        if let serverURL, fallbackHost == nil {
            descriptor.serverURL = serverURL
            // ServerOrigin keeps an explicit :443; the comparison form drops default ports.
            storedOrigin = LoadFallback.origin(of: URL(string: serverURL))
        }
        return descriptor
    }

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(RumboShellPlugin())
        if let storedOrigin, let webView, let inner = webView.navigationDelegate {
            let delegate = FallbackNavigationDelegate(inner: inner, storedOrigin: storedOrigin)
            fallbackDelegate = delegate
            webView.navigationDelegate = delegate
        }
    }
}

/// Native calls of the app shell. The bridge is exposed to whatever origin the WebView shows, so every method has one
/// fixed purpose: none takes a free key or store name, and setServer answers only the bundled app.

@objc(RumboShellPlugin)
public class RumboShellPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RumboShellPlugin"
    public let jsName = "RumboShell"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "restart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "info", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "server", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pushState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSharedFiles", returnType: CAPPluginReturnPromise)
    ]

    private func postRestart() {
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: ShellState.restartNotification, object: nil)
        }
    }

    /// The stored server (origin) or null, as the native start code reads it.
    @objc func server(_ call: CAPPluginCall) {
        call.resolve(["value": ShellStore.server() ?? NSNull()])
    }

    /// Stores the server and restarts on it. Rejects unless the calling WebView currently shows the bundled app.
    @objc func setServer(_ call: CAPPluginCall) {
        let url = call.getString("url")
        DispatchQueue.main.async { [weak self] in
            guard let self, ShellStore.setServer(caller: self.bridge?.webView?.url, bundled: self.bridge?.config.localURL, value: url) else {
                call.reject("Only the bundled app can set the server")
                return
            }
            call.resolve()
            self.postRestart()
        }
    }

    /// Forgets the server and restarts on the bundled app. Allowed from any origin: it cannot point anywhere.
    @objc func clearServer(_ call: CAPPluginCall) {
        ShellStore.clearServer()
        call.resolve()
        postRestart()
    }

    /// The device's push switch and the token last sent to the server.
    @objc func pushState(_ call: CAPPluginCall) {
        call.resolve(["enabled": ShellStore.pushEnabled(), "token": ShellStore.pushToken() ?? NSNull()])
    }

    /// Stores the device token and turns the push switch on.
    @objc func setPush(_ call: CAPPluginCall) {
        guard ShellStore.setPush(token: call.getString("token")) else {
            call.reject("Invalid token")
            return
        }
        call.resolve()
    }

    /// Removes the push switch and the token.
    @objc func clearPush(_ call: CAPPluginCall) {
        ShellStore.clearPush()
        call.resolve()
    }

    /// Shared copies older than this are deleted when the shell loads and on every share.
    static let sharedMaxAge: TimeInterval = 60 * 60

    /// Deletes the shared copies (all of them, or only the ones older than an hour).
    static func deleteSharedFiles(onlyOld: Bool) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("shared", isDirectory: true)
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for file in files {
            let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if !onlyOld || Date().timeIntervalSince(modified) > sharedMaxAge { try? FileManager.default.removeItem(at: file) }
        }
    }

    /// App start: decrypted tickets and documents must not stay in the temporary folder for long.
    override public func load() {
        RumboShellPlugin.deleteSharedFiles(onlyOld: true)
    }

    /// Deletes every file handed over for sharing (for sign-out). Takes no argument.
    @objc func clearSharedFiles(_ call: CAPPluginCall) {
        RumboShellPlugin.deleteSharedFiles(onlyOld: false)
        call.resolve()
    }

    /// A plain file name: no path, no control characters, at most 100 characters; never empty.
    static func safeFileName(_ name: String?) -> String {
        let bad = CharacterSet(charactersIn: "\\/:*?\"<>|").union(.controlCharacters)
        var base = (name ?? "").components(separatedBy: bad).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        if base.hasPrefix(".") { base = "_" + base.dropFirst() }
        if base.count > 100 { base = String(base.suffix(100)) }
        return base.isEmpty ? "file" : base
    }

    /// Opens the system share/open sheet for one file the app hands over. The bytes go to a private temporary folder
    /// (emptied first) and only that copy is shared. It reads, lists and browses no other file.
    @objc func shareFile(_ call: CAPPluginCall) {
        let maxBytes = 25 * 1024 * 1024
        guard let encoded = call.getString("data"), !encoded.isEmpty, encoded.count <= maxBytes * 4 / 3 + 8,
              let bytes = Data(base64Encoded: encoded) else {
            call.reject("Invalid file")
            return
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("shared", isDirectory: true)
        do {
            RumboShellPlugin.deleteSharedFiles(onlyOld: false)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appendingPathComponent(RumboShellPlugin.safeFileName(call.getString("filename")))
            try bytes.write(to: url, options: .atomic)
            DispatchQueue.main.async { [weak self] in
                guard let self, let host = self.bridge?.viewController else {
                    call.reject("Could not share the file")
                    return
                }
                let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                // iPad shows the sheet as a popover, which needs an anchor.
                sheet.popoverPresentationController?.sourceView = host.view
                sheet.popoverPresentationController?.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.maxY - 1, width: 1, height: 1)
                sheet.popoverPresentationController?.permittedArrowDirections = []
                sheet.completionWithItemsHandler = { _, _, _, _ in call.resolve() }
                host.present(sheet, animated: true)
            }
        } catch {
            call.reject("Could not share the file")
        }
    }

    /// Reloads the WebView on the stored start URL.
    @objc func restart(_ call: CAPPluginCall) {
        postRestart()
        call.resolve()
    }

    /// Build facts for the first-run screen: debug build, and the server domains this build may connect to
    /// (Info.plist RumboServerDomains, filled from the RUMBO_IOS_SERVER_DOMAINS build setting, comma separated).
    @objc func info(_ call: CAPPluginCall) {
        var result: [String: Any] = ["debuggable": ShellStore.debuggable, "domains": ServerDomains.configured()]
        // True only for the fallback launch after the stored server failed to load; the next launch tries it again.
        if let host = LoadFallback.unreachableHost {
            result["unreachable"] = true
            result["host"] = host
        } else {
            result["unreachable"] = false
        }
        call.resolve(result)
    }
}

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        RumboViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}
