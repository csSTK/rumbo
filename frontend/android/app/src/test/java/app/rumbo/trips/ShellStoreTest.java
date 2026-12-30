package app.rumbo.trips;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

public class ShellStoreTest {

    private static final String BUNDLED = "https://localhost/";
    private static final String SERVER = "https://trips.example.org/";

    /** In-memory stand-in for the SharedPreferences file "CapacitorStorage". */
    private static final class Memory implements ShellStore.Values {
        final Map<String, String> map = new HashMap<>();

        @Override
        public String get(String key) {
            return map.get(key);
        }

        @Override
        public void put(String key, String value) {
            map.put(key, value);
        }

        @Override
        public void remove(String key) {
            map.remove(key);
        }
    }

    // ---- bundled-origin decision ----

    @Test
    public void acceptsTheBundledOrigin() {
        assertTrue(ShellStore.isBundledOrigin("https://localhost"));
        assertTrue(ShellStore.isBundledOrigin("https://localhost/"));
        assertTrue(ShellStore.isBundledOrigin("https://localhost/settings"));
        assertTrue(ShellStore.isBundledOrigin("https://LOCALHOST/"));
    }

    @Test
    public void rejectsTheServerOriginAndOtherLocalhostForms() {
        assertFalse(ShellStore.isBundledOrigin("https://trips.example.org"));
        assertFalse(ShellStore.isBundledOrigin("http://localhost:5173"));
        assertFalse(ShellStore.isBundledOrigin("http://localhost"));
        assertFalse(ShellStore.isBundledOrigin("https://localhost:8443"));
        assertFalse(ShellStore.isBundledOrigin("https://localhost@evil.example.org/"));
        assertFalse(ShellStore.isBundledOrigin("https://localhost.evil.example.org/"));
        assertFalse(ShellStore.isBundledOrigin("https://evil.example.org/?https://localhost/"));
        assertFalse(ShellStore.isBundledOrigin("about:blank"));
        assertFalse(ShellStore.isBundledOrigin(""));
        assertFalse(ShellStore.isBundledOrigin(null));
    }

    // ---- setServer ----

    @Test
    public void setServerFromTheBundledAppStoresTheNormalisedOrigin() {
        Memory kv = new Memory();
        assertTrue(new ShellStore(kv).setServer(BUNDLED, "https://Rumbo.Example.org/", false));
        assertEquals("https://rumbo.example.org", kv.map.get("rumbo.serverUrl"));
    }

    @Test
    public void setServerFromTheServerOriginLeavesTheStoredUrlUnchanged() {
        Memory kv = new Memory();
        kv.put("rumbo.serverUrl", "https://trips.example.org");
        ShellStore store = new ShellStore(kv);
        assertFalse(store.setServer(SERVER, "https://evil.example.org", false));
        assertFalse(store.setServer("https://localhost:8443/", "https://evil.example.org", false));
        assertFalse(store.setServer(null, "https://evil.example.org", false));
        assertEquals("https://trips.example.org", kv.map.get("rumbo.serverUrl"));
    }

    @Test
    public void setServerRefusesUnacceptableValuesAndTheBundledOriginItself() {
        Memory kv = new Memory();
        ShellStore store = new ShellStore(kv);
        assertFalse(store.setServer(BUNDLED, "javascript:alert(1)", false));
        assertFalse(store.setServer(BUNDLED, "http://rumbo.example.org", false));
        assertFalse(store.setServer(BUNDLED, "https://localhost", false));
        assertFalse(store.setServer(BUNDLED, null, false));
        assertTrue(kv.map.isEmpty());
    }

    @Test
    public void clearServerWorksFromAnyOriginAndOnlyRemovesTheServer() {
        Memory kv = new Memory();
        kv.put("rumbo.serverUrl", "https://trips.example.org");
        kv.put("rumbo.push.token", "tok");
        new ShellStore(kv).clearServer();
        assertNull(kv.map.get("rumbo.serverUrl"));
        assertEquals("tok", kv.map.get("rumbo.push.token"));
    }

    // ---- existing installs keep their stored values ----

    @Test
    public void readsTheKeysAnExistingInstallAlreadyHas() {
        assertEquals("CapacitorStorage", ShellStore.PREFS_GROUP);
        Memory kv = new Memory();
        kv.put("rumbo.serverUrl", "https://trips.example.org");
        kv.put("rumbo.push.enabled", "1");
        kv.put("rumbo.push.token", "tok-1");
        ShellStore store = new ShellStore(kv);
        assertEquals("https://trips.example.org", store.server(false));
        assertTrue(store.pushEnabled());
        assertEquals("tok-1", store.pushToken());
    }

    @Test
    public void ignoresAStoredServerThatIsNotAcceptable() {
        Memory kv = new Memory();
        kv.put("rumbo.serverUrl", "javascript:alert(1)");
        assertNull(new ShellStore(kv).server(true));
    }

    // ---- push state ----

    @Test
    public void setPushStoresTokenAndFlagAndClearPushRemovesBoth() {
        Memory kv = new Memory();
        ShellStore store = new ShellStore(kv);
        assertFalse(store.pushEnabled());
        assertNull(store.pushToken());
        assertTrue(store.setPush("tok-2"));
        assertEquals("tok-2", kv.map.get("rumbo.push.token"));
        assertEquals("1", kv.map.get("rumbo.push.enabled"));
        store.clearPush();
        assertTrue(kv.map.isEmpty());
    }

    @Test
    public void setPushRefusesAnEmptyOrOversizedToken() {
        Memory kv = new Memory();
        ShellStore store = new ShellStore(kv);
        assertFalse(store.setPush(null));
        assertFalse(store.setPush(""));
        assertFalse(store.setPush("x".repeat(5000)));
        assertTrue(kv.map.isEmpty());
    }
}
