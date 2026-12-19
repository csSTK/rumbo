package app.rumbo.trips;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // The bridge loads inside super.onCreate, so the start URL must be set before it: a stored Rumbo server
        // replaces the bundled app as the WebView's start page. Without one the bundled app starts locally.
        registerPlugin(RumboShellPlugin.class);
        String serverUrl = ServerUrl.read(this);
        if (serverUrl != null) {
            config = serverConfig(serverUrl);
        }
        super.onCreate(savedInstanceState);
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
