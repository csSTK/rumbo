package app.rumbo.trips;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

/**
 * Decides when a failed cold start of the stored Rumbo server falls back to the bundled app, and holds the one-shot
 * flag of that fallback launch. Pure Java (no android.*) so a JVM unit test covers it; mirrors LoadFallback in
 * CapacitorView.swift.
 *
 * The rule: only a main-frame load failure of a URL on the stored server origin, with a network-type error (DNS,
 * connect, I/O, timeout, TLS handshake), counts. Subframes, other origins and HTTP statuses never do, and a page the
 * service worker served raises no error at all. The flag survives the activity recreation (static) but not the
 * process, and {@link #take()} clears it, so the next launch (Retry or an app restart) loads the server again.
 */
final class LoadFallback {

    // android.webkit.WebViewClient ERROR_* constants, copied so this class stays free of android.*.
    static final int ERROR_HOST_LOOKUP = -2;
    static final int ERROR_CONNECT = -6;
    static final int ERROR_IO = -7;
    static final int ERROR_TIMEOUT = -8;
    static final int ERROR_FAILED_SSL_HANDSHAKE = -11;

    private static String pendingHost;

    private LoadFallback() {}

    /** True for the network-type error codes; false for everything else (bad URL, unknown, unsafe resource, ...). */
    static boolean isNetworkError(int errorCode) {
        return errorCode == ERROR_HOST_LOOKUP
            || errorCode == ERROR_CONNECT
            || errorCode == ERROR_IO
            || errorCode == ERROR_TIMEOUT
            || errorCode == ERROR_FAILED_SSL_HANDSHAKE;
    }

    /** The scheme://host[:port] of a URL (lowercase, default port dropped), or null when it is not http(s). */
    static String originOf(String url) {
        if (url == null) return null;
        try {
            URI uri = new URI(url.trim());
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("https") && !scheme.equals("http")) return null;
            String host = uri.getHost();
            if (host == null || host.isEmpty()) return null;
            int port = uri.getPort();
            if (port == (scheme.equals("https") ? 443 : 80)) port = -1;
            return scheme + "://" + host.toLowerCase(Locale.ROOT) + (port > 0 ? ":" + port : "");
        } catch (URISyntaxException e) {
            return null;
        }
    }

    /** The host of an origin built by ServerOrigin, or null. */
    static String hostOf(String origin) {
        if (origin == null) return null;
        try {
            String host = new URI(origin).getHost();
            return host == null ? null : host.toLowerCase(Locale.ROOT);
        } catch (URISyntaxException e) {
            return null;
        }
    }

    /**
     * Whether a failed load should relaunch on the bundled origin. {@code storedOrigin} is null on a launch that
     * did not start from the stored server (none stored, or the fallback launch itself): then nothing falls back.
     */
    static boolean shouldFallback(boolean mainFrame, String failingUrl, String storedOrigin, int errorCode) {
        if (!mainFrame || storedOrigin == null || !isNetworkError(errorCode)) return false;
        return storedOrigin.equals(originOf(failingUrl));
    }

    /**
     * The fallback is for the cold start only: it is armed until the stored server's main frame has loaded once
     * without an error, so a later reload or navigation that fails offline mid-session never leaves the app.
     * One instance per launch on the stored server. Not thread-safe: use it on the UI thread.
     */
    static final class ColdStart {
        private final String storedOrigin;
        private boolean armed = true;
        private boolean mainFrameFailed;

        /** {@code storedOrigin} must be in originOf form (default port dropped). */
        ColdStart(String storedOrigin) {
            this.storedOrigin = storedOrigin;
        }

        boolean armed() {
            return armed;
        }

        /** A load error: true when it should relaunch on the bundled app. */
        boolean onError(boolean mainFrame, String failingUrl, int errorCode) {
            if (!armed) return false;
            boolean fallback = shouldFallback(mainFrame, failingUrl, storedOrigin, errorCode);
            // Only a network failure of the stored origin keeps the cold start armed; a cancelled or superseded
            // navigation (ERROR_UNKNOWN) must not, or a later clean load could never disarm it.
            if (fallback) mainFrameFailed = true;
            return fallback;
        }

        /** A finished main-frame page: the first clean load of the stored origin ends the cold start. */
        void onPageFinished(String url) {
            if (armed && !mainFrameFailed && storedOrigin != null && storedOrigin.equals(originOf(url))) armed = false;
        }
    }

    /** Arms the one-shot flag for the next launch. False when it was already armed (a repeated error callback). */
    static synchronized boolean request(String host) {
        if (host == null || pendingHost != null) return false;
        pendingHost = host;
        return true;
    }

    /** The host of the stored server when this launch is the fallback launch, else null; clears the flag. */
    static synchronized String take() {
        String host = pendingHost;
        pendingHost = null;
        return host;
    }
}
