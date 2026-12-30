package app.rumbo.trips;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;

/** Android glue for {@link ShellStore}: the "CapacitorStorage" SharedPreferences file that older builds already wrote. */
final class ServerUrl {

    private ServerUrl() {}

    static boolean debuggable(Context context) {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    static ShellStore store(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(ShellStore.PREFS_GROUP, Context.MODE_PRIVATE);
        return new ShellStore(
            new ShellStore.Values() {
                @Override
                public String get(String key) {
                    return prefs.getString(key, null);
                }

                @Override
                public void put(String key, String value) {
                    prefs.edit().putString(key, value).commit();
                }

                @Override
                public void remove(String key) {
                    prefs.edit().remove(key).commit();
                }
            }
        );
    }

    /** The origin of the stored server, or null when none is stored or it is not acceptable. */
    static String read(Context context) {
        return store(context).server(debuggable(context));
    }
}
