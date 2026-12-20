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
        let serverURL = StoredServerURL.read()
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
        var result: [String: Any] = ["debuggable": debuggable, "domains": ServerDomains.configured()]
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
