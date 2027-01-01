package app.rumbo.trips;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import android.webkit.WebView;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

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

    /** Largest file accepted, in bytes (the app refuses larger ones before the bridge). */
    static final int MAX_SHARE_BYTES = 25 * 1024 * 1024;

    /** Shared copies older than this are deleted when the shell loads and on every share. */
    static final long SHARED_MAX_AGE_MS = 60L * 60 * 1000;

    /** Deletes the shared copies (all of them, or only the ones older than an hour). */
    private void deleteSharedFiles(boolean onlyOld) {
        File[] files = new File(getContext().getCacheDir(), "shared").listFiles();
        if (files == null) return;
        long limit = System.currentTimeMillis() - SHARED_MAX_AGE_MS;
        for (File f : files) if (!onlyOld || f.lastModified() < limit) f.delete();
    }

    /** App start: decrypted tickets and documents must not stay in the cache for long. */
    @Override
    public void load() {
        deleteSharedFiles(true);
    }

    /** Deletes every file handed over for sharing (for sign-out). Takes no argument. */
    @PluginMethod
    public void clearSharedFiles(PluginCall call) {
        deleteSharedFiles(false);
        call.resolve();
    }

    /** A plain file name: no path, no control characters, at most 100 characters; never empty. */
    static String safeFileName(String name) {
        String base = name == null ? "" : name;
        base = base.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]+", " ").trim();
        if (base.startsWith(".")) base = "_" + base.substring(1);
        if (base.length() > 100) base = base.substring(base.length() - 100);
        return base.isEmpty() ? "file" : base;
    }

    /**
     * Opens the system share/open sheet for one file the app hands over. The bytes go to the app's private cache
     * (folder shared/, emptied first) and only that copy is shared through the FileProvider. It reads, lists and
     * browses no other file, so a page served by the server cannot reach device files through it.
     */
    @PluginMethod
    public void shareFile(PluginCall call) {
        String data = call.getString("data");
        String mimeType = call.getString("mimeType");
        if (data == null || data.isEmpty() || data.length() > MAX_SHARE_BYTES * 4L / 3 + 8) {
            call.reject("Invalid file");
            return;
        }
        if (mimeType == null || !mimeType.matches("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")) mimeType = "application/octet-stream";
        final String type = mimeType;
        final String name = safeFileName(call.getString("filename"));
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            File dir = new File(getContext().getCacheDir(), "shared");
            deleteSharedFiles(false);
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cache");
            File file = new File(dir, name);
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(bytes);
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(type);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, null);
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().runOnUiThread(() -> {
                try {
                    getActivity().startActivity(chooser);
                    call.resolve();
                } catch (RuntimeException e) {
                    // ActivityNotFoundException, SecurityException: no app can take the file.
                    call.reject("Could not share the file");
                }
            });
        } catch (IllegalArgumentException | IOException e) {
            call.reject("Could not share the file");
        }
    }

    private void recreateActivity() {
        getActivity().runOnUiThread(() -> getActivity().recreate());
    }
}
