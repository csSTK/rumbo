package app.rumbo.trips;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

/**
 * What the app shell stores for the web layer: the Rumbo server URL and the native push switch and token. Pure Java
 * (no android.*) so a JVM unit test covers it; the Android side wraps one SharedPreferences file in {@link Values}.
 *
 * The file and the keys are the ones Capacitor Preferences used before it was removed, so installs keep their
 * server, switch and token. Only these fixed keys are ever touched; the web layer never names a key or a file.
 */
final class ShellStore {

    /** Interface to one key-value file. */
    interface Values {
        String get(String key);

        void put(String key, String value);

        void remove(String key);
    }

    static final String PREFS_GROUP = "CapacitorStorage";
    static final String SERVER_KEY = "rumbo.serverUrl";
    static final String PUSH_ENABLED_KEY = "rumbo.push.enabled";
    static final String PUSH_TOKEN_KEY = "rumbo.push.token";
    /** Longest device token accepted (FCM tokens are about 160 characters). */
    static final int MAX_TOKEN_LENGTH = 4096;

    private static final String BUNDLED_ORIGIN = "https://localhost";

    private final Values values;

    ShellStore(Values values) {
        this.values = values;
    }

    /**
     * True when {@code url} (the calling WebView's current URL) is the bundled app: https://localhost without a port.
     * The server origin and every other localhost form (another port, http) are not.
     */
    static boolean isBundledOrigin(String url) {
        if (url == null) return false;
        URI uri;
        try {
            uri = new URI(url.trim());
        } catch (URISyntaxException e) {
            return false;
        }
        return "https".equalsIgnoreCase(uri.getScheme())
            && uri.getRawUserInfo() == null
            && uri.getPort() == -1
            && uri.getHost() != null
            && uri.getHost().toLowerCase(Locale.ROOT).equals("localhost");
    }

    /** The stored server origin, or null when none is stored or the value is not acceptable. */
    String server(boolean debuggable) {
        return ServerOrigin.normalize(values.get(SERVER_KEY), debuggable);
    }

    /**
     * Stores the server, only when called from the bundled app and only an acceptable value that is not the bundled
     * origin itself. Returns false (and stores nothing) otherwise.
     */
    boolean setServer(String callerUrl, String value, boolean debuggable) {
        if (!isBundledOrigin(callerUrl)) return false;
        String origin = ServerOrigin.normalize(value, debuggable);
        if (origin == null || origin.equals(BUNDLED_ORIGIN)) return false;
        values.put(SERVER_KEY, origin);
        return true;
    }

    /** Forgets the server. Allowed from any origin: it only returns to the first-run screen. */
    void clearServer() {
        values.remove(SERVER_KEY);
    }

    boolean pushEnabled() {
        return "1".equals(values.get(PUSH_ENABLED_KEY));
    }

    String pushToken() {
        return values.get(PUSH_TOKEN_KEY);
    }

    /** Stores the device token and turns the switch on. */
    boolean setPush(String token) {
        if (token == null || token.isEmpty() || token.length() > MAX_TOKEN_LENGTH) return false;
        values.put(PUSH_TOKEN_KEY, token);
        values.put(PUSH_ENABLED_KEY, "1");
        return true;
    }

    void clearPush() {
        values.remove(PUSH_ENABLED_KEY);
        values.remove(PUSH_TOKEN_KEY);
    }
}
