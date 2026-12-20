package com.localtransfer.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import android.webkit.CookieManager;

import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Inet4Address;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

final class NativeHost {
    private static Context context;
    private static volatile SSLContext trusted;
    private static volatile long lastDiscovery;

    static void initialize(Context owner) {
        context = owner.getApplicationContext();
    }

    private static SharedPreferences prefs() {
        return context.getSharedPreferences("local_transfer_prefs", Context.MODE_PRIVATE);
    }

    static String pin() {
        return context == null ? "" : prefs().getString("host_pin", "");
    }

    static synchronized void pair(String origin, String expectedPin) {
        if (!MainActivity.isPrivateLanUrl(origin) || !origin.startsWith("https://")
                || !expectedPin.matches("[A-Za-z0-9_-]{43}")) return;
        if (!expectedPin.equals(pin())) {
            trusted = null;
            prefs().edit().remove("host_root").putString("host_pin", expectedPin).apply();
        }
        prefs().edit().putString("host_url", origin).apply();
    }

    static void remember(String origin) {
        if (pin().isEmpty() && MainActivity.isPrivateLanUrl(origin) && origin.startsWith("https://")) {
            prefs().edit().putString("host_url", origin).apply();
        }
    }

    static String current(Context owner, String fallback) {
        initialize(owner);
        String saved = prefs().getString("host_url", "");
        return saved.isEmpty() ? fallback : saved;
    }

    static HttpURLConnection connect(String rawUrl, String cookie) throws Exception {
        URL url = new URL(rawUrl);
        if (!"https".equals(url.getProtocol()) || !MainActivity.isPrivateLanUrl(rawUrl)) {
            throw new IOException("Use the paired HTTPS address on your local network");
        }
        String host = origin(url);
        String expected = pin();
        if (context != null) {
            String pairedOrigin = current(context, host);
            if (!pairedOrigin.equals(host) && cookie != null && !cookie.isEmpty()) {
                throw new IOException("This address does not belong to the paired laptop");
            }
        }
        HttpsURLConnection connection = (HttpsURLConnection)url.openConnection();
        if (!expected.isEmpty()) {
            connection.setSSLSocketFactory(contextFor(host).getSocketFactory());
        } else {
            // Existing APK installs retain access to the same address until the owner scans a pinned QR.
            connection.setSSLSocketFactory(unverified().getSocketFactory());
            connection.setHostnameVerifier((hostname, session) -> true);
        }
        if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(4000);
        connection.setReadTimeout(30000);
        return connection;
    }

    private static synchronized SSLContext contextFor(String address) throws Exception {
        if (trusted != null) return trusted;
        String root = prefs().getString("host_root", "");
        X509Certificate ca;
        if (root.isEmpty()) {
            HttpsURLConnection bootstrap = (HttpsURLConnection)new URL(address + "/api/certificate").openConnection();
            bootstrap.setSSLSocketFactory(unverified().getSocketFactory());
            bootstrap.setHostnameVerifier((hostname, session) -> true);
            bootstrap.setInstanceFollowRedirects(false);
            bootstrap.setConnectTimeout(3000);
            bootstrap.setReadTimeout(3000);
            try (java.io.InputStream body = bootstrap.getInputStream()) {
                byte[] data = new byte[16385];
                int count = 0;
                for (int read; count < data.length && (read = body.read(data, count, data.length - count)) != -1;) {
                    count += read;
                }
                if (count == data.length) throw new IOException("The laptop certificate is too large");
                ca = readCertificate(java.util.Arrays.copyOf(data, count));
            } finally { bootstrap.disconnect(); }
        } else ca = readCertificate(Base64.decode(root, Base64.NO_WRAP));
        String actual = Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(ca.getEncoded()),
            Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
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
        prefs().edit().putString("host_root", Base64.encodeToString(ca.getEncoded(), Base64.NO_WRAP)).apply();
        return verified;
    }

    private static X509Certificate readCertificate(byte[] bytes) throws Exception {
        return (X509Certificate)CertificateFactory.getInstance("X.509")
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

    static String origin(URL url) {
        return url.getProtocol() + "://" + url.getHost() + (url.getPort() > 0 ? ":" + url.getPort() : "");
    }

    static synchronized String discover(Context owner, String fallback) {
        initialize(owner);
        if (pin().isEmpty()) return null;
        String old = current(owner, fallback);
        long now = android.os.SystemClock.elapsedRealtime();
        if (now - lastDiscovery < 2500 && lastDiscovery != 0) return java.util.Objects.equals(old, fallback) ? null : old;
        lastDiscovery = now;
        byte[] probe = "local-transfer-discover-v1".getBytes(StandardCharsets.US_ASCII);
        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setBroadcast(true);
            socket.setSoTimeout(350);
            for (NetworkInterface network : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!network.isUp() || network.isLoopback()) continue;
                for (InterfaceAddress address : network.getInterfaceAddresses()) {
                    InetAddress broadcast = address.getBroadcast();
                    if (broadcast instanceof Inet4Address) {
                        socket.send(new DatagramPacket(probe, probe.length, broadcast, 38443));
                    }
                }
            }
            try {
                socket.send(new DatagramPacket(probe, probe.length, InetAddress.getByName("255.255.255.255"), 38443));
            } catch (Exception ignored) {}
            long deadline = now + 1100;
            while (android.os.SystemClock.elapsedRealtime() < deadline) {
                byte[] buffer = new byte[64];
                DatagramPacket result = new DatagramPacket(buffer, buffer.length);
                socket.receive(result);
                String reply = new String(buffer, 0, result.getLength(), StandardCharsets.US_ASCII);
                if (!"local-transfer-host-v1".equals(reply) || !(result.getAddress() instanceof Inet4Address)) continue;
                String candidate = "https://" + result.getAddress().getHostAddress() + ":8443";
                if (!MainActivity.isPrivateLanUrl(candidate) || !verifiedHealth(candidate)) continue;
                if (old != null && !old.equals(candidate)) migrateCookie(old, candidate);
                prefs().edit().putString("host_url", candidate).apply();
                return candidate;
            }
        } catch (Exception error) {
            android.util.Log.d("LocalTransfer", "No verified laptop discovery response");
        }
        return null;
    }

    static synchronized boolean moveTo(Context owner, String candidate) {
        initialize(owner);
        if (candidate == null || !candidate.startsWith("https://") || !MainActivity.isPrivateLanUrl(candidate)) return false;
        if (pin().isEmpty()) {
            remember(candidate);
            return true;
        }
        if (!verifiedHealth(candidate)) return false;
        String old = current(owner, "");
        if (!old.isEmpty() && !old.equals(candidate)) migrateCookie(old, candidate);
        prefs().edit().putString("host_url", candidate).apply();
        return true;
    }

    private static boolean verifiedHealth(String candidate) {
        try {
            HttpsURLConnection health = (HttpsURLConnection)new URL(candidate + "/health").openConnection();
            health.setSSLSocketFactory(contextFor(candidate).getSocketFactory());
            health.setInstanceFollowRedirects(false);
            health.setConnectTimeout(1500);
            health.setReadTimeout(1500);
            try { return health.getResponseCode() == 200; }
            finally { health.disconnect(); }
        } catch (Exception ignored) { return false; }
    }

    private static void migrateCookie(String old, String candidate) {
        CookieManager cookies = CookieManager.getInstance();
        String cookie = cookies.getCookie(old);
        if (cookie == null) return;
        for (String part : cookie.split(";")) {
            String value = part.trim();
            if (value.startsWith("lt_session=")) {
                cookies.setCookie(candidate, value + "; Path=/; Secure; HttpOnly; SameSite=None; Max-Age="
                    + TimeUnit.DAYS.toSeconds(30));
                cookies.flush();
                break;
            }
        }
    }
}
