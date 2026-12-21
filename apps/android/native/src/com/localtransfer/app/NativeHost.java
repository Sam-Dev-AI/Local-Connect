package com.localtransfer.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.SystemClock;
import android.util.Base64;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Collections;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

final class NativeHost {
    private static final String PREF_HOST_URL = "host_url";
    private static final String PREF_LAN_ORIGIN = "lan_origin";
    private static final String PREF_DIRECT_LAN_ORIGIN = "direct_lan_origin";
    private static final String PREF_REMOTE_ORIGIN = "remote_origin";
    private static final String PREF_CONNECTION_MODE = "connection_mode";
    private static final String PREF_HOST_PIN = "host_pin";
    private static final String PREF_HOST_ROOT = "host_root";
    private static final String PREF_SERVER_ID = "server_id";
    private static final String PREF_ACTIVE_ROUTE = "active_route";
    private static final String PREF_LAST_RTT = "last_rtt_ms";
    private static final String SECURE_BEARER = "bearer_token";
    private static final String SECURE_DISCOVERY_KEY = "discovery_key";

    private static final byte[] DISCOVERY_MAGIC = "LT2:".getBytes(StandardCharsets.US_ASCII);
    private static final int DISCOVERY_NONCE_LEN = 16;
    private static final int DISCOVERY_TAG_LEN = 16;
    private static final int DISCOVERY_PORT = 38443;

    private static final Pattern PRIVATE_IPV4 = Pattern.compile(
        "^(127\\.|10\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.)\\d{1,3}(\\.\\d{1,3}){0,2}$"
    );
    private static final Pattern TAILSCALE_IPV4 = Pattern.compile(
        "^100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.\\d{1,3}\\.\\d{1,3}$"
    );
    private static final SecureRandom RNG = new SecureRandom();
    private static final ExecutorService RACE_POOL = Executors.newCachedThreadPool();

    private static Context context;
    private static volatile SSLContext trusted;
    private static volatile String pendingPairToken = "";
    private static volatile long lastDiscovery;
    private static volatile long lastRace;
    private static final java.util.concurrent.atomic.AtomicInteger raceGen = new java.util.concurrent.atomic.AtomicInteger();
    static volatile java.util.function.Consumer<RouteResult> onRouteUpgrade;

    static final class RouteResult {
        final String origin;
        final String route;
        final int rttMs;

        RouteResult(String origin, String route, int rttMs) {
            this.origin = origin;
            this.route = route;
            this.rttMs = rttMs;
        }
    }

    static void initialize(Context owner) {
        if (owner != null) {
            context = owner.getApplicationContext();
        }
    }

    private static SharedPreferences prefs() {
        return context.getSharedPreferences("local_transfer_prefs", Context.MODE_PRIVATE);
    }

    static String pin() {
        return context == null ? "" : prefs().getString(PREF_HOST_PIN, "");
    }

    static String lanOrigin() {
        if (context == null) return "";
        String lan = prefs().getString(PREF_LAN_ORIGIN, "");
        if (!lan.isEmpty()) return lan;
        String saved = prefs().getString(PREF_HOST_URL, "");
        return (!saved.isEmpty() && !isTailscaleUrl(saved)) ? saved : "";
    }

    static String remoteOrigin() {
        return context == null ? "" : prefs().getString(PREF_REMOTE_ORIGIN, "");
    }

    static String directLanOrigin() {
        return context == null ? "" : prefs().getString(PREF_DIRECT_LAN_ORIGIN, "");
    }

    static String connectionMode() {
        if (context == null) return "auto";
        String m = prefs().getString(PREF_CONNECTION_MODE, "auto");
        if ("local".equals(m) || "global".equals(m) || "lan".equals(m)) return m;
        return "auto";
    }

    static void setConnectionMode(Context owner, String mode) {
        initialize(owner);
        String clean = "auto";
        if ("local".equals(mode) || "global".equals(mode) || "lan".equals(mode)) clean = mode;
        prefs().edit().putString(PREF_CONNECTION_MODE, clean).apply();
        raceGen.incrementAndGet();
        lastRace = 0;
    }

    static boolean setDirectLanOrigin(Context owner, String rawUrl) {
        initialize(owner);
        String clean = normalizeOrigin(rawUrl);
        if (clean.isEmpty() || !isAllowedHostUrl(clean) || isTailscaleUrl(clean)) return false;
        prefs().edit().putString(PREF_DIRECT_LAN_ORIGIN, clean).apply();
        return true;
    }

    static String serverId() {
        return context == null ? "" : prefs().getString(PREF_SERVER_ID, "");
    }

    static String activeRoute() {
        if (context == null) return "offline";
        return prefs().getString(PREF_ACTIVE_ROUTE, current(context, "").isEmpty() ? "offline" : "lan");
    }

    static int lastRttMs() {
        return context == null ? -1 : prefs().getInt(PREF_LAST_RTT, -1);
    }

    static String bearerToken() {
        return context == null ? "" : SecurePrefs.get(context, SECURE_BEARER);
    }

    static void setBearerToken(String token) {
        if (context == null) return;
        SecurePrefs.put(context, SECURE_BEARER, token == null ? "" : token.trim());
    }

    static void clearAuth() {
        if (context == null) return;
        SecurePrefs.clearAuth(context);
        prefs().edit().putString(PREF_ACTIVE_ROUTE, "offline").putInt(PREF_LAST_RTT, -1).apply();
    }

    private static byte[] discoveryKey() {
        if (context == null) return null;
        String b64 = SecurePrefs.get(context, SECURE_DISCOVERY_KEY);
        if (b64.isEmpty()) return null;
        try {
            byte[] decoded = Base64.decode(b64, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            return decoded.length >= 16 ? decoded : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    static boolean isTailscaleHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        return lower.endsWith(".ts.net") || TAILSCALE_IPV4.matcher(lower).matches();
    }

    static boolean isTailscaleUrl(String rawUrl) {
        try {
            return isTailscaleHost(new URL(rawUrl).getHost());
        } catch (Exception ignored) {
            return false;
        }
    }

    static boolean isAllowedHostUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return false;
        try {
            URL url = new URL(rawUrl);
            if (!"https".equalsIgnoreCase(url.getProtocol())) return false;
            String host = url.getHost();
            if (host == null || host.isEmpty()) return false;
            String lower = host.toLowerCase(Locale.ROOT);
            if ("localhost".equals(lower)) return true;
            if (PRIVATE_IPV4.matcher(lower).matches()) return true;
            if (isTailscaleHost(lower)) return true;
            return false;
        } catch (Exception ignored) {
            return false;
        }
    }

    static synchronized void pair(String origin, String expectedPin) {
        pairExtended(origin, "", expectedPin, "", "", "");
    }

    static synchronized void pairExtended(
            String lanUrl,
            String remoteUrl,
            String expectedPin,
            String discoveryKeyB64,
            String sid,
            String pairToken
    ) {
        if (context == null) return;
        String cleanLan = normalizeOrigin(lanUrl);
        String cleanRemote = normalizeOrigin(remoteUrl);
        if (!cleanLan.isEmpty() && !isAllowedHostUrl(cleanLan)) cleanLan = "";
        if (!cleanRemote.isEmpty() && !isAllowedHostUrl(cleanRemote)) cleanRemote = "";
        if (cleanLan.isEmpty() && cleanRemote.isEmpty()) return;

        SharedPreferences.Editor editor = prefs().edit();
        if (expectedPin != null && expectedPin.matches("[A-Za-z0-9_-]{43}")) {
            if (!expectedPin.equals(pin())) {
                trusted = null;
                editor.remove(PREF_HOST_ROOT).putString(PREF_HOST_PIN, expectedPin);
            }
        }
        if (!cleanLan.isEmpty()) {
            if (isTailscaleUrl(cleanLan)) {
                if (cleanRemote.isEmpty()) cleanRemote = cleanLan;
            } else {
                editor.putString(PREF_LAN_ORIGIN, cleanLan);
            }
        }
        if (!cleanRemote.isEmpty()) {
            editor.putString(PREF_REMOTE_ORIGIN, cleanRemote);
        }
        if (sid != null && !sid.trim().isEmpty()) {
            editor.putString(PREF_SERVER_ID, sid.trim());
        }
        if (discoveryKeyB64 != null && !discoveryKeyB64.trim().isEmpty()) {
            SecurePrefs.put(context, SECURE_DISCOVERY_KEY, discoveryKeyB64.trim());
        }
        if (pairToken != null && !pairToken.trim().isEmpty()) {
            pendingPairToken = pairToken.trim();
        }
        String primary = !cleanLan.isEmpty() ? cleanLan : cleanRemote;
        String initialRoute = isTailscaleUrl(primary) ? "remote" : "lan";
        editor.putString(PREF_HOST_URL, primary).putString(PREF_ACTIVE_ROUTE, initialRoute).apply();
    }

    static void remember(String origin) {
        String clean = normalizeOrigin(origin);
        if (pin().isEmpty() && isAllowedHostUrl(clean)) {
            SharedPreferences.Editor editor = prefs().edit().putString(PREF_HOST_URL, clean);
            if (isTailscaleUrl(clean)) editor.putString(PREF_REMOTE_ORIGIN, clean);
            else editor.putString(PREF_LAN_ORIGIN, clean);
            editor.apply();
        }
    }

    static String current(Context owner, String fallback) {
        initialize(owner);
        String saved = prefs().getString(PREF_HOST_URL, "");
        return saved.isEmpty() ? fallback : saved;
    }

    static String normalizeOrigin(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return "";
        try {
            return origin(new URL(rawUrl.trim()));
        } catch (Exception ignored) {
            return "";
        }
    }

    static String origin(URL url) {
        int port = url.getPort();
        int defaultPort = "https".equalsIgnoreCase(url.getProtocol()) ? 443 : 80;
        return url.getProtocol().toLowerCase(Locale.ROOT) + "://" + url.getHost().toLowerCase(Locale.ROOT)
                + (port > 0 && port != defaultPort ? ":" + port : "");
    }

    static void applyAuth(HttpURLConnection connection, String cookie) {
        String bearer = bearerToken();
        if (!bearer.isEmpty()) {
            connection.setRequestProperty("Authorization", "Bearer " + bearer);
        }
        if (cookie != null && !cookie.isEmpty()) {
            connection.setRequestProperty("Cookie", cookie);
        }
    }

    private static boolean isKnownHost(String candidateOrigin) {
        String clean = normalizeOrigin(candidateOrigin);
        if (clean.isEmpty()) return false;
        String lan = normalizeOrigin(lanOrigin());
        String directLan = normalizeOrigin(directLanOrigin());
        String remote = normalizeOrigin(remoteOrigin());
        String cur = normalizeOrigin(current(context, ""));
        return clean.equals(lan) || clean.equals(directLan) || clean.equals(remote) || clean.equals(cur);
    }

    static HttpURLConnection connect(String rawUrl, String cookie) throws Exception {
        URL url = new URL(rawUrl);
        if (!isAllowedHostUrl(rawUrl)) {
            throw new IOException("Use the paired HTTPS address");
        }
        String hostOrigin = origin(url);
        String expectedPin = pin();
        String bearer = bearerToken();
        boolean hasAuth = !bearer.isEmpty() || (cookie != null && !cookie.isEmpty());
        if (context != null && hasAuth && !isKnownHost(hostOrigin)) {
            throw new IOException("This address does not belong to the paired laptop");
        }
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        if (isTailscaleHost(url.getHost())) {
            // Tailscale *.ts.net certificates are issued by Let's Encrypt and trusted by Android system CAs.
        } else if (!expectedPin.isEmpty()) {
            connection.setSSLSocketFactory(contextFor(hostOrigin).getSocketFactory());
        } else {
            throw new IOException("Pair this device by scanning a fresh QR code");
        }
        applyAuth(connection, cookie);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(4000);
        connection.setReadTimeout(30000);
        return connection;
    }

    private static String certBootstrapProof(String pairToken) throws Exception {
        if (pairToken == null || pairToken.isEmpty()) return "";
        byte[] tokenHash = MessageDigest.getInstance("SHA-256")
                .digest(pairToken.getBytes(StandardCharsets.UTF_8));
        return hmacSha256Hex(tokenHash, "lt-cert");
    }

    private static synchronized SSLContext contextFor(String address) throws Exception {
        if (trusted != null) return trusted;
        String root = prefs().getString(PREF_HOST_ROOT, "");
        X509Certificate ca;
        if (root.isEmpty()) {
            String proof = certBootstrapProof(pendingPairToken);
            String certUrl = address + "/api/certificate" + (!proof.isEmpty() ? "?p=" + proof : "");
            HttpsURLConnection bootstrap = (HttpsURLConnection) new URL(certUrl).openConnection();
            bootstrap.setSSLSocketFactory(unverified().getSocketFactory());
            bootstrap.setHostnameVerifier((hostname, session) -> true);
            bootstrap.setInstanceFollowRedirects(false);
            bootstrap.setConnectTimeout(3000);
            bootstrap.setReadTimeout(3000);
            String bearer = bearerToken();
            if (!bearer.isEmpty()) {
                bootstrap.setRequestProperty("Authorization", "Bearer " + bearer);
            }
            try (InputStream body = bootstrap.getInputStream()) {
                byte[] data = new byte[16385];
                int count = 0;
                for (int read; count < data.length && (read = body.read(data, count, data.length - count)) != -1; ) {
                    count += read;
                }
                if (count == data.length) throw new IOException("The laptop certificate is too large");
                ca = readCertificate(Arrays.copyOf(data, count));
            } finally {
                bootstrap.disconnect();
            }
        } else {
            ca = readCertificate(Base64.decode(root, Base64.NO_WRAP));
        }
        String actual = Base64.encodeToString(
                MessageDigest.getInstance("SHA-256").digest(ca.getEncoded()),
                Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING
        );
        if (!MessageDigest.isEqual(actual.getBytes(StandardCharsets.US_ASCII), pin().getBytes(StandardCharsets.US_ASCII))) {
            throw new IOException("This certificate does not match your laptop. Scan a fresh QR code.");
        }
        KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
        store.load(null, null);
        store.setCertificateEntry("local-transfer", ca);
        TrustManagerFactory manager = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        manager.init(store);
        SSLContext verified = SSLContext.getInstance("TLS");
        verified.init(null, manager.getTrustManagers(), null);
        trusted = verified;
        pendingPairToken = "";
        prefs().edit().putString(PREF_HOST_ROOT, Base64.encodeToString(ca.getEncoded(), Base64.NO_WRAP)).apply();
        return verified;
    }

    private static X509Certificate readCertificate(byte[] bytes) throws Exception {
        return (X509Certificate) CertificateFactory.getInstance("X.509")
                .generateCertificate(new java.io.ByteArrayInputStream(bytes));
    }

    private static SSLContext unverified() throws Exception {
        SSLContext bootstrap = SSLContext.getInstance("TLS");
        bootstrap.init(null, new TrustManager[]{new X509TrustManager() {
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            public void checkClientTrusted(X509Certificate[] c, String a) {}
            public void checkServerTrusted(X509Certificate[] c, String a) {}
        }}, null);
        return bootstrap;
    }

    private static byte[] hmacSha256(byte[] key, byte[] message) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(message);
    }

    private static String hmacSha256Hex(byte[] key, String message) throws Exception {
        return hex(hmacSha256(key, message.getBytes(StandardCharsets.UTF_8)));
    }

    private static String hex(byte[] bytes) {
        char[] alphabet = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            out[i * 2] = alphabet[(bytes[i] & 0xFF) >> 4];
            out[i * 2 + 1] = alphabet[bytes[i] & 0x0F];
        }
        return new String(out);
    }

    private static boolean hasWifiOrEthernet(Context owner) {
        try {
            ConnectivityManager cm = owner.getSystemService(ConnectivityManager.class);
            if (cm == null) return false;
            // Inspect ALL networks, not just getActiveNetwork(), because Tailscale VPN sets
            // getActiveNetwork() to TRANSPORT_VPN which can mask the underlying Wi-Fi transport.
            Network[] all = cm.getAllNetworks();
            if (all != null) {
                for (Network net : all) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps == null) continue;
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                        return true;
                    }
                }
            }
            Network active = cm.getActiveNetwork();
            if (active != null) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                if (caps != null && (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                        || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) {
                    return true;
                }
            }
            return false;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static Network findNetwork(Context owner, int transport, boolean excludeVpn) {
        try {
            ConnectivityManager cm = owner.getSystemService(ConnectivityManager.class);
            if (cm == null) return null;
            Network[] all = cm.getAllNetworks();
            if (all == null) return null;
            for (Network net : all) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                if (caps == null) continue;
                if (excludeVpn && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
                if (caps.hasTransport(transport)) return net;
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static HttpsURLConnection openConnectionOnNetwork(URL url, Network net) throws IOException {
        if (net != null) {
            try {
                java.net.URLConnection c = net.openConnection(url);
                if (c instanceof HttpsURLConnection) return (HttpsURLConnection) c;
            } catch (Exception ignored) {}
        }
        return (HttpsURLConnection) url.openConnection();
    }

    private static RouteResult probeRoute(String candidate, String expectedRoute, int timeoutMs) {
        return probeRouteOnNetwork(candidate, expectedRoute, timeoutMs, null);
    }

    private static RouteResult probeRouteOnNetwork(String candidate, String expectedRoute, int timeoutMs, Network boundNetwork) {
        if (candidate == null || candidate.isEmpty() || !isAllowedHostUrl(candidate)) return null;
        byte[] nonceBytes = new byte[12];
        RNG.nextBytes(nonceBytes);
        String nonce = hex(nonceBytes);
        byte[] key = discoveryKey();
        String expectedSid = serverId();
        String bearer = bearerToken();
        String cookie = CookieManager.getInstance().getCookie(candidate);
        boolean canVerifyProof = key != null && !expectedSid.isEmpty() && (!bearer.isEmpty() || (cookie != null && !cookie.isEmpty()));

        long started = System.nanoTime();
        HttpsURLConnection conn = null;
        try {
            String target = canVerifyProof ? (candidate + "/api/route/probe?nonce=" + nonce) : (candidate + "/health");
            URL url = new URL(target);
            conn = openConnectionOnNetwork(url, boundNetwork);
            if (!isTailscaleUrl(candidate)) {
                if (pin().isEmpty()) return null;
                conn.setSSLSocketFactory(contextFor(candidate).getSocketFactory());
            }
            if (canVerifyProof) applyAuth(conn, cookie);
            conn.setRequestProperty("Connection", "keep-alive");
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            int code = conn.getResponseCode();
            if (code != 200) return null;
            String bodyText;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                for (int r; (r = in.read(buf)) != -1; ) bos.write(buf, 0, r);
                bodyText = bos.toString("UTF-8");
            }
            JSONObject obj = new JSONObject(bodyText);
            if (canVerifyProof) {
                if (!obj.optBoolean("ok", false)) return null;
                if (!expectedSid.equals(obj.optString("server_id", ""))) return null;
                String proof = obj.optString("proof", "");
                String route = obj.optString("route", expectedRoute);
                String expectedProof = hmacSha256Hex(key, nonce + ":" + route);
                if (!MessageDigest.isEqual(
                        proof.toLowerCase(Locale.ROOT).getBytes(StandardCharsets.US_ASCII),
                        expectedProof.getBytes(StandardCharsets.US_ASCII))) {
                    return null;
                }
                int rtt = (int) Math.max(1L, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started));
                return new RouteResult(candidate, route, rtt);
            }
            if (!"ready".equals(obj.optString("status", ""))) return null;
            int rtt = (int) Math.max(1L, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started));
            return new RouteResult(candidate, expectedRoute, rtt);
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static void persistWinner(RouteResult winner) {
        if (context == null || winner == null) return;
        SharedPreferences.Editor editor = prefs().edit()
                .putString(PREF_HOST_URL, winner.origin)
                .putString(PREF_ACTIVE_ROUTE, winner.route)
                .putInt(PREF_LAST_RTT, winner.rttMs);
        if ("lan".equals(winner.route) && !isTailscaleUrl(winner.origin)) {
            editor.putString(PREF_LAN_ORIGIN, winner.origin);
        } else if ("remote".equals(winner.route)) {
            editor.putString(PREF_REMOTE_ORIGIN, winner.origin);
        }
        editor.apply();
    }

    static RouteResult raceRoutes(Context owner, boolean forceProbe) {
        initialize(owner);
        long now = SystemClock.elapsedRealtime();
        if (!forceProbe && lastRace != 0 && now - lastRace < 400) {
            String cur = current(owner, "");
            return cur.isEmpty() ? null : new RouteResult(cur, activeRoute(), lastRttMs());
        }
        lastRace = now;
        int myGen = raceGen.incrementAndGet();

        String mode = connectionMode();
        String lan = normalizeOrigin(lanOrigin());
        String directLan = normalizeOrigin(directLanOrigin());
        String remote = normalizeOrigin(remoteOrigin());
        if (lan.isEmpty() && directLan.isEmpty() && remote.isEmpty()) {
            return null;
        }

        boolean onWifi = hasWifiOrEthernet(owner);
        Network wifiNet = findNetwork(owner, NetworkCapabilities.TRANSPORT_WIFI, true);
        if (wifiNet == null) wifiNet = findNetwork(owner, NetworkCapabilities.TRANSPORT_ETHERNET, true);
        Network cellNet = findNetwork(owner, NetworkCapabilities.TRANSPORT_CELLULAR, true);
        Network vpnNet = findNetwork(owner, NetworkCapabilities.TRANSPORT_VPN, false);
        Network remoteNet = vpnNet != null ? vpnNet : (onWifi ? null : cellNet);
        RouteResult winner = null;

        if ("global".equals(mode)) {
            if (!remote.isEmpty()) {
                winner = probeRouteOnNetwork(remote, "remote", 2000, remoteNet);
                if (winner == null && remoteNet != null) {
                    winner = probeRouteOnNetwork(remote, "remote", 1500, null);
                }
            }
        } else if ("local".equals(mode)) {
            if (!lan.isEmpty()) {
                winner = probeRouteOnNetwork(lan, "lan", 900, wifiNet);
                if (winner == null && wifiNet != null) winner = probeRouteOnNetwork(lan, "lan", 700, null);
            }
            if (winner == null && discoveryKey() != null) {
                String discovered = discover(owner, lan);
                if (discovered != null && !discovered.isEmpty()) {
                    winner = probeRoute(discovered, "lan", 900);
                }
            }
        } else if ("lan".equals(mode)) {
            if (!directLan.isEmpty()) {
                winner = probeRoute(directLan, "lan", 900);
            }
            if (winner == null && !lan.isEmpty() && !lan.equals(directLan)) {
                winner = probeRoute(lan, "lan", 700);
            }
            if (winner == null && discoveryKey() != null) {
                String discovered = discover(owner, directLan.isEmpty() ? lan : directLan);
                if (discovered != null && !discovered.isEmpty()) {
                    prefs().edit().putString(PREF_DIRECT_LAN_ORIGIN, discovered).apply();
                    winner = probeRoute(discovered, "lan", 900);
                }
            }
        } else if (!onWifi && !remote.isEmpty()) {
            // Auto mode on cellular only: bind directly to VPN/cellular so dead Wi-Fi sockets cannot stall us!
            winner = probeRouteOnNetwork(remote, "remote", 1800, remoteNet);
            if (winner == null && remoteNet != null) {
                winner = probeRouteOnNetwork(remote, "remote", 1500, null);
            }
        } else {
            // Auto mode (Happy Eyeballs v2): race Local (Wi-Fi/Direct LAN) AND Global (Tailscale) simultaneously.
            String localTarget = !lan.isEmpty() ? lan : directLan;
            AtomicReference<RouteResult> lanResult = new AtomicReference<>();
            AtomicReference<RouteResult> remoteResult = new AtomicReference<>();
            CountDownLatch lanDone = new CountDownLatch(1);
            CountDownLatch remoteDone = new CountDownLatch(1);
            CountDownLatch firstWinner = new CountDownLatch(1);
            boolean lanLaunched = !localTarget.isEmpty();
            boolean remoteLaunched = !remote.isEmpty();
            final Network fWifiNet = wifiNet;
            final Network fRemoteNet = remoteNet;

            if (lanLaunched) {
                RACE_POOL.execute(() -> {
                    try {
                        RouteResult res = probeRouteOnNetwork(localTarget, "lan", 650, fWifiNet);
                        if (res == null && !directLan.isEmpty() && !directLan.equals(localTarget)) {
                            res = probeRoute(directLan, "lan", 500);
                        }
                        lanResult.set(res);
                        if (res != null) firstWinner.countDown();
                    } finally {
                        lanDone.countDown();
                        if (remoteDone.getCount() == 0) firstWinner.countDown();
                    }
                });
            } else {
                lanDone.countDown();
            }

            if (remoteLaunched) {
                RACE_POOL.execute(() -> {
                    try {
                        RouteResult res = probeRouteOnNetwork(remote, "remote", 1900, fRemoteNet);
                        if (res == null && fRemoteNet != null) {
                            res = probeRouteOnNetwork(remote, "remote", 1200, null);
                        }
                        remoteResult.set(res);
                        if (res != null) firstWinner.countDown();
                    } finally {
                        remoteDone.countDown();
                        if (lanDone.getCount() == 0) firstWinner.countDown();
                    }
                });
            } else {
                remoteDone.countDown();
            }

            try {
                firstWinner.await(2000, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {}

            RouteResult lanNow = lanResult.get();
            RouteResult remoteNow = remoteResult.get();

            if (lanNow != null) {
                winner = lanNow;
            } else if (remoteNow != null) {
                // Tiny 80ms grace window so a fast home Wi-Fi LAN wins over Global without noticeable delay.
                if (lanLaunched && onWifi && lanDone.getCount() > 0) {
                    try { lanDone.await(80, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
                    lanNow = lanResult.get();
                }
                if (lanNow != null) {
                    winner = lanNow;
                } else {
                    winner = remoteNow;
                    if (onWifi && raceGen.get() == myGen) {
                        RACE_POOL.execute(() -> {
                            RouteResult upgraded = null;
                            if (lanLaunched && lanDone.getCount() > 0) {
                                try { lanDone.await(600, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
                                upgraded = lanResult.get();
                            }
                            if (upgraded == null && raceGen.get() == myGen && discoveryKey() != null) {
                                String discovered = discover(owner, localTarget);
                                if (discovered != null && !discovered.isEmpty()) {
                                    upgraded = probeRoute(discovered, "lan", 750);
                                }
                            }
                            if (upgraded != null && raceGen.get() == myGen) {
                                persistWinner(upgraded);
                                java.util.function.Consumer<RouteResult> cb = onRouteUpgrade;
                                if (cb != null) cb.accept(upgraded);
                            }
                        });
                    }
                }
            } else {
                if (lanLaunched) {
                    try { lanDone.await(350, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
                    winner = lanResult.get();
                }
                if (winner == null && remoteLaunched) {
                    try { remoteDone.await(1100, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
                    winner = remoteResult.get();
                }
                if (winner == null && onWifi && discoveryKey() != null && raceGen.get() == myGen) {
                    String discovered = discover(owner, localTarget);
                    if (discovered != null && !discovered.isEmpty()) {
                        winner = probeRoute(discovered, "lan", 850);
                    }
                }
            }
        }

        // Ignore stale race results superseded by a newer network change or mode switch!
        if (raceGen.get() != myGen) {
            String cur = current(owner, "");
            return cur.isEmpty() ? winner : new RouteResult(cur, activeRoute(), lastRttMs());
        }

        if (winner != null) {
            persistWinner(winner);
            return winner;
        }
        prefs().edit().putString(PREF_ACTIVE_ROUTE, "offline").putInt(PREF_LAST_RTT, -1).apply();
        return null;
    }

    static synchronized String discover(Context owner, String fallback) {
        initialize(owner);
        byte[] key = discoveryKey();
        if (pin().isEmpty() || key == null) return null;
        String old = current(owner, fallback);
        long now = SystemClock.elapsedRealtime();
        if (now - lastDiscovery < 2500 && lastDiscovery != 0) {
            return java.util.Objects.equals(old, fallback) ? null : old;
        }
        lastDiscovery = now;

        byte[] nonce = new byte[DISCOVERY_NONCE_LEN];
        RNG.nextBytes(nonce);
        byte[] probe = new byte[DISCOVERY_MAGIC.length + DISCOVERY_NONCE_LEN];
        System.arraycopy(DISCOVERY_MAGIC, 0, probe, 0, DISCOVERY_MAGIC.length);
        System.arraycopy(nonce, 0, probe, DISCOVERY_MAGIC.length, DISCOVERY_NONCE_LEN);
        byte[] expectedTag;
        try {
            byte[] full = hmacSha256(key, nonce);
            expectedTag = Arrays.copyOf(full, DISCOVERY_TAG_LEN);
        } catch (Exception ignored) {
            return null;
        }

        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setBroadcast(true);
            socket.setSoTimeout(350);
            for (NetworkInterface network : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!network.isUp() || network.isLoopback()) continue;
                for (InterfaceAddress address : network.getInterfaceAddresses()) {
                    InetAddress broadcast = address.getBroadcast();
                    if (broadcast instanceof Inet4Address) {
                        socket.send(new DatagramPacket(probe, probe.length, broadcast, DISCOVERY_PORT));
                    }
                }
            }
            try {
                socket.send(new DatagramPacket(probe, probe.length, InetAddress.getByName("255.255.255.255"), DISCOVERY_PORT));
            } catch (Exception ignored) {}
            long deadline = now + 1100;
            while (SystemClock.elapsedRealtime() < deadline) {
                byte[] buffer = new byte[64];
                DatagramPacket result = new DatagramPacket(buffer, buffer.length);
                socket.receive(result);
                if (result.getLength() != DISCOVERY_MAGIC.length + DISCOVERY_TAG_LEN) continue;
                boolean magicOk = true;
                for (int i = 0; i < DISCOVERY_MAGIC.length; i++) {
                    if (buffer[i] != DISCOVERY_MAGIC[i]) {
                        magicOk = false;
                        break;
                    }
                }
                if (!magicOk || !(result.getAddress() instanceof Inet4Address)) continue;
                byte[] actualTag = Arrays.copyOfRange(buffer, DISCOVERY_MAGIC.length, result.getLength());
                if (!MessageDigest.isEqual(actualTag, expectedTag)) continue;
                String candidate = "https://" + result.getAddress().getHostAddress() + ":8443";
                if (!isAllowedHostUrl(candidate) || isTailscaleUrl(candidate)) continue;
                RouteResult verified = probeRoute(candidate, "lan", 1500);
                if (verified == null) continue;
                prefs().edit()
                        .putString(PREF_LAN_ORIGIN, candidate)
                        .putString(PREF_HOST_URL, candidate)
                        .putString(PREF_ACTIVE_ROUTE, "lan")
                        .putInt(PREF_LAST_RTT, verified.rttMs)
                        .apply();
                return candidate;
            }
        } catch (Exception error) {
            android.util.Log.d("LocalTransfer", "No verified laptop discovery response");
        }
        return null;
    }

    static synchronized boolean moveTo(Context owner, String candidate) {
        initialize(owner);
        String clean = normalizeOrigin(candidate);
        if (clean.isEmpty() || !isAllowedHostUrl(clean)) return false;
        if (pin().isEmpty()) {
            remember(clean);
            return true;
        }
        String expectedRoute = isTailscaleUrl(clean) ? "remote" : "lan";
        RouteResult verified = probeRoute(clean, expectedRoute, 2000);
        if (verified == null) return false;
        SharedPreferences.Editor editor = prefs().edit()
                .putString(PREF_HOST_URL, clean)
                .putString(PREF_ACTIVE_ROUTE, verified.route)
                .putInt(PREF_LAST_RTT, verified.rttMs);
        if ("remote".equals(expectedRoute)) editor.putString(PREF_REMOTE_ORIGIN, clean);
        else editor.putString(PREF_LAN_ORIGIN, clean);
        editor.apply();
        return true;
    }
}
