package com.localtransfer.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.net.URLConnection;

public final class SharedFileProvider extends ContentProvider {
    private static final String AUTHORITY = "com.localtransfer.app.files";

    static File sharedDir(Context context) {
        File dir = new File(context.getCacheDir(), "shared");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    static String sanitizeName(String filename) {
        if (filename == null || filename.trim().isEmpty()) return "file";
        String name = new File(filename).getName().replaceAll("[\\\\/:*?\"<>|]", "_");
        return name.isEmpty() || ".".equals(name) || "..".equals(name) ? "file" : name;
    }

    static File targetFile(Context context, String filename) {
        return new File(sharedDir(context), sanitizeName(filename));
    }

    static void pruneCache(Context context, File keepFile) {
        try {
            File dir = sharedDir(context);
            File[] files = dir.listFiles();
            if (files == null || files.length == 0) return;
            long now = System.currentTimeMillis();
            long maxAgeMs = 6L * 60 * 60 * 1000;
            long maxTotalBytes = 150L * 1024 * 1024;
            String keepName = keepFile != null ? keepFile.getName() : "";
            long total = 0;
            java.util.ArrayList<File> kept = new java.util.ArrayList<>();
            for (File f : files) {
                if (!f.isFile()) continue;
                if (f.getName().endsWith(".tmp") && now - f.lastModified() > 5L * 60 * 1000) {
                    f.delete();
                    continue;
                }
                if (!f.getName().equals(keepName) && now - f.lastModified() > maxAgeMs) {
                    f.delete();
                    continue;
                }
                total += f.length();
                kept.add(f);
            }
            if (total > maxTotalBytes) {
                kept.sort(java.util.Comparator.comparingLong(File::lastModified));
                for (File f : kept) {
                    if (total <= maxTotalBytes * 0.7) break;
                    if (f.getName().equals(keepName)) continue;
                    long len = f.length();
                    if (f.delete()) total -= len;
                }
            }
        } catch (Exception ignored) {
        }
    }

    static Uri uriForFile(Context context, File file, String mime) {
        Uri.Builder builder = new Uri.Builder()
                .scheme("content")
                .authority(AUTHORITY)
                .appendPath(file.getName());
        if (mime != null && !mime.isEmpty()) {
            builder.appendQueryParameter("mime", mime);
        }
        return builder.build();
    }

    private File resolveFile(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null) throw new FileNotFoundException();
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) throw new FileNotFoundException();
        File root = sharedDir(context);
        File file = new File(root, sanitizeName(name));
        try {
            String rootPath = root.getCanonicalPath() + File.separator;
            if (!file.getCanonicalPath().startsWith(rootPath) || !file.isFile()) {
                throw new FileNotFoundException();
            }
        } catch (IOException e) {
            throw new FileNotFoundException();
        }
        return file;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        String mime = uri.getQueryParameter("mime");
        if (mime != null && !mime.isEmpty()) return mime;
        String name = uri.getLastPathSegment();
        String guessed = name != null ? URLConnection.guessContentTypeFromName(name) : null;
        return guessed != null ? guessed : "application/octet-stream";
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode == null || !mode.startsWith("r")) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(resolveFile(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        File file;
        try {
            file = resolveFile(uri);
        } catch (FileNotFoundException e) {
            return null;
        }
        String[] columns = projection == null
                ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}
                : projection;
        MatrixCursor cursor = new MatrixCursor(columns);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String column : columns) {
            if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add(file.getName());
            else if (OpenableColumns.SIZE.equals(column)) row.add(file.length());
            else row.add(null);
        }
        return cursor;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { throw new UnsupportedOperationException(); }
}
