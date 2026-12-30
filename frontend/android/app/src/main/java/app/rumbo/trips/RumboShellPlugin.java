package app.rumbo.trips;

import android.app.Activity;
import android.webkit.WebView;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Native calls of the app shell. The bridge is exposed to whatever origin the WebView shows, so every method has one
 * fixed purpose: none takes a free key or store name, and the one that changes the server (setServer) answers only
 * the bundled app, never a page served by a server.
 */
@CapacitorPlugin(name = "RumboShell")
public class RumboShellPlugin extends Plugin {

    /** Reloads the WebView on the stored start URL. */
    @PluginMethod
    public void restart(PluginCall call) {
        recreateActivity();
        call.resolve();
    }

    /** The stored server (origin) or null, as the native start code reads it. */
    @PluginMethod
    public void server(PluginCall call) {
        JSObject result = new JSObject();
        String server = ServerUrl.read(getContext());
        result.put("value", server == null ? JSObject.NULL : server);
        call.resolve(result);
    }

    /** Stores the server and restarts on it. Rejects unless the calling WebView currently shows the bundled app. */
    @PluginMethod
    public void setServer(PluginCall call) {
        String url = call.getString("url");
        Activity activity = getActivity();
        activity.runOnUiThread(() -> {
            WebView webView = getBridge().getWebView();
            String current = webView == null ? null : webView.getUrl();
            if (!ServerUrl.store(getContext()).setServer(current, url, ServerUrl.debuggable(getContext()))) {
                call.reject("Only the bundled app can set the server");
                return;
            }
            call.resolve();
            activity.recreate();
        });
    }

    /** Forgets the server and restarts on the bundled app. Allowed from any origin: it cannot point anywhere. */
    @PluginMethod
    public void clearServer(PluginCall call) {
        ServerUrl.store(getContext()).clearServer();
        call.resolve();
        recreateActivity();
    }

    /** The device's push switch and the token last sent to the server. */
    @PluginMethod
    public void pushState(PluginCall call) {
        ShellStore store = ServerUrl.store(getContext());
        JSObject result = new JSObject();
        result.put("enabled", store.pushEnabled());
        String token = store.pushToken();
        result.put("token", token == null ? JSObject.NULL : token);
        call.resolve(result);
    }

    /** Stores the device token and turns the push switch on. */
    @PluginMethod
    public void setPush(PluginCall call) {
        if (!ServerUrl.store(getContext()).setPush(call.getString("token"))) {
            call.reject("Invalid token");
            return;
        }
        call.resolve();
    }

    /** Removes the push switch and the token. */
    @PluginMethod
    public void clearPush(PluginCall call) {
        ServerUrl.store(getContext()).clearPush();
        call.resolve();
    }

    /** Build facts for the first-run screen: a debug build may use cleartext http to localhost and 10.0.2.2. */
    @PluginMethod
    public void info(PluginCall call) {
        JSObject result = new JSObject();
        result.put("debuggable", ServerUrl.debuggable(getContext()));
        // True only for the fallback launch after the stored server failed to load; the next launch tries it again.
        String unreachableHost = getActivity() instanceof MainActivity ? ((MainActivity) getActivity()).unreachableHost() : null;
        result.put("unreachable", unreachableHost != null);
        if (unreachableHost != null) result.put("host", unreachableHost);
        call.resolve(result);
    }

    private void recreateActivity() {
        getActivity().runOnUiThread(() -> getActivity().recreate());
    }
}
