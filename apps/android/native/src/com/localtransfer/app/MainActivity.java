package com.localtransfer.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Size;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;


public class MainActivity extends Activity {
    private static final String APP_ORIGIN = "https://appassets.androidplatform.net";
    private static final String PREFS = "local_transfer_prefs";
    private static final String KEY_HOST = "host_url";
    private static final String KEY_GALLERY_PREFIX = "gallery_uri_";
    private static final int FILE_CHOOSER_REQ = 1001;
    private static final int PERM_REQ = 1002;
    private static final int CAMERA_PERM_REQ = 1003;
    private static final int PC_UPLOAD_REQ = 1005;

    private String pendingPcUploadReqId;
    private String pendingPcUploadDir;
    private volatile boolean pcUploadCancelled;

    private WebView webView;
    private ApkUpdater updater;
    private ValueCallback<Uri[]> fileCallback;
    private PermissionRequest pendingWebPermission;
    private SharedPreferences prefs;
    private String pendingShareJson;
    private String pendingOpenMessage;
    private volatile String activeThreadId = "00000000-0000-0000-0000-000000000001";
    private final java.util.concurrent.ConcurrentHashMap<String, HttpURLConnection> speedRequests =
        new java.util.concurrent.ConcurrentHashMap<>();
    private final java.util.Set<String> cancelledSpeed = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private final java.util.concurrent.ExecutorService network = java.util.concurrent.Executors.newCachedThreadPool();
    private final java.util.concurrent.ExecutorService ioPool = java.util.concurrent.Executors.newFixedThreadPool(4);
    private final java.util.concurrent.atomic.AtomicLong lastPreviewTrim = new java.util.concurrent.atomic.AtomicLong();
    private final java.util.concurrent.atomic.AtomicLong lastNetworkRace = new java.util.concurrent.atomic.AtomicLong();
    private volatile String lastTransportKey = "";
    private ConnectivityManager.NetworkCallback networkCallback;
    private ConnectivityManager.NetworkCallback defaultNetworkCallback;
    private static final long MAX_PREVIEW_CACHE_BYTES = 150L * 1024 * 1024;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        NativeHost.initialize(this);
        captureOpenMessage(getIntent());
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        updater = new ApkUpdater(this);

        FrameLayout container = new FrameLayout(this);
        container.setBackgroundColor(0xFFF7F6F1);
        container.setOnApplyWindowInsetsListener((v, insets) -> {
            v.setPadding(
                    insets.getSystemWindowInsetLeft(),
                    insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(),
                    insets.getSystemWindowInsetBottom()
            );
            return insets.consumeSystemWindowInsets();
        });

        webView = new WebView(this);
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        container.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));
        setContentView(container);

        TransferService.onQueueChange = () -> runOnUiThread(() -> {
            if (webView != null) webView.evaluateJavascript("window.dispatchEvent(new Event('lt:transfer-queue'))", null);
        });
        TransferService.onJobFinished = () -> runOnUiThread(() -> {
            if (webView != null) webView.evaluateJavascript("window.dispatchEvent(new Event('lt:transfer-finished'))", null);
        });
        TransferService.onJobMessage = msgJson -> runOnUiThread(() -> {
            if (webView != null && msgJson != null && !msgJson.isEmpty()) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('lt:transfer-message',{detail:" + JSONObject.quote(msgJson) + "}))",
                    null
                );
            }
        });
        registerNetworkResume();
        NativeHost.onRouteUpgrade = this::emitRouteChange;
        if (!NativeHost.pin().isEmpty()) {
            triggerNetworkRace(true);
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new HostBridge(), "LocalTransferHost");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = filePathCallback;
                try {
                    Intent intent = params != null ? params.createIntent() : null;
                    if (intent == null) {
                        intent = new Intent(Intent.ACTION_GET_CONTENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("*/*");
                    }
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivityForResult(Intent.createChooser(intent, "Select files"), FILE_CHOOSER_REQ);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> {
                    for (String res : request.getResources()) {
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                request.grant(request.getResources());
                            } else {
                                pendingWebPermission = request;
                                requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_PERM_REQ);
                            }
                            return;
                        }
                    }
                    request.deny();
                });
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            try {
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                String filename = URLUtil.guessFileName(url, contentDisposition, mimetype);
                req.setMimeType(mimetype);
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null && !cookie.isEmpty()) req.addRequestHeader("Cookie", cookie);
                String bearer = NativeHost.bearerToken();
                if (!bearer.isEmpty()) req.addRequestHeader("Authorization", "Bearer " + bearer);
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOCUMENTS, "LocalTransfer/" + filename);
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                if (dm != null) dm.enqueue(req);
            } catch (Exception ignored) {
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null && "appassets.androidplatform.net".equals(uri.getHost())) {
                    String path = uri.getPath();
                    if (path != null && path.startsWith("/__preview/")) {
                        String fileId = SharedFileProvider.sanitizeName(path.substring("/__preview/".length()));
                        File previewDir = new File(getCacheDir(), "previews_v2");
                        if (!previewDir.exists()) previewDir.mkdirs();
                        File cached = new File(previewDir, fileId + ".webp");
                        if (cached.isFile() && cached.length() > 0) {
                            try {
                                cached.setLastModified(System.currentTimeMillis());
                                Map<String, String> headers = new HashMap<>();
                                headers.put("Access-Control-Allow-Origin", APP_ORIGIN);
                                headers.put("Cache-Control", "public, max-age=31536000, immutable");
                                return new WebResourceResponse(sniffImageMime(cached), "UTF-8", 200, "OK", headers, new java.io.FileInputStream(cached));
                            } catch (Exception ignored) {}
                        }
                        String origin = NativeHost.current(MainActivity.this, "");
                        if (origin != null && !origin.isEmpty() && TransferService.validId(fileId)) {
                            String fullUrl = origin + "/api/files/" + Uri.encode(fileId) + "/preview";
                            HttpURLConnection conn = null;
                            try {
                                String cookie = CookieManager.getInstance().getCookie(fullUrl);
                                conn = openLocalConnection(fullUrl, cookie);
                                conn.setConnectTimeout(3500);
                                conn.setReadTimeout(12000);
                                int code = conn.getResponseCode();
                                if (code == 200) {
                                    String ct = conn.getContentType();
                                    String mime = ct != null ? ct.split(";")[0].trim() : "image/webp";
                                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                                    try (InputStream in = conn.getInputStream()) {
                                        byte[] buf = new byte[32768];
                                        int r;
                                        while ((r = in.read(buf)) != -1) bos.write(buf, 0, r);
                                    }
                                    byte[] data = bos.toByteArray();
                                    if (data.length > 0) {
                                        File tmp = new File(previewDir, cached.getName() + "." + Thread.currentThread().getId() + ".tmp");
                                        try (OutputStream out = new java.io.FileOutputStream(tmp)) {
                                            out.write(data);
                                        } catch (Exception ignored) {
                                            tmp.delete();
                                        }
                                        if (tmp.isFile() && !tmp.renameTo(cached)) tmp.delete();
                                        trimPreviewCacheIfNeeded();
                                        Map<String, String> headers = new HashMap<>();
                                        headers.put("Access-Control-Allow-Origin", APP_ORIGIN);
                                        headers.put("Cache-Control", "public, max-age=31536000, immutable");
                                        return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, new ByteArrayInputStream(data));
                                    }
                                }
                            } catch (Exception ignored) {
                            } finally {
                                if (conn != null) conn.disconnect();
                            }
                        }
                        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
                    }
                    if (path != null && path.startsWith("/__outgoing_thumb/")) {
                        String jobId = path.substring("/__outgoing_thumb/".length());
                        File thumb = TransferService.thumbFile(MainActivity.this, jobId);
                        if (thumb != null && thumb.isFile() && thumb.length() > 0) {
                            try {
                                Map<String, String> headers = new HashMap<>();
                                headers.put("Access-Control-Allow-Origin", APP_ORIGIN);
                                headers.put("Cache-Control", "private, max-age=3600");
                                return new WebResourceResponse(sniffImageMime(thumb), "UTF-8", 200, "OK", headers, new java.io.FileInputStream(thumb));
                            } catch (Exception ignored) {}
                        }
                        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, new ByteArrayInputStream(new byte[0]));
                    }
                    if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
                    String assetPath = "web" + path;
                    try {
                        InputStream stream = getAssets().open(assetPath);
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Cache-Control", path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store");
                        return new WebResourceResponse(guessMimeType(path), "UTF-8", 200, "OK", headers, stream);
                    } catch (Exception ignored) {
                        try {
                            InputStream indexStream = getAssets().open("web/index.html");
                            return new WebResourceResponse("text/html", "UTF-8", indexStream);
                        } catch (Exception ignored2) {
                        }
                    }
                }
                String reqMethod = request.getMethod();
                String reqPath = uri != null ? uri.getPath() : null;
                if (uri != null && reqPath != null
                        && ("GET".equalsIgnoreCase(reqMethod) || "HEAD".equalsIgnoreCase(reqMethod))
                        && (reqPath.equals("/api/pc/stream")
                            || reqPath.equals("/api/pc/fs/preview")
                            || reqPath.equals("/api/pc/fs/download")
                            || reqPath.equals("/api/pc/fs/zip")
                            || reqPath.equals("/api/pc/apps/icon"))
                        && NativeHost.isAllowedHostUrl(uri.toString())) {
                    HttpURLConnection conn = null;
                    try {
                        String fullUrl = uri.toString();
                        String cookie = CookieManager.getInstance().getCookie(fullUrl);
                        conn = openLocalConnection(fullUrl, cookie);
                        conn.setRequestMethod(reqMethod.toUpperCase(java.util.Locale.ROOT));
                        conn.setConnectTimeout(5000);
                        conn.setReadTimeout(30000);
                        Map<String, String> reqHeaders = request.getRequestHeaders();
                        if (reqHeaders != null) {
                            for (Map.Entry<String, String> entry : reqHeaders.entrySet()) {
                                String k = entry.getKey();
                                if (k == null || entry.getValue() == null) continue;
                                if ("Range".equalsIgnoreCase(k)
                                        || "If-Range".equalsIgnoreCase(k)
                                        || "If-None-Match".equalsIgnoreCase(k)
                                        || "Accept".equalsIgnoreCase(k)) {
                                    conn.setRequestProperty(k, entry.getValue());
                                }
                            }
                        }
                        int code = conn.getResponseCode();
                        String ct = conn.getContentType();
                        String mime = ct != null ? ct.split(";")[0].trim() : "application/octet-stream";
                        String reason = conn.getResponseMessage();
                        if (reason == null || reason.isEmpty()) {
                            if (code == 206) reason = "Partial Content";
                            else if (code == 416) reason = "Range Not Satisfiable";
                            else if (code == 404) reason = "Not Found";
                            else if (code == 403) reason = "Forbidden";
                            else if (code == 401) reason = "Unauthorized";
                            else if (code == 415) reason = "Unsupported Media Type";
                            else reason = "OK";
                        }
                        Map<String, String> respHeaders = new HashMap<>();
                        respHeaders.put("Access-Control-Allow-Origin", APP_ORIGIN);
                        respHeaders.put("Access-Control-Allow-Credentials", "true");
                        respHeaders.put("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length, ETag, Content-Disposition");
                        for (String headerName : new String[]{
                                "Accept-Ranges", "Content-Range", "Content-Length",
                                "Content-Disposition", "ETag", "Cache-Control"
                        }) {
                            String hv = conn.getHeaderField(headerName);
                            if (hv != null && !hv.isEmpty()) {
                                respHeaders.put(headerName, hv);
                            }
                        }
                        InputStream body;
                        if ("HEAD".equalsIgnoreCase(reqMethod)) {
                            conn.disconnect();
                            body = new ByteArrayInputStream(new byte[0]);
                        } else {
                            body = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
                            if (body == null) {
                                conn.disconnect();
                                body = new ByteArrayInputStream(new byte[0]);
                            } else {
                                final HttpURLConnection finalConn = conn;
                                body = new java.io.FilterInputStream(body) {
                                    @Override
                                    public void close() throws java.io.IOException {
                                        try { super.close(); } finally { finalConn.disconnect(); }
                                    }
                                };
                            }
                        }
                        return new WebResourceResponse(mime, "UTF-8", code, reason, respHeaders, body);
                    } catch (Exception ignored) {
                        if (conn != null) conn.disconnect();
                        return new WebResourceResponse("text/plain", "UTF-8", 502, "Bad Gateway", null, new ByteArrayInputStream(new byte[0]));
                    }
                }
                if (uri != null && "GET".equalsIgnoreCase(reqMethod)
                        && reqPath != null && reqPath.startsWith("/api/files/")) {
                    String path = uri.getPath();
                    boolean isPreview = path.endsWith("/preview");
                    File previewCacheFile = null;
                    if (isPreview) {
                        String[] parts = path.split("/");
                        if (parts.length >= 4) {
                            String fileId = SharedFileProvider.sanitizeName(parts[3]);
                            File previewDir = new File(getCacheDir(), "previews_v2");
                            if (!previewDir.exists()) previewDir.mkdirs();
                            previewCacheFile = new File(previewDir, fileId + ".webp");
                            if (previewCacheFile.isFile() && previewCacheFile.length() > 0) {
                                try {
                                    previewCacheFile.setLastModified(System.currentTimeMillis());
                                    Map<String, String> respHeaders = new HashMap<>();
                                    respHeaders.put("Access-Control-Allow-Origin", APP_ORIGIN);
                                    respHeaders.put("Access-Control-Allow-Credentials", "true");
                                    respHeaders.put("Cache-Control", "public, max-age=31536000, immutable");
                                    return new WebResourceResponse("image/webp", "UTF-8", 200, "OK", respHeaders, new java.io.FileInputStream(previewCacheFile));
                                } catch (Exception ignored) {}
                            }
                        }
                    }
                    if (NativeHost.isAllowedHostUrl(uri.toString())) {
                        HttpURLConnection conn = null;
                        try {
                            String fullUrl = uri.toString();
                            String cookie = CookieManager.getInstance().getCookie(fullUrl);
                            conn = openLocalConnection(fullUrl, cookie);
                            int code = conn.getResponseCode();
                            String ct = conn.getContentType();
                            String mime = ct != null ? ct.split(";")[0].trim() : "application/octet-stream";
                            InputStream body = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
                            if (isPreview && previewCacheFile != null && code == 200 && body != null) {
                                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                                byte[] buf = new byte[32768];
                                int r;
                                while ((r = body.read(buf)) != -1) bos.write(buf, 0, r);
                                byte[] data = bos.toByteArray();
                                File tmp = new File(previewCacheFile.getParentFile(), previewCacheFile.getName() + "." + Thread.currentThread().getId() + ".tmp");
                                try (OutputStream out = new java.io.FileOutputStream(tmp)) {
                                    out.write(data);
                                } catch (Exception ignored) {
                                    tmp.delete();
                                }
                                if (tmp.isFile() && !tmp.renameTo(previewCacheFile)) tmp.delete();
                                trimPreviewCacheIfNeeded();
                                conn.disconnect();
                                conn = null;
                                body = new ByteArrayInputStream(data);
                            }
                            Map<String, String> respHeaders = new HashMap<>();
                            respHeaders.put("Access-Control-Allow-Origin", APP_ORIGIN);
                            respHeaders.put("Access-Control-Allow-Credentials", "true");
                            if (isPreview && code == 200) {
                                respHeaders.put("Cache-Control", "public, max-age=31536000, immutable");
                            }
                            return new WebResourceResponse(mime, "UTF-8", code, "OK", respHeaders, body);
                        } catch (Exception ignored) {
                            if (conn != null) conn.disconnect();
                        }
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                String url = error.getUrl();
                if (NativeHost.pin().isEmpty() && !NativeHost.isTailscaleUrl(url) && isPrivateLanUrl(url)) {
                    handler.proceed();
                } else {
                    handler.cancel();
                }
            }
        });

        ensureDedicatedAppFolder();
        captureIncomingShare(getIntent());
        openInitialUrl(getIntent());
    }

    private static String fragmentParam(String fragment, String name) {
        if (fragment == null || fragment.isEmpty()) return null;
        String prefix = name + "=";
        for (String part : fragment.split("&")) {
            if (part.startsWith(prefix)) return Uri.decode(part.substring(prefix.length()));
        }
        return null;
    }

    private void openInitialUrl(Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data != null) {
            String scheme = data.getScheme();
            if ("localtransfer".equalsIgnoreCase(scheme)) {
                String nested = data.getQueryParameter("url");
                if (nested != null && !nested.isEmpty()) {
                    data = Uri.parse(nested);
                    scheme = data.getScheme();
                } else {
                    String origin = data.getQueryParameter("origin");
                    String remote = data.getQueryParameter("remote");
                    String pair = data.getQueryParameter("pair");
                    String pin = data.getQueryParameter("pin");
                    String dk = data.getQueryParameter("dk");
                    String sid = data.getQueryParameter("sid");
                    if (origin != null && !origin.isEmpty()) {
                        if (pair != null && !pair.isEmpty()) {
                            NativeHost.pairExtended(origin, remote, pin, dk, sid, pair);
                        } else {
                            NativeHost.remember(origin);
                        }
                        StringBuilder target = new StringBuilder(APP_ORIGIN).append("/?origin=").append(Uri.encode(origin));
                        if (pair != null && !pair.isEmpty()) target.append("&pair=").append(Uri.encode(pair));
                        if (remote != null && !remote.isEmpty()) target.append("&remote=").append(Uri.encode(remote));
                        if (pin != null && !pin.isEmpty()) target.append("&pin=").append(Uri.encode(pin));
                        if (dk != null && !dk.isEmpty()) target.append("&dk=").append(Uri.encode(dk));
                        if (sid != null && !sid.isEmpty()) target.append("&sid=").append(Uri.encode(sid));
                        webView.loadUrl(target.toString());
                        return;
                    }
                }
            }
            if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                String url = data.toString();
                String origin = extractOrigin(url);
                String fragment = data.getFragment();
                String pair = fragmentParam(fragment, "pair");
                String pin = fragmentParam(fragment, "pin");
                String remote = fragmentParam(fragment, "remote");
                String dk = fragmentParam(fragment, "dk");
                String sid = fragmentParam(fragment, "sid");
                if (origin != null) {
                    if (pair != null && !pair.isEmpty() && (pin != null || dk != null || remote != null)) {
                        NativeHost.pairExtended(origin, remote, pin, dk, sid, pair);
                    } else {
                        NativeHost.remember(origin);
                    }
                    StringBuilder target = new StringBuilder(APP_ORIGIN).append("/?origin=").append(Uri.encode(origin));
                    if (pair != null && !pair.isEmpty()) target.append("&pair=").append(Uri.encode(pair));
                    if (remote != null && !remote.isEmpty()) target.append("&remote=").append(Uri.encode(remote));
                    if (pin != null && !pin.isEmpty()) target.append("&pin=").append(Uri.encode(pin));
                    if (dk != null && !dk.isEmpty()) target.append("&dk=").append(Uri.encode(dk));
                    if (sid != null && !sid.isEmpty()) target.append("&sid=").append(Uri.encode(sid));
                    webView.loadUrl(target.toString());
                    return;
                }
            }
        }
        webView.loadUrl(APP_ORIGIN + "/");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (captureOpenMessage(intent)) {
            webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('lt:open-message',{detail:"
                + JSONObject.quote(pendingOpenMessage) + "}))", null);
            return;
        }
        if (captureIncomingShare(intent)) {
            if (webView != null) {
                webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('lt:incoming-share'))", null);
            }
            return;
        }
        if (intent != null && intent.getData() != null) {
            openInitialUrl(intent);
        }
    }

    private boolean captureIncomingShare(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return false;
        }
        try {
            JSONObject payload = new JSONObject();
            CharSequence extraText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (extraText != null && extraText.length() > 0) {
                payload.put("text", extraText.toString());
            }
            java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
            if (Intent.ACTION_SEND.equals(action)) {
                Uri single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (single != null) uris.add(single);
            } else {
                java.util.ArrayList<Uri> multi = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (multi != null) uris.addAll(multi);
            }
            if (uris.isEmpty() && intent.getClipData() != null) {
                ClipData clip = intent.getClipData();
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri itemUri = clip.getItemAt(i).getUri();
                    if (itemUri != null) uris.add(itemUri);
                }
            }
            enqueueUris(uris);
            pendingShareJson = payload.toString();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean captureOpenMessage(Intent intent) {
        String id = intent == null ? null : intent.getStringExtra("open_message");
        if (id == null || !id.matches("[a-f0-9-]{36}")) return false;
        pendingOpenMessage = id;
        return true;
    }

    private void enqueueUris(java.util.List<Uri> uris) {
        JSONArray files = new JSONArray();
        ContentResolver resolver = getContentResolver();
        for (Uri uri : uris) {
            if (uri == null || !"content".equalsIgnoreCase(uri.getScheme())) continue;
            String name = "Shared file";
            long size = 0;
            try (Cursor info = resolver.query(uri, new String[]{android.provider.OpenableColumns.DISPLAY_NAME,
                    android.provider.OpenableColumns.SIZE}, null, null, null)) {
                if (info != null && info.moveToFirst()) {
                    if (!info.isNull(0)) name = info.getString(0);
                    if (!info.isNull(1)) size = info.getLong(1);
                }
            } catch (Exception ignored) {}
            try {
                files.put(new JSONObject().put("uri", uri.toString()).put("name", name).put("size", size).put("thread_id", activeThreadId));
            } catch (org.json.JSONException ignored) {}
        }
        if (files.length() > 0) {
            TransferService.enqueue(this, NativeHost.current(this, ""), files);
            enableTransferNotices();
        }
    }

    private void enableTransferNotices() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED && !prefs.getBoolean("asked_transfer_notifications", false)) {
            prefs.edit().putBoolean("asked_transfer_notifications", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1004);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == CAMERA_PERM_REQ && pendingWebPermission != null) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pendingWebPermission.grant(pendingWebPermission.getResources());
            } else {
                pendingWebPermission.deny();
            }
            pendingWebPermission = null;
        } else if (requestCode == CAMERA_PERM_REQ) {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        } else {
            super.onRequestPermissionsResult(requestCode, permissions, grantResults);
            if (requestCode == PERM_REQ && webView != null) {
                boolean anyGranted = false;
                for (int r : grantResults) if (r == PackageManager.PERMISSION_GRANTED) { anyGranted = true; break; }
                if (anyGranted) {
                    runOnUiThread(() -> webView.evaluateJavascript("window.dispatchEvent(new Event('lt:permissions-granted'))", null));
                }
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (updater.onActivityResult(requestCode, resultCode)) return;
        if (requestCode == PC_UPLOAD_REQ) {
            String reqId = pendingPcUploadReqId;
            String targetDir = pendingPcUploadDir;
            pendingPcUploadReqId = null;
            pendingPcUploadDir = null;
            if (reqId == null || targetDir == null) return;
            java.util.LinkedHashSet<Uri> selected = new java.util.LinkedHashSet<>();
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData clip = data.getClipData();
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        Uri u = clip.getItemAt(i).getUri();
                        if (u != null) selected.add(u);
                    }
                }
                if (data.getData() != null) selected.add(data.getData());
            }
            if (selected.isEmpty()) {
                emitPcUploadDone(reqId, 0, "");
                return;
            }
            streamUrisToPc(reqId, targetDir, new java.util.ArrayList<>(selected));
            return;
        }
        if (requestCode == FILE_CHOOSER_REQ && fileCallback != null) {
            java.util.LinkedHashSet<Uri> selected = new java.util.LinkedHashSet<>();
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    ClipData clip = data.getClipData();
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        Uri u = clip.getItemAt(i).getUri();
                        if (u != null) selected.add(u);
                    }
                }
                if (data.getData() != null) {
                    selected.add(data.getData());
                }
            }
            if (selected.isEmpty()) {
                Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                if (results != null) {
                    for (Uri u : results) if (u != null) selected.add(u);
                }
            }
            if (!selected.isEmpty()) enqueueUris(new java.util.ArrayList<>(selected));
            fileCallback.onReceiveValue(null);
            fileCallback = null;
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript("document.dispatchEvent(new Event('lt:back', {cancelable: true}))", handled -> {
            if ("false".equals(handled)) return;
            if (webView.canGoBack()) webView.goBack();
            else super.onBackPressed();
        });
    }

    private void requestStoragePermissions() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_IMAGES) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{
                        Manifest.permission.READ_MEDIA_IMAGES,
                        Manifest.permission.READ_MEDIA_VIDEO,
                        Manifest.permission.READ_MEDIA_AUDIO
                }, PERM_REQ);
            }
        } else if (Build.VERSION.SDK_INT >= 24) {
            if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                }, PERM_REQ);
            }
        }
    }

    private void ensureDedicatedAppFolder() {
        try {
            File appRoot = getExternalFilesDir(null);
            if (appRoot == null) appRoot = getFilesDir();
            File mediaDir = new File(appRoot, "LocalTransferLibrary");
            mediaDir.mkdirs();
            File nomedia = new File(mediaDir, ".nomedia");
            if (!nomedia.exists()) nomedia.createNewFile();
        } catch (Exception ignored) {
        }
    }

    private static String sniffImageMime(File file) {
        try (InputStream in = new java.io.FileInputStream(file)) {
            byte[] header = new byte[12];
            int n = in.read(header);
            if (n >= 12 && header[0] == 'R' && header[1] == 'I' && header[2] == 'F' && header[3] == 'F'
                    && header[8] == 'W' && header[9] == 'E' && header[10] == 'B' && header[11] == 'P') {
                return "image/webp";
            }
            if (n >= 3 && (header[0] & 0xFF) == 0xFF && (header[1] & 0xFF) == 0xD8 && (header[2] & 0xFF) == 0xFF) {
                return "image/jpeg";
            }
            if (n >= 8 && (header[0] & 0xFF) == 0x89 && header[1] == 'P' && header[2] == 'N' && header[3] == 'G') {
                return "image/png";
            }
        } catch (Exception ignored) {}
        return "image/webp";
    }

    private static String guessMimeType(String path) {
        String lower = path.toLowerCase();
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/manifest+json";
        return "application/octet-stream";
    }

    private boolean isUriAliveInMediaStore(String uriStr) {
        if (uriStr == null || uriStr.isEmpty()) return false;
        try {
            Uri uri = Uri.parse(uriStr);
            try (Cursor c = getContentResolver().query(uri, new String[]{MediaStore.MediaColumns._ID}, null, null, null)) {
                return c != null && c.moveToFirst();
            }
        } catch (Exception e) {
            return false;
        }
    }

    private String saveStreamToGallery(InputStream in, String filename, String mime, String sha256) throws Exception {
        String key = KEY_GALLERY_PREFIX + (sha256 == null || sha256.isEmpty() ? filename : sha256);
        String existing = prefs.getString(key, null);
        if (isUriAliveInMediaStore(existing)) {
            return "already_saved";
        }

        boolean isVideo = mime != null && mime.startsWith("video/");
        Uri collection = isVideo
                ? (Build.VERSION.SDK_INT >= 29 ? MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) : MediaStore.Video.Media.EXTERNAL_CONTENT_URI)
                : (Build.VERSION.SDK_INT >= 29 ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) : MediaStore.Images.Media.EXTERNAL_CONTENT_URI);

        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
        values.put(MediaStore.MediaColumns.MIME_TYPE, mime != null && !mime.isEmpty() ? mime : (isVideo ? "video/mp4" : "image/jpeg"));
        if (Build.VERSION.SDK_INT >= 29) {
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, (isVideo ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_PICTURES) + "/Local Connect");
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        }

        ContentResolver resolver = getContentResolver();
        Uri itemUri = resolver.insert(collection, values);
        if (itemUri == null) throw new IllegalStateException("Could not create gallery entry");

        try (OutputStream out = resolver.openOutputStream(itemUri)) {
            if (out == null) throw new IllegalStateException("Could not open gallery output stream");
            byte[] buf = new byte[65536];
            int read;
            while ((read = in.read(buf)) != -1) {
                out.write(buf, 0, read);
            }
        } catch (Exception e) {
            resolver.delete(itemUri, null, null);
            throw e;
        }

        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(itemUri, done, null, null);
        }

        prefs.edit().putString(key, itemUri.toString()).apply();
        return "saved";
    }

    private void saveStreamToDownloads(InputStream in, String filename, String mime) throws Exception {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime != null && !mime.isEmpty() ? mime : "application/octet-stream");
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Local Connect");
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            ContentResolver resolver = getContentResolver();
            Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IllegalStateException("Could not create download entry");
            try (OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IllegalStateException("Could not open download stream");
                byte[] buf = new byte[65536];
                int read;
                while ((read = in.read(buf)) != -1) out.write(buf, 0, read);
            } catch (Exception e) {
                resolver.delete(uri, null, null);
                throw e;
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
        } else {
            File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Local Connect");
            dir.mkdirs();
            File outFile = new File(dir, filename);
            try (OutputStream out = new java.io.FileOutputStream(outFile)) {
                byte[] buf = new byte[65536];
                int read;
                while ((read = in.read(buf)) != -1) out.write(buf, 0, read);
            }
        }
    }

    private void emitGalleryCallback(String reqId, String status, String error) {
        String payload = JSONObject.quote(status) + ", " + JSONObject.quote(error == null ? "" : error);
        String js = "window.__ltGalleryCallback && window.__ltGalleryCallback(" + JSONObject.quote(reqId) + ", " + payload + ");";
        runOnUiThread(() -> webView.evaluateJavascript(js, null));
    }

    private void emitPcUploadProgress(String reqId, String filename, long loaded, long total) {
        String js = "window.__ltPcUploadProgress && window.__ltPcUploadProgress("
                + JSONObject.quote(reqId) + "," + JSONObject.quote(filename) + "," + loaded + "," + total + ");";
        runOnUiThread(() -> { if (webView != null) webView.evaluateJavascript(js, null); });
    }

    private void emitPcUploadDone(String reqId, int count, String error) {
        String js = "window.__ltPcUploadDone && window.__ltPcUploadDone("
                + JSONObject.quote(reqId) + "," + count + "," + JSONObject.quote(error == null ? "" : error) + ");";
        runOnUiThread(() -> { if (webView != null) webView.evaluateJavascript(js, null); });
    }

    private void streamUrisToPc(String reqId, String targetDir, java.util.List<Uri> uris) {
        pcUploadCancelled = false;
        ioPool.execute(() -> {
            String origin = NativeHost.current(MainActivity.this, "");
            if (origin == null || origin.isEmpty()) {
                emitPcUploadDone(reqId, 0, "Not connected to host laptop");
                return;
            }
            ContentResolver resolver = getContentResolver();
            int uploaded = 0;
            String lastError = "";
            for (Uri uri : uris) {
                if (pcUploadCancelled) break;
                String name = "file";
                long total = -1;
                try (Cursor info = resolver.query(uri, new String[]{
                        android.provider.OpenableColumns.DISPLAY_NAME,
                        android.provider.OpenableColumns.SIZE}, null, null, null)) {
                    if (info != null && info.moveToFirst()) {
                        if (!info.isNull(0)) name = info.getString(0);
                        if (!info.isNull(1)) total = info.getLong(1);
                    }
                } catch (Exception ignored) {}
                String url = origin + "/api/pc/fs/upload?dir=" + Uri.encode(targetDir)
                        + "&filename=" + Uri.encode(name) + "&conflict=rename";
                HttpURLConnection conn = null;
                try (InputStream in = resolver.openInputStream(uri)) {
                    if (in == null) throw new IllegalStateException("Could not open selected file");
                    String cookie = CookieManager.getInstance().getCookie(url);
                    conn = openLocalConnection(url, cookie);
                    conn.setRequestMethod("PUT");
                    conn.setRequestProperty("Origin", APP_ORIGIN);
                    conn.setRequestProperty("Content-Type", "application/octet-stream");
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(120000);
                    conn.setDoOutput(true);
                    if (total >= 0) conn.setFixedLengthStreamingMode(total);
                    else conn.setChunkedStreamingMode(65536);

                    long sent = 0;
                    long lastEmit = 0;
                    byte[] buf = new byte[65536];
                    try (OutputStream out = conn.getOutputStream()) {
                        int read;
                        while ((read = in.read(buf)) != -1) {
                            if (pcUploadCancelled) throw new java.io.IOException("Cancelled");
                            out.write(buf, 0, read);
                            sent += read;
                            long now = android.os.SystemClock.elapsedRealtime();
                            if (now - lastEmit >= 120) {
                                lastEmit = now;
                                emitPcUploadProgress(reqId, name, sent, Math.max(total, sent));
                            }
                        }
                    }
                    int code = conn.getResponseCode();
                    if (code >= 200 && code < 300) {
                        uploaded++;
                        emitPcUploadProgress(reqId, name, sent, Math.max(total, sent));
                    } else {
                        lastError = "Upload failed (HTTP " + code + ")";
                    }
                } catch (Exception e) {
                    if (!pcUploadCancelled) {
                        lastError = e.getMessage() == null ? "Upload failed" : e.getMessage();
                    }
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
            emitPcUploadDone(reqId, uploaded, pcUploadCancelled ? "" : lastError);
        });
    }

    private void emitUpdateResult(String message) {
        String script = "window.dispatchEvent(new CustomEvent('lt:apk-update', {detail: " +
            JSONObject.quote(message) + "}))";
        webView.evaluateJavascript(script, null);
    }

    static HttpURLConnection openLocalConnection(String rawUrl, String cookie) throws Exception {
        return NativeHost.connect(rawUrl, cookie);
    }

    private void emitRouteChange(NativeHost.RouteResult result) {
        try {
            JSONObject detail = new JSONObject();
            detail.put("origin", result != null ? result.origin : NativeHost.current(this, ""));
            detail.put("route", result != null ? result.route : "offline");
            detail.put("rttMs", result != null ? result.rttMs : -1);
            String js = "window.dispatchEvent(new CustomEvent('lt:route-change',{detail:" + detail.toString() + "}))";
            runOnUiThread(() -> {
                if (webView != null) webView.evaluateJavascript(js, null);
            });
        } catch (Exception ignored) {}
    }

    private void triggerNetworkRace(boolean force) {
        long now = android.os.SystemClock.elapsedRealtime();
        long prev = lastNetworkRace.get();
        if (!force && now - prev < 350L) return;
        lastNetworkRace.set(now);
        network.execute(() -> {
            NativeHost.RouteResult result = NativeHost.raceRoutes(MainActivity.this, force);
            emitRouteChange(result);
            if (result != null && TransferService.hasWork(MainActivity.this)) {
                TransferService.start(MainActivity.this, result.origin, false);
            }
        });
    }

    private String transportSignature() {
        try {
            ConnectivityManager cm = getSystemService(ConnectivityManager.class);
            if (cm == null) return "none";
            boolean wifi = false;
            boolean cell = false;
            boolean vpn = false;
            Network[] all = cm.getAllNetworks();
            if (all != null) {
                for (Network net : all) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps == null) continue;
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) vpn = true;
                    else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) wifi = true;
                    else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) cell = true;
                }
            }
            return (wifi ? "W" : "-") + (cell ? "C" : "-") + (vpn ? "V" : "-");
        } catch (Exception ignored) {
            return "unknown";
        }
    }

    private void registerNetworkResume() {
        try {
            ConnectivityManager cm = getSystemService(ConnectivityManager.class);
            if (cm == null) return;
            lastTransportKey = transportSignature();
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    lastTransportKey = transportSignature();
                    triggerNetworkRace(true);
                }

                @Override
                public void onLost(Network network) {
                    lastTransportKey = transportSignature();
                    triggerNetworkRace(true);
                }

                @Override
                public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                    String next = transportSignature();
                    String prev = lastTransportKey;
                    if (!next.equals(prev)) {
                        lastTransportKey = next;
                        triggerNetworkRace(true);
                    } else if ("offline".equals(NativeHost.activeRoute())
                            || ("remote".equals(NativeHost.activeRoute()) && next.startsWith("W"))) {
                        triggerNetworkRace(false);
                    }
                }
            };
            NetworkRequest req = new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();
            cm.registerNetworkCallback(req, networkCallback);

            // Also track default network handoffs (fires earlier on Android 12-16 when Wi-Fi toggles off!).
            defaultNetworkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    lastTransportKey = transportSignature();
                    triggerNetworkRace(true);
                }

                @Override
                public void onLost(Network network) {
                    lastTransportKey = transportSignature();
                    triggerNetworkRace(true);
                }
            };
            cm.registerDefaultNetworkCallback(defaultNetworkCallback);
        } catch (Exception ignored) {}
    }

    private void trimPreviewCacheIfNeeded() {
        long now = System.currentTimeMillis();
        long prev = lastPreviewTrim.get();
        if (now - prev < 60_000L || !lastPreviewTrim.compareAndSet(prev, now)) return;
        ioPool.execute(() -> {
            File dir = new File(getCacheDir(), "previews_v2");
            File[] files = dir.listFiles((d, name) -> name.endsWith(".webp"));
            if (files == null) return;
            long total = 0;
            for (File f : files) total += f.length();
            if (total <= MAX_PREVIEW_CACHE_BYTES) return;
            java.util.Arrays.sort(files, java.util.Comparator.comparingLong(File::lastModified));
            for (File f : files) {
                if (total <= MAX_PREVIEW_CACHE_BYTES * 0.8) break;
                long len = f.length();
                if (f.delete()) total -= len;
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!NativeHost.pin().isEmpty()) {
            triggerNetworkRace(false);
        }
        if (TransferService.hasWork(this)) {
            String origin = NativeHost.current(this, "");
            if (origin != null && !origin.isEmpty()) TransferService.start(this, origin, false);
        }
    }

    @Override
    protected void onDestroy() {
        TransferService.onQueueChange = null;
        TransferService.onJobFinished = null;
        TransferService.onJobMessage = null;
        NativeHost.onRouteUpgrade = null;
        if (networkCallback != null) {
            try {
                ConnectivityManager cm = getSystemService(ConnectivityManager.class);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {}
            networkCallback = null;
        }
        if (defaultNetworkCallback != null) {
            try {
                ConnectivityManager cm = getSystemService(ConnectivityManager.class);
                if (cm != null) cm.unregisterNetworkCallback(defaultNetworkCallback);
            } catch (Exception ignored) {}
            defaultNetworkCallback = null;
        }
        ioPool.shutdownNow();
        network.shutdownNow();
        super.onDestroy();
    }

    private static String extractOrigin(String rawUrl) {
        try {
            URL u = new URL(rawUrl);
            int port = u.getPort();
            return u.getProtocol() + "://" + u.getHost() + (port > 0 ? ":" + port : "");
        } catch (Exception e) {
            return null;
        }
    }

    static boolean isPrivateLanUrl(String rawUrl) {
        return NativeHost.isAllowedHostUrl(rawUrl);
    }

    private class HostBridge {
        @JavascriptInterface
        public void setActiveThread(String threadId) {
            if (TransferService.validId(threadId)) activeThreadId = threadId;
        }

        @JavascriptInterface
        public String verifiedOrigin() {
            return NativeHost.current(MainActivity.this, "");
        }

        @JavascriptInterface
        public String lanOrigin() {
            return NativeHost.lanOrigin();
        }

        @JavascriptInterface
        public String remoteOrigin() {
            return NativeHost.remoteOrigin();
        }

        @JavascriptInterface
        public String directLanOrigin() {
            return NativeHost.directLanOrigin();
        }

        @JavascriptInterface
        public String connectionMode() {
            return NativeHost.connectionMode();
        }

        @JavascriptInterface
        public void setConnectionMode(String mode) {
            NativeHost.setConnectionMode(MainActivity.this, mode);
            triggerNetworkRace(true);
        }

        @JavascriptInterface
        public boolean setDirectLanOrigin(String origin) {
            boolean ok = NativeHost.setDirectLanOrigin(MainActivity.this, origin);
            if (ok) {
                NativeHost.setConnectionMode(MainActivity.this, "lan");
                triggerNetworkRace(true);
            }
            return ok;
        }

        @JavascriptInterface
        public void detectLanHost() {
            network.execute(() -> {
                String found = NativeHost.discover(MainActivity.this, NativeHost.directLanOrigin());
                if (found != null && !found.isEmpty()) {
                    NativeHost.setDirectLanOrigin(MainActivity.this, found);
                    NativeHost.setConnectionMode(MainActivity.this, "lan");
                    NativeHost.RouteResult result = NativeHost.raceRoutes(MainActivity.this, true);
                    emitRouteChange(result);
                    runOnUiThread(() -> webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('lt:lan-detected',{detail:" + JSONObject.quote(found) + "}))",
                        null
                    ));
                } else {
                    runOnUiThread(() -> webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('lt:lan-detected',{detail:''}))",
                        null
                    ));
                }
            });
        }

        @JavascriptInterface
        public String activeRoute() {
            return NativeHost.activeRoute();
        }

        @JavascriptInterface
        public int routeRttMs() {
            return NativeHost.lastRttMs();
        }

        @JavascriptInterface
        public String bearerToken() {
            return NativeHost.bearerToken();
        }

        @JavascriptInterface
        public void setBearerToken(String token) {
            NativeHost.setBearerToken(token);
        }

        @JavascriptInterface
        public void clearAuth() {
            NativeHost.clearAuth();
        }

        @JavascriptInterface
        public void setPairing(String origin, String pin) {
            NativeHost.pair(origin, pin);
        }

        @JavascriptInterface
        public void setPairingExtended(String lanUrl, String remoteUrl, String pin, String discoveryKey, String serverId, String pairToken) {
            NativeHost.pairExtended(lanUrl, remoteUrl, pin, discoveryKey, serverId, pairToken);
        }

        @JavascriptInterface
        public void raceRoute() {
            triggerNetworkRace(true);
        }

        @JavascriptInterface
        public void tryHostAddress(String origin) {
            network.execute(() -> {
                boolean verified = NativeHost.moveTo(MainActivity.this, origin);
                String script = "window.dispatchEvent(new CustomEvent('lt:manual-host',{detail:" + verified + "}))";
                runOnUiThread(() -> webView.evaluateJavascript(script, null));
                if (verified) {
                    emitRouteChange(new NativeHost.RouteResult(
                        NativeHost.current(MainActivity.this, origin),
                        NativeHost.activeRoute(),
                        NativeHost.lastRttMs()
                    ));
                }
            });
        }

        @JavascriptInterface
        public void discoverHost(String origin) {
            network.execute(() -> {
                NativeHost.RouteResult raced = NativeHost.raceRoutes(MainActivity.this, true);
                if (raced != null) {
                    emitRouteChange(raced);
                    if (!raced.origin.equals(origin)) {
                        runOnUiThread(() -> webView.evaluateJavascript("window.dispatchEvent(new Event('lt:rediscovered'))", null));
                    }
                    return;
                }
                String found = NativeHost.discover(MainActivity.this, origin);
                if (found != null && !found.equals(origin)) {
                    emitRouteChange(new NativeHost.RouteResult(found, "lan", NativeHost.lastRttMs()));
                    runOnUiThread(() -> webView.evaluateJavascript("window.dispatchEvent(new Event('lt:rediscovered'))", null));
                } else {
                    emitRouteChange(null);
                }
            });
        }

        @JavascriptInterface
        public boolean stageChunk(String id, long offset, int size, String chunk) {
            return TransferService.stageChunk(MainActivity.this, id, offset, size, chunk);
        }

        @JavascriptInterface
        public boolean stageFile(String origin, String file) {
            try {
                boolean accepted = TransferService.importFile(MainActivity.this, origin, new JSONObject(file));
                if (accepted) runOnUiThread(MainActivity.this::enableTransferNotices);
                return accepted;
            } catch (Exception ignored) { return false; }
        }

        @JavascriptInterface
        public void discardStage(String id) {
            TransferService.discardStage(MainActivity.this, id);
        }

        @JavascriptInterface
        public void enqueueTransfer(String origin, String raw) {
            try {
                TransferService.enqueue(MainActivity.this, origin, new JSONArray(raw));
                runOnUiThread(MainActivity.this::enableTransferNotices);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String transferQueue() {
            return TransferService.list(MainActivity.this).toString();
        }

        @JavascriptInterface
        public void transferAction(String origin, String id, String action) {
            TransferService.action(MainActivity.this, origin, id, action);
        }

        @JavascriptInterface
        public void transferActive(String origin) {
            TransferService.start(MainActivity.this, origin, false);
        }

        @JavascriptInterface
        public String consumeOpenMessage() {
            String id = pendingOpenMessage;
            pendingOpenMessage = null;
            return id;
        }

        @JavascriptInterface
        public void notifyArrival(String id, String title) {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) return;
            android.app.NotificationManager manager = getSystemService(android.app.NotificationManager.class);
            String channel = "incoming-files";
            if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(
                new android.app.NotificationChannel(channel, "Incoming files", android.app.NotificationManager.IMPORTANCE_DEFAULT));
            Intent intent = new Intent(MainActivity.this, MainActivity.class).putExtra("open_message", id);
            android.app.PendingIntent open = android.app.PendingIntent.getActivity(MainActivity.this, id.hashCode(), intent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
            android.app.Notification.Builder notice = Build.VERSION.SDK_INT >= 26
                ? new android.app.Notification.Builder(MainActivity.this, channel) : new android.app.Notification.Builder(MainActivity.this);
            manager.notify(id.hashCode(), notice.setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("File received").setContentText(title).setContentIntent(open).setAutoCancel(true).build());
        }

        private void emitSpeedProgress(String id, String label) {
            String js = "window.__ltSpeedProgress && window.__ltSpeedProgress(" + JSONObject.quote(id)
                + "," + JSONObject.quote(label) + ")";
            runOnUiThread(() -> webView.evaluateJavascript(js, null));
        }

        @JavascriptInterface
        public void speedTest(String origin, String id, boolean cancel) {
            if (cancel) {
                cancelledSpeed.add(id);
                HttpURLConnection active = speedRequests.remove(id);
                if (active != null) active.disconnect();
                return;
            }
            network.execute(() -> {
                String error = "";
                double upload = 0;
                double download = 0;
                try {
                    String base = (origin != null && !origin.isEmpty()) ? origin.replaceAll("/+$", "") : NativeHost.current(MainActivity.this, "");
                    if (base.isEmpty()) throw new SpeedFailure("Pair with your laptop to run the speed test.");
                    emitSpeedProgress(id, "Measuring upload…");
                    upload = speedDirection(base, id, true);
                    emitSpeedProgress(id, "Measuring download…");
                    download = speedDirection(base, id, false);
                } catch (SpeedFailure failure) {
                    error = failure.getMessage();
                } catch (Exception failure) {
                    error = "The speed test could not finish. Check the connection and try again.";
                } finally {
                    if (!cancelledSpeed.remove(id)) {
                        String js = "window.__ltSpeedTest && window.__ltSpeedTest(" + JSONObject.quote(id)
                            + "," + upload + "," + download + "," + JSONObject.quote(error) + ")";
                        runOnUiThread(() -> webView.evaluateJavascript(js, null));
                    }
                }
            });
        }

        private double speedDirection(String origin, String id, boolean upload) throws Exception {
            if (cancelledSpeed.contains(id)) throw new java.io.IOException("Cancelled");
            String url = origin + "/api/speed/" + (upload ? "upload" : "download");
            HttpURLConnection link = openLocalConnection(url, CookieManager.getInstance().getCookie(url));
            link.setConnectTimeout(5000);
            link.setReadTimeout(60000);
            speedRequests.put(id, link);
            byte[] block = new byte[256 * 1024];
            int limit = 32 * 1024 * 1024;
            long started = System.nanoTime();
            try {
                if (upload) {
                    link.setRequestMethod("POST");
                    link.setRequestProperty("Origin", APP_ORIGIN);
                    link.setDoOutput(true);
                    link.setFixedLengthStreamingMode(limit);
                    try (OutputStream out = link.getOutputStream()) {
                        for (int written = 0; written < limit; written += block.length) {
                            if (cancelledSpeed.contains(id)) throw new java.io.IOException("Cancelled");
                            out.write(block);
                        }
                    }
                }
                int status = link.getResponseCode();
                if (status == 401) throw new SpeedFailure("Pair this device to run the speed test.");
                if (status != 200) throw new SpeedFailure("The speed test could not finish (HTTP " + status + ").");
                if (upload) {
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    try (InputStream in = link.getInputStream()) {
                        byte[] buf = new byte[1024];
                        for (int read; (read = in.read(buf)) != -1;) bos.write(buf, 0, read);
                    }
                    if (new JSONObject(bos.toString("UTF-8")).optInt("bytes", -1) != limit) {
                        throw new SpeedFailure("The upload test could not finish.");
                    }
                } else {
                    long bytes = 0;
                    try (InputStream in = link.getInputStream()) {
                        for (int read; (read = in.read(block)) != -1;) {
                            if (cancelledSpeed.contains(id)) throw new java.io.IOException("Cancelled");
                            bytes += read;
                        }
                    }
                    if (bytes != limit) throw new SpeedFailure("The download test ended early.");
                }
                return limit * 1000.0 / Math.max(1, System.nanoTime() - started);
            } finally {
                speedRequests.remove(id);
                link.disconnect();
            }
        }

        @JavascriptInterface
        public long installedAppVersion() {
            return updater.installedVersion();
        }

        @JavascriptInterface
        public void installAppUpdate(String origin, int versionCode, int size) {
            runOnUiThread(() -> {
                if (!APP_ORIGIN.equals(extractOrigin(webView.getUrl()))) return;
                if (origin == null || !origin.equals(extractOrigin(origin)) || !origin.startsWith("https://")) {
                    emitUpdateResult("Connect to your paired laptop to install the update.");
                    return;
                }
                String url = origin + "/api/android/update/" + versionCode + "/local-transfer.apk";
                String cookie = CookieManager.getInstance().getCookie(url);
                String bearer = NativeHost.bearerToken();
                if ((cookie == null || cookie.isEmpty()) && bearer.isEmpty()) {
                    emitUpdateResult("Pair this device to install the update.");
                    return;
                }
                updater.download(url, cookie, versionCode, size, MainActivity.this::emitUpdateResult);
            });
        }

        @JavascriptInterface
        public void saveToGallery(String reqId, String fullOrRelativeUrl, String filename, String mime, String sha256) {
            String saved = NativeHost.current(MainActivity.this, "");
            String fullUrl = fullOrRelativeUrl.startsWith("http") ? fullOrRelativeUrl : saved + fullOrRelativeUrl;
            String cookie = CookieManager.getInstance().getCookie(fullUrl);
            ioPool.execute(() -> {
                try {
                    String existing = prefs.getString(KEY_GALLERY_PREFIX + sha256, null);
                    if (isUriAliveInMediaStore(existing)) {
                        emitGalleryCallback(reqId, "already_saved", "");
                        return;
                    }
                    HttpURLConnection conn = openLocalConnection(fullUrl, cookie);
                    if (conn.getResponseCode() != 200) {
                        conn.disconnect();
                        emitGalleryCallback(reqId, "error", "Could not download file from host");
                        return;
                    }
                    try (InputStream in = conn.getInputStream()) {
                        String status = saveStreamToGallery(in, filename, mime, sha256);
                        emitGalleryCallback(reqId, status, "");
                    } finally {
                        conn.disconnect();
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public void saveToGalleryBase64(String reqId, String base64Data, String filename, String mime, String sha256) {
            ioPool.execute(() -> {
                try {
                    String existing = prefs.getString(KEY_GALLERY_PREFIX + sha256, null);
                    if (isUriAliveInMediaStore(existing)) {
                        emitGalleryCallback(reqId, "already_saved", "");
                        return;
                    }
                    byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                    try (InputStream in = new ByteArrayInputStream(bytes)) {
                        String status = saveStreamToGallery(in, filename, mime, sha256);
                        emitGalleryCallback(reqId, status, "");
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public void saveToDownloads(String reqId, String fullOrRelativeUrl, String filename, String mime) {
            String saved = NativeHost.current(MainActivity.this, "");
            String fullUrl = fullOrRelativeUrl.startsWith("http") ? fullOrRelativeUrl : saved + fullOrRelativeUrl;
            String cookie = CookieManager.getInstance().getCookie(fullUrl);
            ioPool.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    conn = openLocalConnection(fullUrl, cookie);
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(120000);
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        emitGalleryCallback(reqId, "error", "Could not download file (HTTP " + code + ")");
                        return;
                    }
                    try (InputStream in = conn.getInputStream()) {
                        saveStreamToDownloads(in, filename, mime);
                        emitGalleryCallback(reqId, "saved", "");
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage() == null ? "Download failed" : e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }

        @JavascriptInterface
        public void saveToDownloadsBase64(String reqId, String base64Data, String filename, String mime) {
            ioPool.execute(() -> {
                try {
                    byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                    try (InputStream in = new ByteArrayInputStream(bytes)) {
                        saveStreamToDownloads(in, filename, mime);
                        emitGalleryCallback(reqId, "saved", "");
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage());
                }
            });
        }

        private File writeSharedFromStream(InputStream in, String filename) throws Exception {
            File outFile = SharedFileProvider.targetFile(MainActivity.this, filename);
            File tmpFile = new File(outFile.getParentFile(), outFile.getName() + "." + Thread.currentThread().getId() + ".tmp");
            try (OutputStream out = new java.io.FileOutputStream(tmpFile)) {
                byte[] buf = new byte[65536];
                int read;
                while ((read = in.read(buf)) != -1) out.write(buf, 0, read);
            } catch (Exception e) {
                tmpFile.delete();
                throw e;
            }
            if (outFile.exists()) outFile.delete();
            if (!tmpFile.renameTo(outFile)) {
                try (InputStream copyIn = new java.io.FileInputStream(tmpFile);
                     OutputStream copyOut = new java.io.FileOutputStream(outFile)) {
                    byte[] buf = new byte[65536];
                    int read;
                    while ((read = copyIn.read(buf)) != -1) copyOut.write(buf, 0, read);
                } finally {
                    tmpFile.delete();
                }
            }
            outFile.setLastModified(System.currentTimeMillis());
            SharedFileProvider.pruneCache(MainActivity.this, outFile);
            return outFile;
        }

        private String resolveOpenMime(String filename, String providedMime) {
            if (providedMime != null && !providedMime.isEmpty()
                    && !"inode/directory".equalsIgnoreCase(providedMime)
                    && !"application/octet-stream".equalsIgnoreCase(providedMime)) {
                return providedMime;
            }
            String lower = filename == null ? "" : filename.toLowerCase(java.util.Locale.ROOT);
            int dot = lower.lastIndexOf('.');
            if (dot >= 0 && dot < lower.length() - 1) {
                String ext = lower.substring(dot + 1);
                String mapped = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (mapped != null && !mapped.isEmpty()) return mapped;
                switch (ext) {
                    case "md":
                    case "markdown":
                    case "log":
                    case "ini":
                    case "yaml":
                    case "yml":
                    case "toml":
                    case "py":
                    case "ts":
                    case "tsx":
                    case "js":
                    case "jsx":
                    case "sql":
                    case "sh":
                    case "ps1":
                        return "text/plain";
                    case "json":
                        return "application/json";
                    case "pdf":
                        return "application/pdf";
                    case "mkv":
                        return "video/x-matroska";
                    case "mov":
                        return "video/quicktime";
                    case "flac":
                        return "audio/flac";
                    case "zip":
                        return "application/zip";
                    case "7z":
                        return "application/x-7z-compressed";
                    case "rar":
                        return "application/vnd.rar";
                    default:
                        break;
                }
            }
            String guessed = java.net.URLConnection.guessContentTypeFromName(filename);
            if (guessed != null && !guessed.isEmpty()) return guessed;
            return (providedMime != null && !providedMime.isEmpty() && !"inode/directory".equalsIgnoreCase(providedMime))
                    ? providedMime : "application/octet-stream";
        }

        private void launchFileChooser(String reqId, File file, String filename, String mime, boolean share) {
            String safeMime = resolveOpenMime(filename, mime);
            Uri contentUri = SharedFileProvider.uriForFile(MainActivity.this, file, safeMime);
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(share ? Intent.ACTION_SEND : Intent.ACTION_VIEW);
                    ClipData clip = ClipData.newRawUri(filename, contentUri);
                    if (share) {
                        intent.setType(safeMime);
                        intent.putExtra(Intent.EXTRA_STREAM, contentUri);
                        intent.putExtra(Intent.EXTRA_TITLE, filename);
                    } else {
                        intent.setDataAndType(contentUri, safeMime);
                    }
                    intent.setClipData(clip);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                    Intent chooser = Intent.createChooser(intent, share ? "Share with" : "Open with");
                    chooser.setClipData(clip);
                    chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(chooser);
                    emitGalleryCallback(reqId, "saved", "");
                } catch (android.content.ActivityNotFoundException e) {
                    emitGalleryCallback(reqId, "error", "No app installed to open this file");
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage() == null ? "Could not open file" : e.getMessage());
                }
            });
        }

        private void handleRemoteFileAction(String reqId, String fullOrRelativeUrl, String filename, String mime, boolean share) {
            String saved = NativeHost.current(MainActivity.this, "");
            String fullUrl = fullOrRelativeUrl.startsWith("http") ? fullOrRelativeUrl : saved + fullOrRelativeUrl;
            String cookie = CookieManager.getInstance().getCookie(fullUrl);
            ioPool.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    conn = openLocalConnection(fullUrl, cookie);
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(120000);
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        emitGalleryCallback(reqId, "error", "Could not download file (HTTP " + code + ")");
                        return;
                    }
                    String ct = conn.getContentType();
                    String respMime = ct != null ? ct.split(";")[0].trim() : "";
                    String effectiveMime = (mime != null && !mime.isEmpty() && !"application/octet-stream".equalsIgnoreCase(mime))
                            ? mime : respMime;
                    try (InputStream in = conn.getInputStream()) {
                        File file = writeSharedFromStream(in, filename);
                        launchFileChooser(reqId, file, filename, effectiveMime, share);
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage() == null ? "Transfer failed" : e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }

        private void handleBase64FileAction(String reqId, String base64Data, String filename, String mime, boolean share) {
            ioPool.execute(() -> {
                try {
                    byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                    try (InputStream in = new ByteArrayInputStream(bytes)) {
                        File file = writeSharedFromStream(in, filename);
                        launchFileChooser(reqId, file, filename, mime, share);
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage());
                }
            });
        }

        @JavascriptInterface
        public void openFile(String reqId, String fullOrRelativeUrl, String filename, String mime) {
            handleRemoteFileAction(reqId, fullOrRelativeUrl, filename, mime, false);
        }

        @JavascriptInterface
        public void openFileBase64(String reqId, String base64Data, String filename, String mime) {
            handleBase64FileAction(reqId, base64Data, filename, mime, false);
        }

        @JavascriptInterface
        public void sharePostUrl(String reqId, String fullOrRelativeUrl, String jsonBody, String filename, String mime) {
            String saved = NativeHost.current(MainActivity.this, "");
            String fullUrl = fullOrRelativeUrl.startsWith("http") ? fullOrRelativeUrl : saved + fullOrRelativeUrl;
            String cookie = CookieManager.getInstance().getCookie(fullUrl);
            ioPool.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    conn = openLocalConnection(fullUrl, cookie);
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("Origin", APP_ORIGIN);
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(120000);
                    conn.setDoOutput(true);
                    byte[] outBytes = jsonBody.getBytes("UTF-8");
                    try (OutputStream out = conn.getOutputStream()) {
                        out.write(outBytes);
                    }
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        emitGalleryCallback(reqId, "error", "Could not prepare archive (HTTP " + code + ")");
                        return;
                    }
                    try (InputStream in = conn.getInputStream()) {
                        File file = writeSharedFromStream(in, filename);
                        launchFileChooser(reqId, file, filename, mime, true);
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage() == null ? "Share failed" : e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }

        @JavascriptInterface
        public void savePostUrlToDownloads(String reqId, String fullOrRelativeUrl, String jsonBody, String filename, String mime) {
            String saved = NativeHost.current(MainActivity.this, "");
            String fullUrl = fullOrRelativeUrl.startsWith("http") ? fullOrRelativeUrl : saved + fullOrRelativeUrl;
            String cookie = CookieManager.getInstance().getCookie(fullUrl);
            ioPool.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    conn = openLocalConnection(fullUrl, cookie);
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("Origin", APP_ORIGIN);
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(120000);
                    conn.setDoOutput(true);
                    byte[] outBytes = jsonBody.getBytes("UTF-8");
                    try (OutputStream out = conn.getOutputStream()) {
                        out.write(outBytes);
                    }
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        emitGalleryCallback(reqId, "error", "Could not prepare archive (HTTP " + code + ")");
                        return;
                    }
                    try (InputStream in = conn.getInputStream()) {
                        saveStreamToDownloads(in, filename, mime);
                        emitGalleryCallback(reqId, "saved", "");
                    }
                } catch (Exception e) {
                    emitGalleryCallback(reqId, "error", e.getMessage() == null ? "Download failed" : e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }

        @JavascriptInterface
        public void shareFile(String reqId, String fullOrRelativeUrl, String filename, String mime) {
            handleRemoteFileAction(reqId, fullOrRelativeUrl, filename, mime, true);
        }

        @JavascriptInterface
        public void shareFileBase64(String reqId, String base64Data, String filename, String mime) {
            handleBase64FileAction(reqId, base64Data, filename, mime, true);
        }

        @JavascriptInterface
        public String consumePendingShare() {
            String data = pendingShareJson;
            pendingShareJson = null;
            return data == null ? "" : data;
        }

        @JavascriptInterface
        public void pickAndUploadToPc(String reqId, String targetDir) {
            runOnUiThread(() -> {
                pendingPcUploadReqId = reqId;
                pendingPcUploadDir = targetDir;
                try {
                    Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivityForResult(Intent.createChooser(intent, "Upload to PC"), PC_UPLOAD_REQ);
                } catch (Exception e) {
                    pendingPcUploadReqId = null;
                    pendingPcUploadDir = null;
                    emitPcUploadDone(reqId, 0, "Could not open file picker");
                }
            });
        }

        @JavascriptInterface
        public void cancelPcUpload() {
            pcUploadCancelled = true;
        }

        @JavascriptInterface
        public String readClipboardText() {
            try {
                android.content.ClipboardManager cm = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (cm == null || !cm.hasPrimaryClip()) return "";
                ClipData clip = cm.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) return "";
                CharSequence cs = clip.getItemAt(0).coerceToText(MainActivity.this);
                return cs == null ? "" : cs.toString();
            } catch (Exception ignored) {
                return "";
            }
        }

        @JavascriptInterface
        public void shareText(String text) {
            if (text == null || text.isEmpty()) return;
            runOnUiThread(() -> {
                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType("text/plain");
                intent.putExtra(Intent.EXTRA_TEXT, text);
                startActivity(Intent.createChooser(intent, "Share text"));
            });
        }

        @JavascriptInterface
        public void listRecentMedia(String reqId, int limit) {
            runOnUiThread(() -> requestStoragePermissions());
            ioPool.execute(() -> {
                JSONArray items = new JSONArray();
                try {
                    Uri collection = Build.VERSION.SDK_INT >= 29
                            ? MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
                            : MediaStore.Files.getContentUri("external");
                    String[] projection = {
                            MediaStore.Files.FileColumns._ID,
                            MediaStore.Files.FileColumns.DISPLAY_NAME,
                            MediaStore.Files.FileColumns.MIME_TYPE,
                            MediaStore.Files.FileColumns.SIZE,
                            MediaStore.Files.FileColumns.MEDIA_TYPE
                    };
                    String selection = MediaStore.Files.FileColumns.MEDIA_TYPE + "=? OR " + MediaStore.Files.FileColumns.MEDIA_TYPE + "=?";
                    String[] args = {
                            String.valueOf(MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE),
                            String.valueOf(MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)
                    };
                    String sort = MediaStore.Files.FileColumns.DATE_MODIFIED + " DESC";
                    ContentResolver resolver = getContentResolver();
                    try (Cursor c = resolver.query(collection, projection, selection, args, sort)) {
                        if (c != null) {
                            int idCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID);
                            int nameCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DISPLAY_NAME);
                            int mimeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MIME_TYPE);
                            int sizeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.SIZE);
                            int typeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE);
                            while (c.moveToNext() && items.length() < limit) {
                                long id = c.getLong(idCol);
                                int mediaType = c.getInt(typeCol);
                                Uri base = mediaType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO
                                        ? MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                                        : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                                Uri itemUri = Uri.withAppendedPath(base, String.valueOf(id));
                                String thumb = "";
                                if (Build.VERSION.SDK_INT >= 29) {
                                    try {
                                        Bitmap bmp = resolver.loadThumbnail(itemUri, new Size(220, 220), null);
                                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                                        bmp.compress(Bitmap.CompressFormat.JPEG, 72, bos);
                                        bmp.recycle();
                                        thumb = "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                                    } catch (Exception ignored) {
                                    }
                                }
                                JSONObject obj = new JSONObject();
                                obj.put("uri", itemUri.toString());
                                obj.put("name", c.getString(nameCol));
                                obj.put("mime", c.getString(mimeCol));
                                obj.put("size", c.getLong(sizeCol));
                                obj.put("thumb", thumb);
                                items.put(obj);
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
                String js = "window.__ltMediaCallback && window.__ltMediaCallback(" + JSONObject.quote(reqId) + ", " + JSONObject.quote(items.toString()) + ");";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            });
        }

        @JavascriptInterface
        public void listRecentDocs(String reqId, int limit) {
            runOnUiThread(() -> requestStoragePermissions());
            ioPool.execute(() -> {
                JSONArray items = new JSONArray();
                try {
                    Uri collection = Build.VERSION.SDK_INT >= 29
                            ? MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL)
                            : MediaStore.Files.getContentUri("external");
                    String[] projection = {
                            MediaStore.Files.FileColumns._ID,
                            MediaStore.Files.FileColumns.DISPLAY_NAME,
                            MediaStore.Files.FileColumns.MIME_TYPE,
                            MediaStore.Files.FileColumns.SIZE
                    };
                    String selection = MediaStore.Files.FileColumns.MEDIA_TYPE + "=? AND " + MediaStore.Files.FileColumns.SIZE + ">0";
                    String[] args = {String.valueOf(MediaStore.Files.FileColumns.MEDIA_TYPE_NONE)};
                    String sort = MediaStore.Files.FileColumns.DATE_MODIFIED + " DESC";
                    ContentResolver resolver = getContentResolver();
                    try (Cursor c = resolver.query(collection, projection, selection, args, sort)) {
                        if (c != null) {
                            int idCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID);
                            int nameCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DISPLAY_NAME);
                            int mimeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MIME_TYPE);
                            int sizeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.SIZE);
                            while (c.moveToNext() && items.length() < limit) {
                                String name = c.getString(nameCol);
                                if (name == null || name.startsWith(".")) continue;
                                long id = c.getLong(idCol);
                                Uri itemUri = Uri.withAppendedPath(collection, String.valueOf(id));
                                JSONObject obj = new JSONObject();
                                obj.put("uri", itemUri.toString());
                                obj.put("name", name);
                                obj.put("mime", c.getString(mimeCol));
                                obj.put("size", c.getLong(sizeCol));
                                items.put(obj);
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
                String js = "window.__ltMediaCallback && window.__ltMediaCallback(" + JSONObject.quote(reqId) + ", " + JSONObject.quote(items.toString()) + ");";
                runOnUiThread(() -> webView.evaluateJavascript(js, null));
            });
        }

        @JavascriptInterface
        public void apiRequest(String reqId, String fullUrl, String method, String jsonBody) {
            apiRequestWithTimeout(reqId, fullUrl, method, jsonBody, 30000);
        }

        @JavascriptInterface
        public void apiRequestWithTimeout(String reqId, String fullUrl, String method, String jsonBody, int timeoutMs) {
            network.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    String cookie = CookieManager.getInstance().getCookie(fullUrl);
                    String origin = extractOrigin(fullUrl);
                    if (origin != null) NativeHost.remember(origin);
                    conn = openLocalConnection(fullUrl, cookie);
                    if (timeoutMs > 0) {
                        conn.setConnectTimeout(Math.min(timeoutMs, 4000));
                        conn.setReadTimeout(timeoutMs);
                    }
                    conn.setRequestMethod(method);
                    conn.setRequestProperty("Origin", APP_ORIGIN);
                    if (jsonBody != null && !jsonBody.isEmpty()) {
                        conn.setDoOutput(true);
                        conn.setRequestProperty("Content-Type", "application/json");
                        byte[] outBytes = jsonBody.getBytes("UTF-8");
                        try (OutputStream out = conn.getOutputStream()) {
                            out.write(outBytes);
                        }
                    }
                    int status = conn.getResponseCode();
                    java.util.List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
                    if (setCookies != null) {
                        CookieManager cm = CookieManager.getInstance();
                        for (String sc : setCookies) cm.setCookie(fullUrl, sc);
                        cm.flush();
                    }
                    InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                    String respText = "";
                    if (stream != null) {
                        ByteArrayOutputStream bos = new ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        int r;
                        while ((r = stream.read(buf)) != -1) bos.write(buf, 0, r);
                        respText = bos.toString("UTF-8");
                    }
                    emitApiCallback(reqId, status, respText, "");
                } catch (Exception e) {
                    String msg = e.getMessage() == null ? "Network error" : e.getMessage();
                    emitApiCallback(reqId, 0, "", msg);
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }

        private void emitApiCallback(String reqId, int status, String body, String error) {
            String js = "window.__ltApiCallback && window.__ltApiCallback("
                    + JSONObject.quote(reqId) + ", " + status + ", "
                    + JSONObject.quote(body == null ? "" : body) + ", "
                    + JSONObject.quote(error == null ? "" : error) + ");";
            runOnUiThread(() -> webView.evaluateJavascript(js, null));
        }

        @JavascriptInterface
        public void readUriBase64(String reqId, String uriStr) {
            ioPool.execute(() -> {
                try (InputStream in = getContentResolver().openInputStream(Uri.parse(uriStr))) {
                    if (in == null) throw new IllegalStateException("Could not open selected file");
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[65536];
                    int read;
                    while ((read = in.read(buf)) != -1) {
                        bos.write(buf, 0, read);
                    }
                    String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                    String js = "window.__ltFileCallback && window.__ltFileCallback(" + JSONObject.quote(reqId) + ", " + JSONObject.quote(b64) + ", \"\");";
                    runOnUiThread(() -> webView.evaluateJavascript(js, null));
                } catch (Exception e) {
                    String js = "window.__ltFileCallback && window.__ltFileCallback(" + JSONObject.quote(reqId) + ", \"\", " + JSONObject.quote(e.getMessage() == null ? "Read failed" : e.getMessage()) + ");";
                    runOnUiThread(() -> webView.evaluateJavascript(js, null));
                }
            });
        }
    }

    private static class SpeedFailure extends Exception {
        SpeedFailure(String message) { super(message); }
    }
}
