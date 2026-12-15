package app.rumbo.trips;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

/**
 * Validates a stored Rumbo server address and rebuilds its origin. Pure Java (no android.*) so a JVM unit test covers it.
 * The WebView only ever gets the rebuilt origin (scheme, host, port), never the stored string, so a value the page wrote
 * to Preferences cannot make the platform parsers disagree about the host.
 */
final class ServerOrigin {

    private ServerOrigin() {}

    /** The origin to load, or null when the value is not acceptable. */
    static String normalize(String value, boolean debuggable) {
        if (value == null) return null;
        String trimmed = value.trim();
        if (trimmed.isEmpty() || trimmed.indexOf('\\') >= 0) return null;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c <= 0x20 || c >= 0x7f) return null;
        }
        URI uri;
        try {
            uri = new URI(trimmed);
        } catch (URISyntaxException e) {
            return null;
        }
        if (uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null) return null;
        String path = uri.getRawPath();
        if (path != null && !path.isEmpty() && !path.equals("/")) return null;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return null;
        host = host.toLowerCase(Locale.ROOT);
        // Letters, digits, dots and hyphens only: no percent escapes, no IPv6 literals (rejected on iOS too).
        if (!host.matches("[a-z0-9.-]+")) return null;
        // A registry-based authority leaves getHost() null, so a non-null host means a plain host[:port] authority.
        int port = uri.getPort();
        if (port == 0 || port > 65535) return null;
        boolean ok = scheme.equals("https")
            || (debuggable && scheme.equals("http") && (host.equals("localhost") || host.equals("10.0.2.2")));
        if (!ok) return null;
        return scheme + "://" + host + (port > 0 ? ":" + port : "");
    }
}
