package app.rumbo.trips;

import android.content.pm.ApplicationInfo;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Native call used by the web layer after it changed the stored server URL: reloads the WebView on the new start URL. */
@CapacitorPlugin(name = "RumboShell")
public class RumboShellPlugin extends Plugin {

    @PluginMethod
    public void restart(PluginCall call) {
        getActivity().runOnUiThread(() -> getActivity().recreate());
        call.resolve();
    }

    /** Build facts for the first-run screen: a debug build may use cleartext http to localhost and 10.0.2.2. */
    @PluginMethod
    public void info(PluginCall call) {
        boolean debuggable = (getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        JSObject result = new JSObject();
        result.put("debuggable", debuggable);
        // True only for the fallback launch after the stored server failed to load; the next launch tries it again.
        String unreachableHost = getActivity() instanceof MainActivity ? ((MainActivity) getActivity()).unreachableHost() : null;
        result.put("unreachable", unreachableHost != null);
        if (unreachableHost != null) result.put("host", unreachableHost);
        call.resolve(result);
    }
}
