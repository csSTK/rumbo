package app.rumbo.trips;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    /** Origin of the stored server this launch started from (default port dropped); null for the bundled and the fallback launch. */
    private String storedOrigin;
    private LoadFallback.ColdStart coldStart;
    /** Host of the stored server when this launch is the one-shot fallback after a failed load, else null. */
    private String unreachableHost;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // The bridge loads inside super.onCreate, so the start URL must be set before it: a stored Rumbo server
        // replaces the bundled app as the WebView's start page. Without one the bundled app starts locally.
        registerPlugin(RumboShellPlugin.class);
        String serverUrl = ServerUrl.read(this);
        // The one-shot flag a failed server load left: this launch stays on the bundled app and tells the web layer.
        String fallbackHost = LoadFallback.take();
        if (serverUrl != null && fallbackHost == null) {
            // ServerOrigin keeps an explicit :443; the comparison form drops default ports.
            storedOrigin = LoadFallback.originOf(serverUrl);
            config = serverConfig(serverUrl);
        } else if (serverUrl != null) {
            unreachableHost = fallbackHost;
        }
        super.onCreate(savedInstanceState);
        if (storedOrigin != null && bridge != null) {
            coldStart = new LoadFallback.ColdStart(storedOrigin);
            bridge.setWebViewClient(new FallbackClient(bridge));
        }
        EdgeToEdge.enable(this);
        createDefaultNotificationChannel();
    }

    /** The channel named by the FCM default_notification_channel_id meta-data; minSdk 26 always has channels. */
    private void createDefaultNotificationChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        manager.createNotificationChannel(
            new NotificationChannel(
                getString(R.string.default_notification_channel_id),
                getString(R.string.default_notification_channel_name),
                NotificationManager.IMPORTANCE_DEFAULT
            )
        );
    }

    /** Host of the stored server when this launch is the fallback launch, else null (read by RumboShell.info()). */
    String unreachableHost() {
        return unreachableHost;
    }

    /** Cold start only: relaunches on the bundled app when the stored server's main frame fails to load (network error, not HTTP). */
    private final class FallbackClient extends BridgeWebViewClient {

        FallbackClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            String failingUrl = request.getUrl().toString();
            if (coldStart.onError(request.isForMainFrame(), failingUrl, error.getErrorCode())
                && LoadFallback.request(LoadFallback.hostOf(storedOrigin))) {
                // Hide the WebView's built-in error page until the recreated activity shows the bundled app.
                view.setVisibility(View.INVISIBLE);
                recreate();
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            coldStart.onPageFinished(url);
        }
    }

    /**
     * CapConfig has no way to override only the server URL of the config loaded from capacitor.config.json, so the
     * builder gets the URL plus the parts of that file the app uses: plugin configuration and allowNavigation.
     */
    private CapConfig serverConfig(String serverUrl) {
        CapConfig.Builder builder = new CapConfig.Builder(this).setServerUrl(serverUrl);
        try (InputStream in = getAssets().open("capacitor.config.json")) {
            JSONObject json = new JSONObject(readAll(in));
            JSONObject plugins = json.optJSONObject("plugins");
            if (plugins != null) builder.setPluginsConfiguration(plugins);
            JSONObject server = json.optJSONObject("server");
            JSONArray allow = server == null ? null : server.optJSONArray("allowNavigation");
            if (allow != null) {
                String[] hosts = new String[allow.length()];
                for (int i = 0; i < hosts.length; i++) hosts[i] = allow.getString(i);
                builder.setAllowNavigation(hosts);
            }
        } catch (Exception ignored) {
            // No readable config file: the server URL alone is enough to start.
        }
        return builder.create();
    }

    // InputStream.readAllBytes needs API 33; minSdk is 26.
    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        int n;
        while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }
}
