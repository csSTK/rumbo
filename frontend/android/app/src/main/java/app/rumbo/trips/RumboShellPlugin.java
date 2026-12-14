package app.rumbo.trips;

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
}
