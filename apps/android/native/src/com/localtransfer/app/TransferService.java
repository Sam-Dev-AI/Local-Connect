package com.localtransfer.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.util.AtomicFile;
import android.webkit.CookieManager;
import android.webkit.MimeTypeMap;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

public class TransferService extends Service {
    private static final String CHANNEL = "transfers";
    private static final int NOTICE = 200;
    private static final int CHUNK = 4 * 1024 * 1024;
    private static final int DIRECT_LIMIT = 8 * 1024 * 1024;
    private static final int PARALLEL_CHUNKS = 3;
    private static final long LIMIT = 10L * 1024 * 1024 * 1024;
    private static final long PROGRESS_THROTTLE_MS = 280L;
    private static final int MAX_OFFLINE_RETRIES = 3;
    private static final java.util.concurrent.atomic.AtomicInteger STAGING_COUNT = new java.util.concurrent.atomic.AtomicInteger();
    private static final Object STORAGE = new Object();
    private static final ExecutorService STAGING = Executors.newSingleThreadExecutor();
    static volatile Runnable onQueueChange;
    static volatile Runnable onJobFinished;
    static volatile java.util.function.Consumer<String> onJobMessage;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Set<HttpURLConnection> activeConnections = ConcurrentHashMap.newKeySet();
    private final AtomicLong lastProgressEmit = new AtomicLong();
    private volatile boolean stopped;
    private volatile String origin;
    private volatile String currentId;
    private boolean draining;

    private static void emitQueueChanged() {
        Runnable cb = onQueueChange;
        if (cb != null) cb.run();
    }

    private static void emitJobFinished() {
        Runnable cb = onJobFinished;
        if (cb != null) cb.run();
    }

    private static void emitJobMessage(JSONObject message) {
        if (message == null) return;
        java.util.function.Consumer<String> cb = onJobMessage;
        if (cb != null) cb.accept(message.toString());
    }

    private static void promoteThumbToPreviewCache(Context context, String id) {
        try {
            File thumb = thumbFile(context, id);
            if (thumb == null || !thumb.isFile() || thumb.length() == 0) return;
            File previewDir = new File(context.getCacheDir(), "previews_v2");
            if (!previewDir.exists()) previewDir.mkdirs();
            File target = new File(previewDir, SharedFileProvider.sanitizeName(id) + ".webp");
            if (target.isFile() && target.length() > 0) return;
            File tmp = new File(previewDir, target.getName() + "." + Thread.currentThread().getId() + ".tmp");
            try (InputStream in = new java.io.FileInputStream(thumb);
                 OutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[32768];
                int r;
                while ((r = in.read(buf)) != -1) out.write(buf, 0, r);
                out.flush();
            } catch (Exception ignored) {
                tmp.delete();
                return;
            }
            if (!tmp.renameTo(target)) tmp.delete();
        } catch (Exception ignored) {}
    }

    static String guessMime(String name, String provided) {
        if (provided != null && !provided.isEmpty() && !"application/octet-stream".equals(provided)) return provided;
        if (name != null) {
            int dot = name.lastIndexOf('.');
            if (dot >= 0 && dot < name.length() - 1) {
                String ext = name.substring(dot + 1).toLowerCase(Locale.ROOT);
                String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (guessed != null && !guessed.isEmpty()) return guessed;
            }
        }
        return "application/octet-stream";
    }

    static String classifyKind(String name, String mime) {
        String resolved = guessMime(name, mime);
        if (resolved.startsWith("image/") && !"image/svg+xml".equals(resolved)) return "photo";
        if (resolved.startsWith("video/")) return "video";
        if (resolved.startsWith("audio/")) return "audio";
        String lower = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (lower.matches(".*\\.(pdf|txt|md|csv|tsv|doc|docx|xlsx|xls|ppt|pptx|odt|ods|rtf|epub)$")) return "document";
        return "other";
    }

    static File thumbFile(Context context, String id) {
        if (!validId(id)) return null;
        return new File(directory(context), id + ".thumb");
    }

    private static void generatePhotoMeta(Context context, String id, File dataFile, JSONObject job) {
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(dataFile.getAbsolutePath(), bounds);
            int width = bounds.outWidth;
            int height = bounds.outHeight;
            if (width <= 0 || height <= 0) return;

            int rotation = 0;
            try {
                ExifInterface exif = new ExifInterface(dataFile.getAbsolutePath());
                int orientation = exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
                if (orientation == ExifInterface.ORIENTATION_ROTATE_90) rotation = 90;
                else if (orientation == ExifInterface.ORIENTATION_ROTATE_180) rotation = 180;
                else if (orientation == ExifInterface.ORIENTATION_ROTATE_270) rotation = 270;
            } catch (Exception ignored) {}

            int sample = 1;
            int longest = Math.max(width, height);
            while (longest / sample > 1280) sample *= 2;

            BitmapFactory.Options decode = new BitmapFactory.Options();
            decode.inSampleSize = sample;
            Bitmap bitmap = BitmapFactory.decodeFile(dataFile.getAbsolutePath(), decode);
            if (bitmap != null) {
                if (rotation != 0) {
                    Matrix matrix = new Matrix();
                    matrix.postRotate(rotation);
                    Bitmap rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
                    if (rotated != bitmap) bitmap.recycle();
                    bitmap = rotated;
                }
                int maxEdge = Math.max(bitmap.getWidth(), bitmap.getHeight());
                if (maxEdge > 1280) {
                    float scale = 1280f / maxEdge;
                    Bitmap scaled = Bitmap.createScaledBitmap(
                        bitmap,
                        Math.max(1, Math.round(bitmap.getWidth() * scale)),
                        Math.max(1, Math.round(bitmap.getHeight() * scale)),
                        true
                    );
                    if (scaled != bitmap) bitmap.recycle();
                    bitmap = scaled;
                }
                int finalW = (rotation == 90 || rotation == 270) ? height : width;
                int finalH = (rotation == 90 || rotation == 270) ? width : height;
                File thumb = thumbFile(context, id);
                if (thumb != null) {
                    boolean wrote = false;
                    try (FileOutputStream out = new FileOutputStream(thumb)) {
                        @SuppressWarnings("deprecation")
                        Bitmap.CompressFormat webpFormat = Build.VERSION.SDK_INT >= 30
                            ? Bitmap.CompressFormat.WEBP_LOSSY
                            : Bitmap.CompressFormat.WEBP;
                        wrote = bitmap.compress(webpFormat, 84, out);
                    } catch (Exception ignored) {}
                    if (!wrote) {
                        try (FileOutputStream out = new FileOutputStream(thumb)) {
                            wrote = bitmap.compress(Bitmap.CompressFormat.JPEG, 84, out);
                        }
                    }
                    if (wrote) job.put("has_thumb", true);
                }
                job.put("width", finalW).put("height", finalH);
                bitmap.recycle();
            }
        } catch (Exception ignored) {}
    }

    static boolean stageChunk(Context context, String id, long offset, int size, String encoded) {
        if (!validId(id) || offset < 0 || size < 0 || size > 512 * 1024 || offset > LIMIT - size
                || encoded == null || encoded.length() > 700000) return false;
        try {
            byte[] bytes = android.util.Base64.decode(encoded, android.util.Base64.NO_WRAP);
            if (bytes.length != size) return false;
            synchronized (STORAGE) {
                try (RandomAccessFile partial = new RandomAccessFile(new File(directory(context), id + ".import"), "rw")) {
                    if (partial.length() != offset) return false;
                    partial.seek(offset);
                    partial.write(bytes);
                }
            }
            return true;
        } catch (Exception error) { return false; }
    }

    static void discardStage(Context context, String id) {
        if (validId(id)) new File(directory(context), id + ".import").delete();
    }

    static boolean importFile(Context context, String origin, JSONObject item) throws Exception {
        String id = item.getString("id");
        if (!validId(id)) return false;
        File source = new File(directory(context), id + ".import");
        File target = content(context, id);
        if (!source.isFile() || source.length() != item.getLong("size") || target.exists()) return false;
        if (!source.renameTo(target)) return false;
        try {
            String name = item.optString("name", "file");
            String mime = guessMime(name, item.optString("mime", ""));
            String kind = classifyKind(name, mime);
            String threadId = item.optString("thread_id", "00000000-0000-0000-0000-000000000001");
            if (!validId(threadId)) threadId = "00000000-0000-0000-0000-000000000001";
            item.put("origin", origin).put("pin", NativeHost.pin()).put("offset", 0)
                .put("state", "waiting").put("mime", mime).put("kind", kind).put("thread_id", threadId);
            if ("photo".equals(kind)) generatePhotoMeta(context, id, target, item);
            save(context, item);
            emitQueueChanged();
        } catch (Exception failure) {
            target.delete();
            File thumb = thumbFile(context, id);
            if (thumb != null) thumb.delete();
            throw failure;
        }
        UploadRetryJob.cancel(context);
        start(context, origin, false);
        return true;
    }

    static void enqueue(Context context, String origin, JSONArray files) {
        if (files.length() == 0) return;
        Context app = context.getApplicationContext();
        STAGING_COUNT.incrementAndGet();
        UploadRetryJob.cancel(app);
        start(context, origin, true);
        STAGING.execute(() -> {
            try {
            String batch = files.length() > 1 ? UUID.randomUUID().toString() : null;
            for (int index = 0; index < files.length(); index++) {
                JSONObject item = files.optJSONObject(index);
                if (item == null) continue;
                String id = UUID.randomUUID().toString();
                File partial = new File(directory(app), id + ".staging");
                File file = content(app, id);
                try {
                    String name = item.getString("name");
                    String mime = guessMime(name, item.optString("mime", ""));
                    String kind = classifyKind(name, mime);
                    String threadId = item.optString("thread_id", "00000000-0000-0000-0000-000000000001");
                    if (!validId(threadId)) threadId = "00000000-0000-0000-0000-000000000001";
                    JSONObject job = new JSONObject().put("id", id).put("name", name)
                        .put("mime", mime).put("kind", kind).put("thread_id", threadId)
                        .put("created", System.currentTimeMillis()).put("offset", 0)
                        .put("origin", origin).put("pin", NativeHost.pin()).put("batch", batch).put("state", "waiting");
                    try {
                        Uri uri = Uri.parse(item.getString("uri"));
                        MessageDigest digest = MessageDigest.getInstance("SHA-256");
                        try (InputStream in = app.getContentResolver().openInputStream(uri);
                             FileOutputStream out = new FileOutputStream(partial)) {
                            if (in == null) throw new IOException("Select the source file again");
                            byte[] buffer = new byte[256 * 1024];
                            long size = 0;
                            for (int read; (read = in.read(buffer)) != -1;) {
                                size += read;
                                if (size > LIMIT) throw new IOException("The file exceeds the 10 GiB limit");
                                out.write(buffer, 0, read);
                                digest.update(buffer, 0, read);
                            }
                            out.getFD().sync();
                            job.put("size", size).put("digest", hex(digest.digest()));
                        }
                        if (!partial.renameTo(file)) throw new IOException("Could not stage the selected file");
                        if ("photo".equals(kind)) generatePhotoMeta(app, id, file, job);
                    } catch (Exception error) {
                        job.put("size", item.optLong("size")).put("state", "attention")
                            .put("error", error.getMessage() == null ? "Select the source file again" : error.getMessage());
                    }
                    save(app, job);
                    emitQueueChanged();
                } catch (Exception error) {
                    android.util.Log.w("LocalConnect", "Could not save transfer", error);
                    file.delete();
                } finally {
                    partial.delete();
                }
            }
            } finally { STAGING_COUNT.decrementAndGet(); }
        });
    }

    static void start(Context context, String origin, boolean staging) {
        if (!staging && (origin == null || origin.isEmpty() || !hasWork(context))) return;
        Intent intent = new Intent(context, TransferService.class).putExtra("origin", origin).putExtra("staging", staging);
        try {
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
            else context.startService(intent);
        } catch (IllegalStateException | SecurityException error) {
            UploadRetryJob.schedule(context);
            android.util.Log.i("LocalConnect", "Transfers will resume when the network or app is active");
        }
    }

    static void action(Context context, String origin, String id, String action) {
        if (!validId(id)) return;
        synchronized (STORAGE) {
            JSONObject job = read(context, id);
            if (job == null) return;
            try {
                if ("cancel".equals(action)) {
                    job.put("state", "cancelled");
                } else if (content(context, id).isFile()) {
                    job.put("state", "waiting").remove("error");
                }
                save(context, job);
            } catch (Exception error) {
                android.util.Log.w("LocalConnect", "Could not update transfer", error);
            }
        }
        emitQueueChanged();
        if (!"cancel".equals(action)) {
            UploadRetryJob.cancel(context);
            start(context, origin, false);
        }
    }

    static boolean validId(String id) {
        return id != null && id.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    }

    private static File directory(Context context) {
        File dir = new File(context.getFilesDir(), "outgoing");
        dir.mkdirs();
        return dir;
    }

    private static File content(Context context, String id) {
        return new File(directory(context), id + ".data");
    }

    private static JSONObject read(Context context, String id) {
        synchronized (STORAGE) {
            try {
                byte[] data = new AtomicFile(new File(directory(context), id + ".json")).readFully();
                return new JSONObject(new String(data, StandardCharsets.UTF_8));
            } catch (Exception ignored) { return null; }
        }
    }

    private static void save(Context context, JSONObject job) throws Exception {
        synchronized (STORAGE) {
            AtomicFile target = new AtomicFile(new File(directory(context), job.getString("id") + ".json"));
            FileOutputStream out = target.startWrite();
            try {
                out.write(job.toString().getBytes(StandardCharsets.UTF_8));
                target.finishWrite(out);
            } catch (Exception error) {
                target.failWrite(out);
                throw error;
            }
        }
    }

    static JSONArray list(Context context) {
        JSONArray jobs = new JSONArray();
        synchronized (STORAGE) {
            File[] files = directory(context).listFiles((folder, name) -> name.endsWith(".json"));
            if (files == null) return jobs;
            Arrays.sort(files, Comparator.comparingLong(File::lastModified));
            for (File file : files) {
                JSONObject job = read(context, file.getName().replace(".json", ""));
                if (job != null) jobs.put(job);
            }
        }
        return jobs;
    }

    static boolean hasWork(Context context) {
        JSONArray jobs = list(context);
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job != null && !"attention".equals(job.optString("state"))) return true;
        }
        return false;
    }

    static String hex(byte[] bytes) {
        char[] alphabet = "0123456789abcdef".toCharArray();
        char[] value = new char[bytes.length * 2];
        for (int index = 0; index < bytes.length; index++) {
            value[index * 2] = alphabet[(bytes[index] & 255) >> 4];
            value[index * 2 + 1] = alphabet[bytes[index] & 15];
        }
        return new String(value);
    }

    private void disconnectAll() {
        for (HttpURLConnection conn : activeConnections) {
            try { conn.disconnect(); } catch (Exception ignored) {}
        }
        activeConnections.clear();
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getStringExtra("origin") != null && !intent.getStringExtra("origin").isEmpty()) {
            origin = intent.getStringExtra("origin");
        }
        if (intent != null && intent.hasExtra("cancel")) {
            String id = intent.getStringExtra("cancel");
            action(this, origin, id, "cancel");
            if (id != null && id.equals(currentId)) disconnectAll();
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "File transfers", NotificationManager.IMPORTANCE_LOW));
        }
        startForeground(NOTICE, notification("Preparing transfer", 0, null));
        if (!draining) {
            draining = true;
            worker.execute(this::drain);
        }
        return START_NOT_STICKY;
    }

    @SuppressWarnings("deprecation")
    private Notification notification(String title, int percent, String id) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        builder.setSmallIcon(android.R.drawable.stat_sys_upload).setContentTitle("Local Connect")
            .setContentText(title).setContentIntent(open).setOnlyAlertOnce(true).setOngoing(true)
            .setProgress(100, percent, id == null);
        if (id != null) {
            Intent stop = new Intent(this, TransferService.class).putExtra("cancel", id);
            PendingIntent cancel = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel", cancel);
        }
        return builder.build();
    }

    private void drain() {
        long backoff = 1500;
        int offlineRetries = 0;
        long idleUntil = System.currentTimeMillis() + 3500;
        try {
            while (!stopped) {
                JSONObject job = next();
                if (job == null) {
                    if (System.currentTimeMillis() >= idleUntil && !hasStaging()) break;
                    Thread.sleep(450);
                    continue;
                }
                currentId = job.getString("id");
                try {
                    android.os.PowerManager power = getSystemService(android.os.PowerManager.class);
                    android.os.PowerManager.WakeLock wake = power.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "LocalTransfer:upload");
                    wake.acquire(10 * 60 * 1000L);
                    try { upload(job); }
                    finally { if (wake.isHeld()) wake.release(); }
                    backoff = 1500;
                    offlineRetries = 0;
                } catch (HttpFailure error) {
                    if (error.status >= 500 && error.status != 507 || error.status == 429) {
                        updateState(job, "waiting", null);
                        Thread.sleep(backoff);
                        backoff = Math.min(12000, backoff * 2);
                    } else {
                        updateState(job, "attention", error.getMessage());
                    }
                } catch (IOException error) {
                    NativeHost.RouteResult raced = NativeHost.raceRoutes(this, true);
                    if (raced != null && raced.origin != null && !raced.origin.isEmpty()) {
                        origin = raced.origin;
                    } else {
                        String found = NativeHost.discover(this, origin);
                        if (found != null) origin = found;
                    }
                    updateState(job, "waiting", null);
                    offlineRetries++;
                    if (offlineRetries >= MAX_OFFLINE_RETRIES && !hasStaging()) {
                        // Schedule a battery-friendly JobScheduler wake-up when network returns instead of spinning forever.
                        UploadRetryJob.schedule(this);
                        break;
                    }
                    getSystemService(NotificationManager.class).notify(NOTICE,
                        notification("Waiting for PC to reconnect", 0, currentId));
                    Thread.sleep(backoff);
                    backoff = Math.min(8000, backoff * 2);
                }
                idleUntil = System.currentTimeMillis() + 1800;
            }
        } catch (Exception error) {
            if (!stopped) android.util.Log.w("LocalConnect", "Transfer stopped", error);
        } finally {
            currentId = null;
            draining = false;
            if (hasWork(this) && !stopped) UploadRetryJob.schedule(this);
            stopSelf();
        }
    }

    private boolean hasStaging() {
        return STAGING_COUNT.get() > 0;
    }

    private JSONObject next() {
        if (origin == null || origin.isEmpty()) return null;
        JSONArray jobs = list(this);
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job != null && !"attention".equals(job.optString("state"))) return job;
        }
        return null;
    }

    private void upload(JSONObject job) throws Exception {
        String id = job.getString("id");
        String queuedPin = job.optString("pin");
        if (!queuedPin.isEmpty() && !queuedPin.equals(NativeHost.pin())) {
            throw new HttpFailure(403, "This file is queued for your previous laptop");
        }
        if (queuedPin.isEmpty() && !job.optString("origin").isEmpty() && !job.optString("origin").equals(origin)) {
            throw new HttpFailure(403, "This file is queued for your previous laptop address");
        }
        String base = "/api/transfers/" + id;
        if (cancelled(id)) {
            try { request("DELETE", base, null, null, 0, 0); }
            catch (HttpFailure error) { if (error.status != 409) throw error; }
            discard(id);
            return;
        }
        File source = content(this, id);
        if (!source.isFile()) throw new HttpFailure(422, "Select the source file again");
        long size = job.getLong("size");
        long started = System.nanoTime();
        if (size > 0 && size <= DIRECT_LIMIT) {
            updateProgress(id, 0, 0, "sending", true);
            StringBuilder directPath = new StringBuilder("/api/transfers/direct/").append(id)
                .append("?filename=").append(Uri.encode(job.getString("name")));
            String digest = job.optString("digest", "");
            if (!digest.isEmpty()) directPath.append("&sha256=").append(digest);
            String batch = job.optString("batch", "");
            if (!batch.isEmpty()) directPath.append("&batch_id=").append(Uri.encode(batch));
            String threadId = job.optString("thread_id", "");
            if (validId(threadId)) directPath.append("&thread_id=").append(Uri.encode(threadId));
            JSONObject reply = request("POST", directPath.toString(), null, source, 0, size);
            double speed = size * 1e9 / Math.max(50_000_000, System.nanoTime() - started);
            updateProgress(id, size, speed, "sending", true);
            promoteThumbToPreviewCache(this, id);
            emitJobMessage(reply.optJSONObject("message"));
            discard(id);
            emitJobFinished();
            return;
        }
        JSONObject draft = new JSONObject().put("filename", job.getString("name"))
            .put("size", size).put("batch_id", job.opt("batch"));
        String draftThread = job.optString("thread_id", "");
        if (validId(draftThread)) draft.put("thread_id", draftThread);
        JSONObject result = request("PUT", base, draft, null, 0, 0);
        if ("open".equals(result.getString("state")) && size > 0) {
            java.util.Set<Long> doneOffsets = new java.util.HashSet<>();
            long initialUploaded = 0;
            JSONArray chunks = result.optJSONArray("chunks");
            if (chunks != null) {
                for (int i = 0; i < chunks.length(); i++) {
                    JSONArray pair = chunks.optJSONArray(i);
                    if (pair != null && pair.length() >= 2) {
                        doneOffsets.add(pair.getLong(0));
                        initialUploaded += pair.getLong(1);
                    }
                }
            }
            java.util.concurrent.ConcurrentLinkedQueue<long[]> pending = new java.util.concurrent.ConcurrentLinkedQueue<>();
            for (long offset = 0; offset < size; offset += CHUNK) {
                if (!doneOffsets.contains(offset)) {
                    pending.add(new long[]{offset, Math.min(offset + CHUNK, size) - offset});
                }
            }
            updateProgress(id, initialUploaded, 0, "sending", true);
            if (!pending.isEmpty()) {
                final long baseUploaded = initialUploaded;
                AtomicLong uploaded = new AtomicLong(baseUploaded);
                java.util.concurrent.atomic.AtomicReference<Exception> failure = new java.util.concurrent.atomic.AtomicReference<>();
                int workers = Math.min(PARALLEL_CHUNKS, pending.size());
                ExecutorService pool = Executors.newFixedThreadPool(workers);
                java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(workers);
                String name = job.getString("name");
                for (int w = 0; w < workers; w++) {
                    pool.execute(() -> {
                        try {
                            long[] slice;
                            while (failure.get() == null && !stopped && !cancelled(id) && (slice = pending.poll()) != null) {
                                request("PUT", base + "/chunk?offset=" + slice[0] + "&parallel=1", null, source, slice[0], slice[1]);
                                long nowUploaded = Math.min(size, uploaded.addAndGet(slice[1]));
                                double speed = Math.max(0, nowUploaded - baseUploaded) * 1e9 / Math.max(100_000_000, System.nanoTime() - started);
                                boolean flushed = updateProgress(id, nowUploaded, speed, "sending", nowUploaded >= size);
                                if (flushed) {
                                    getSystemService(NotificationManager.class).notify(NOTICE,
                                        notification(name, (int)(nowUploaded * 100 / size), id));
                                }
                            }
                        } catch (Exception error) {
                            failure.compareAndSet(null, error);
                        } finally {
                            latch.countDown();
                        }
                    });
                }
                try { latch.await(); } finally { pool.shutdownNow(); }
                if (failure.get() != null) throw failure.get();
            }
        }
        if (stopped || cancelled(id)) return;
        JSONObject completed = result;
        if ("open".equals(result.getString("state"))) {
            completed = request("POST", base + "/finish", new JSONObject().put("sha256", job.opt("digest")), null, 0, 0);
        }
        promoteThumbToPreviewCache(this, id);
        emitJobMessage(completed.optJSONObject("message"));
        discard(id);
        emitJobFinished();
    }

    private boolean cancelled(String id) {
        JSONObject latest = read(this, id);
        return latest == null || "cancelled".equals(latest.optString("state"));
    }

    private void updateState(JSONObject job, String state, String error) throws Exception {
        synchronized (STORAGE) {
            String id = job.getString("id");
            JSONObject latest = read(this, id);
            if (latest == null || "cancelled".equals(latest.optString("state"))) return;
            latest.put("state", state);
            if (error == null) latest.remove("error");
            else latest.put("error", error);
            save(this, latest);
        }
        emitQueueChanged();
    }

    private boolean updateProgress(String id, long offset, double speed, String state, boolean force) throws Exception {
        long now = System.currentTimeMillis();
        long prev = lastProgressEmit.get();
        if (!force && now - prev < PROGRESS_THROTTLE_MS) return false;
        if (!force && !lastProgressEmit.compareAndSet(prev, now)) return false;
        if (force) lastProgressEmit.set(now);
        synchronized (STORAGE) {
            JSONObject latest = read(this, id);
            if (latest == null || "cancelled".equals(latest.optString("state"))) return false;
            long existingOffset = latest.optLong("offset", 0);
            if (offset >= existingOffset) latest.put("offset", offset);
            latest.put("state", state).remove("error");
            if (speed > 0) latest.put("speed", speed);
            save(this, latest);
        }
        emitQueueChanged();
        return true;
    }

    private void discard(String id) {
        synchronized (STORAGE) {
            new AtomicFile(new File(directory(this), id + ".json")).delete();
            content(this, id).delete();
            File thumb = thumbFile(this, id);
            if (thumb != null) thumb.delete();
        }
        emitQueueChanged();
    }

    private JSONObject request(String method, String path, JSONObject json, File file, long offset, long length) throws Exception {
        String host = NativeHost.current(this, origin);
        if (host == null) throw new IOException("Waiting for the paired laptop");
        String url = host + path;
        HttpURLConnection conn = MainActivity.openLocalConnection(url, CookieManager.getInstance().getCookie(url));
        activeConnections.add(conn);
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod(method);
            conn.setRequestProperty("Origin", "https://appassets.androidplatform.net");
            if (json != null || file != null) {
                byte[] body = json != null ? json.toString().getBytes(StandardCharsets.UTF_8) : null;
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", body == null ? "application/octet-stream" : "application/json");
                conn.setFixedLengthStreamingMode(body == null ? length : body.length);
                try (OutputStream out = conn.getOutputStream()) {
                    if (body != null) out.write(body);
                    else {
                        try (RandomAccessFile stream = new RandomAccessFile(file, "r")) {
                            stream.seek(offset);
                            byte[] block = new byte[256 * 1024];
                            while (length > 0) {
                                int read = stream.read(block, 0, (int)Math.min(length, block.length));
                                if (read < 0) throw new IOException("Source file changed");
                                out.write(block, 0, read);
                                length -= read;
                            }
                        }
                    }
                }
            }
            int status = conn.getResponseCode();
            try (InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                if (in != null) {
                    byte[] buffer = new byte[8192];
                    for (int read; (read = in.read(buffer)) != -1;) bytes.write(buffer, 0, read);
                }
                JSONObject reply = bytes.size() == 0 ? new JSONObject() : new JSONObject(bytes.toString("UTF-8"));
                if (status >= 300) throw new HttpFailure(status, reply.optString("detail", "Transfer unavailable"));
                return reply;
            }
        } finally {
            activeConnections.remove(conn);
            conn.disconnect();
        }
    }

    @Override public void onTimeout(int startId, int type) {
        if (hasWork(this)) UploadRetryJob.schedule(this);
        stopSelf();
    }

    @Override public void onDestroy() {
        stopped = true;
        disconnectAll();
        worker.shutdownNow();
        super.onDestroy();
    }

    private static class HttpFailure extends IOException {
        final int status;
        HttpFailure(int status, String message) { super(message); this.status = status; }
    }
}
