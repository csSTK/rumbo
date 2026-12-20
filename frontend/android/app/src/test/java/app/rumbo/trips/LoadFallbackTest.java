package app.rumbo.trips;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Test;

public class LoadFallbackTest {

    private static final String STORED = "https://rumbo.example.com";
    private static final int DNS = LoadFallback.ERROR_HOST_LOOKUP;

    @After
    public void clearFlag() {
        LoadFallback.take();
    }

    @Test
    public void fallsBackOnMainFrameNetworkErrorOfTheStoredOrigin() {
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com/trips/1", STORED, DNS));
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, LoadFallback.ERROR_CONNECT));
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com", STORED, LoadFallback.ERROR_TIMEOUT));
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, LoadFallback.ERROR_IO));
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, LoadFallback.ERROR_FAILED_SSL_HANDSHAKE));
    }

    @Test
    public void ignoresSubframeAndSubresourceErrors() {
        assertFalse(LoadFallback.shouldFallback(false, "https://rumbo.example.com/api/x", STORED, DNS));
    }

    @Test
    public void ignoresOtherOrigins() {
        assertFalse(LoadFallback.shouldFallback(true, "https://other.example.com/", STORED, DNS));
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com.evil.com/", STORED, DNS));
        assertFalse(LoadFallback.shouldFallback(true, "http://rumbo.example.com/", STORED, DNS));
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com:8443/", STORED, DNS));
        assertFalse(LoadFallback.shouldFallback(true, "https://localhost/", STORED, DNS));
        assertFalse(LoadFallback.shouldFallback(true, "not a url", STORED, DNS));
        assertFalse(LoadFallback.shouldFallback(true, null, STORED, DNS));
    }

    @Test
    public void matchesSameOriginRegardlessOfCaseAndDefaultPort() {
        assertTrue(LoadFallback.shouldFallback(true, "https://RUMBO.example.com:443/x", STORED, DNS));
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com:8443/x", "https://rumbo.example.com:8443", DNS));
    }

    @Test
    public void ignoresNonNetworkErrorsSuchAsBadUrlOrUnknown() {
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, -1)); // ERROR_UNKNOWN
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, -12)); // ERROR_BAD_URL
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, 404)); // an HTTP status
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, 500));
        assertFalse(LoadFallback.shouldFallback(true, "https://rumbo.example.com/", STORED, 0));
    }

    @Test
    public void neverFallsBackWithoutAStoredServer() {
        // The bundled launch and the fallback launch itself have no stored origin.
        assertFalse(LoadFallback.shouldFallback(true, "https://localhost/", null, DNS));
    }

    @Test
    public void flagIsOneShot() {
        assertNull(LoadFallback.take());
        assertTrue(LoadFallback.request("rumbo.example.com"));
        assertFalse("a repeated error callback does not arm twice", LoadFallback.request("rumbo.example.com"));
        assertEquals("rumbo.example.com", LoadFallback.take());
        assertNull("the next launch loads the server again", LoadFallback.take());
        assertFalse(LoadFallback.request(null));
    }

    @Test
    public void storedOriginWithExplicitDefaultPortStillMatches() {
        String stored = LoadFallback.originOf(ServerOrigin.normalize("https://rumbo.example.com:443", false));
        assertEquals("https://rumbo.example.com", stored);
        assertTrue(LoadFallback.shouldFallback(true, "https://rumbo.example.com/trips", stored, DNS));
        assertEquals("rumbo.example.com", LoadFallback.hostOf(ServerOrigin.normalize("https://rumbo.example.com:443", false)));
    }

    @Test
    public void coldStartDisarmsAfterTheFirstCleanMainFrameLoad() {
        LoadFallback.ColdStart cold = new LoadFallback.ColdStart(STORED);
        assertTrue(cold.onError(true, "https://rumbo.example.com/", DNS));
        assertFalse("a subframe error does not fall back", cold.onError(false, "https://rumbo.example.com/x", DNS));
        LoadFallback.ColdStart ok = new LoadFallback.ColdStart(STORED);
        ok.onPageFinished("https://rumbo.example.com/");
        assertFalse(ok.armed());
        assertFalse("a later offline reload stays on the page", ok.onError(true, "https://rumbo.example.com/trips", DNS));
    }

    @Test
    public void coldStartStaysArmedWhenTheFinishedPageIsAnErrorOrAnotherOrigin() {
        LoadFallback.ColdStart failed = new LoadFallback.ColdStart(STORED);
        failed.onError(true, "https://rumbo.example.com/", DNS);
        failed.onPageFinished("https://rumbo.example.com/"); // Android finishes the error page too
        assertTrue(failed.armed());
        LoadFallback.ColdStart other = new LoadFallback.ColdStart(STORED);
        other.onPageFinished("https://other.example.com/");
        assertTrue(other.armed());
    }

    @Test
    public void coldStartDisarmsAfterANonNetworkMainFrameErrorFollowedByACleanLoad() {
        LoadFallback.ColdStart cold = new LoadFallback.ColdStart(STORED);
        assertFalse(cold.onError(true, "https://rumbo.example.com/", -1)); // ERROR_UNKNOWN, a superseded navigation
        cold.onPageFinished("https://rumbo.example.com/trips");
        assertFalse(cold.armed());
        assertFalse("a later offline reload stays on the page", cold.onError(true, "https://rumbo.example.com/trips", DNS));
    }

    @Test
    public void rebuildsOriginAndHost() {
        assertEquals("https://a.b", LoadFallback.originOf("https://A.b:443/p?q#f"));
        assertEquals("http://localhost:8000", LoadFallback.originOf("http://localhost:8000/x"));
        assertNull(LoadFallback.originOf("file:///x"));
        assertEquals("rumbo.example.com", LoadFallback.hostOf("https://rumbo.example.com:8443"));
        assertNull(LoadFallback.hostOf(null));
    }
}
