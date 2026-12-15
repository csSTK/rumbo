package app.rumbo.trips;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class ServerOriginTest {

    private static void rejected(String value) {
        assertNull(value + " (release)", ServerOrigin.normalize(value, false));
        assertNull(value + " (debug)", ServerOrigin.normalize(value, true));
    }

    @Test
    public void keepsOnlySchemeHostAndPortOfHttps() {
        assertEquals("https://rumbo.example.com", ServerOrigin.normalize("https://rumbo.example.com", false));
        assertEquals("https://rumbo.example.com", ServerOrigin.normalize("  https://Rumbo.Example.com/ ", false));
        assertEquals("https://rumbo.example.com:8443", ServerOrigin.normalize("https://rumbo.example.com:8443", true));
    }

    @Test
    public void rejectsNullEmptyAndNonHttpSchemes() {
        assertNull(ServerOrigin.normalize(null, true));
        rejected("");
        rejected("   ");
        rejected("javascript:alert(1)");
        rejected("file:///data/data/app.rumbo.trips/x");
        rejected("ftp://rumbo.example.com");
        rejected("rumbo.example.com");
        rejected("//rumbo.example.com");
    }

    @Test
    public void rejectsHttpToAnOtherHostInReleaseAndDebug() {
        rejected("http://evil.example");
        rejected("http://rumbo.example.com");
    }

    @Test
    public void rejectsUserinfoThatHidesTheRealHost() {
        rejected("https://good.com@evil.com");
        rejected("https://good.com:pw@evil.com");
        rejected("https://evil.com@good.com");
    }

    @Test
    public void rejectsBackslashes() {
        rejected("https://good.com\\@evil.com");
        rejected("https://evil.com\\.good.com");
        rejected("https:\\\\evil.com");
    }

    @Test
    public void rejectsEmptyHost() {
        rejected("https://");
        rejected("https:///path");
        rejected("https://:443");
    }

    @Test
    public void rejectsPercentEscapesAndIpv6LiteralsInTheHost() {
        rejected("https://a%2Fb.com");
        rejected("https://a%40b.com");
        rejected("https://[::1]");
        rejected("https://[2001:db8::1]:8443");
        rejected("https://exa_mple.com");
    }

    @Test
    public void rejectsPathQueryAndFragment() {
        rejected("https://attacker.example/x");
        rejected("https://rumbo.example.com/login");
        rejected("https://rumbo.example.com?x=1");
        rejected("https://rumbo.example.com/?x=1");
        rejected("https://rumbo.example.com#top");
    }

    @Test
    public void rejectsControlCharactersSpacesAndBadPorts() {
        rejected("https://rumbo.example.com\n.evil.com");
        rejected("https://rumbo .example.com");
        rejected("https://rumbo.example.com:0");
        rejected("https://rumbo.example.com:99999");
    }

    @Test
    public void allowsCleartextOnlyInDebugAndOnlyForLocalhostAndTheEmulatorHost() {
        assertNull(ServerOrigin.normalize("http://localhost:5173", false));
        assertNull(ServerOrigin.normalize("http://10.0.2.2:5173", false));
        assertEquals("http://localhost:5173", ServerOrigin.normalize("http://localhost:5173", true));
        assertEquals("http://10.0.2.2:5173", ServerOrigin.normalize("http://10.0.2.2:5173", true));
        assertNull(ServerOrigin.normalize("http://127.0.0.1:5173", true));
        assertNull(ServerOrigin.normalize("http://localhost.evil.com", true));
        assertNull(ServerOrigin.normalize("http://10.0.2.20", true));
    }
}
