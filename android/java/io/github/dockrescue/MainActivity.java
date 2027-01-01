package io.github.dockrescue;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

/** Shows the page from the APK's assets and gives it USB, file picking and saving. */
public final class MainActivity extends Activity {
    // Never leaves the phone: every request to this host is answered from the assets.
    private static final String HOST = "docktor.invalid";
    private static final int PICK = 1;
    private WebView web;
    private UsbBridge bridge;
    private ValueCallback<Uri[]> picked;
    private volatile boolean writing;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(true); // the file picker hands over content:// links
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) { return asset(r.getUrl()); }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return true; }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (picked != null) picked.onReceiveValue(null);
                picked = cb;
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(i, PICK); return true; }
                catch (RuntimeException e) { picked = null; return false; }
            }
        });
        bridge = new UsbBridge(this);
        web.addJavascriptInterface(bridge, "DocktorUsb");
        setContentView(web);
        web.loadUrl("https://" + HOST + "/index.html");
    }

    private WebResourceResponse asset(Uri url) {
        String path = url.getPath();
        if (HOST.equals(url.getHost()) && path != null && !path.contains("..")) {
            try { return new WebResourceResponse(mime(path), "utf-8", getAssets().open(path.substring(1))); } catch (IOException e) { /* 404 below */ }
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
    }

    private static String mime(String p) {
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".svg")) return "image/svg+xml";
        return "application/json";
    }

    void answer(final String js) {
        runOnUiThread(new Runnable() { @Override public void run() { if (web != null) web.evaluateJavascript(js, null); } });
    }

    void setWriting(final boolean on) {
        writing = on;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
    }

    /** Downloads folder from Android 10 on, the app's own folder before that. */
    void save(final String name, byte[] data) throws IOException {
        final String where;
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues v = new ContentValues();
            v.put("_display_name", name);
            v.put("mime_type", "application/octet-stream");
            v.put("relative_path", "Download/Docktor");
            Uri uri = getContentResolver().insert(Uri.parse("content://media/external/downloads"), v);
            if (uri == null) throw new IOException("Speichern nicht möglich.");
            OutputStream out = getContentResolver().openOutputStream(uri);
            try { out.write(data); } finally { out.close(); }
            where = "Download/Docktor/" + name;
        } else {
            // Never replace an earlier backup.
            File f = new File(getExternalFilesDir(null), name);
            for (int n = 1; f.exists(); n++) f = new File(getExternalFilesDir(null), n + "-" + name);
            FileOutputStream out = new FileOutputStream(f);
            try { out.write(data); } finally { out.close(); }
            where = f.getPath();
        }
        runOnUiThread(new Runnable() { @Override public void run() { Toast.makeText(MainActivity.this, "Gespeichert: " + where, Toast.LENGTH_LONG).show(); } });
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        if (request != PICK || picked == null) return;
        Uri[] out = null;
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                out = new Uri[data.getClipData().getItemCount()];
                for (int i = 0; i < out.length; i++) out[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) out = new Uri[] {data.getData()};
        }
        picked.onReceiveValue(out);
        picked = null;
    }

    @Override public void onBackPressed() {
        if (writing) Toast.makeText(this, "Das Dock wird gerade beschrieben.", Toast.LENGTH_SHORT).show();
        else moveTaskToBack(true);
    }

    @Override protected void onDestroy() {
        bridge.shutdown();
        web.destroy();
        web = null;
        super.onDestroy();
    }
}
