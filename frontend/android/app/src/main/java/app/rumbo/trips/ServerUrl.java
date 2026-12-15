package app.rumbo.trips;

import android.content.Context;
import android.content.pm.ApplicationInfo;

/** Reads the Rumbo server URL that the web layer stored through Capacitor Preferences. */
final class ServerUrl {

    // Capacitor Preferences: SharedPreferences group "CapacitorStorage", key as written from JS.
    static final String PREFS_GROUP = "CapacitorStorage";
    static final String KEY = "rumbo.serverUrl";

    private ServerUrl() {}

    /** The origin of the stored server, or null when none is stored or it is not acceptable. */
    static String read(Context context) {
        String stored = context.getSharedPreferences(PREFS_GROUP, Context.MODE_PRIVATE).getString(KEY, null);
        boolean debuggable = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        return ServerOrigin.normalize(stored, debuggable);
    }
}
