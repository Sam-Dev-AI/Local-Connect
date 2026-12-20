package com.localtransfer.app;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.Arrays;

final class ApkUpdater {
    private static final int ALLOW_INSTALL = 1010;
    private static final int INSTALL = 1011;
    private static final int MAX_BYTES = 100 * 1024 * 1024;

    interface Result {
        void complete(String message);
    }

    private final Activity activity;
    private Result pending;

    ApkUpdater(Activity activity) {
        this.activity = activity;
    }

    long installedVersion() {
        try {
            return version(activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0));
        } catch (PackageManager.NameNotFoundException error) {
            throw new IllegalStateException(error);
        }
    }

    private static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    private static Signature[] signers(PackageInfo info) throws IOException {
        if (Build.VERSION.SDK_INT < 28) return info.signatures;
        if (info.signingInfo == null) throw new IOException("Android could not verify the update signature.");
        return info.signingInfo.getApkContentsSigners();
    }

    private void verify(File file, int expectedVersion) throws Exception {
        PackageManager manager = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = manager.getPackageInfo(activity.getPackageName(), flags);
        PackageInfo update = manager.getPackageArchiveInfo(file.getAbsolutePath(), flags);
        if (update == null || !installed.packageName.equals(update.packageName) ||
            version(update) != expectedVersion || version(update) <= version(installed) ||
            !Arrays.equals(signers(installed), signers(update))) {
            throw new IOException("This update does not match the installed Local Transfer app.");
        }
    }

    void download(String url, String cookie, int versionCode, int expectedSize, Result result) {
        if (pending != null) return;
        if (versionCode <= installedVersion() || expectedSize <= 0 || expectedSize > MAX_BYTES) {
            result.complete("Check for updates again. This release is unavailable.");
            return;
        }
        pending = result;
        File apk = UpdateApkProvider.apk(activity);
        File staged = new File(activity.getCacheDir(), "local-transfer-update.part.apk");
        new Thread(() -> {
            HttpURLConnection connection = null;
            String errorMessage = null;
            try {
                if (!MainActivity.isPrivateLanUrl(url)) {
                    throw new IOException("Connect to your paired laptop to install the update.");
                }
                connection = MainActivity.openLocalConnection(url, cookie);
                connection.setInstanceFollowRedirects(false);
                if (connection.getResponseCode() != 200) {
                    throw new IOException("Could not download the update. Check for updates again.");
                }
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(staged)) {
                    byte[] bytes = new byte[65536];
                    int total = 0;
                    for (int count; (count = in.read(bytes)) != -1;) {
                        total += count;
                        if (total > expectedSize) throw new IOException("The update file changed during download.");
                        out.write(bytes, 0, count);
                    }
                    if (total != expectedSize) throw new IOException("The update download was incomplete.");
                }
                verify(staged, versionCode);
                if ((apk.exists() && !apk.delete()) || !staged.renameTo(apk)) {
                    throw new IOException("Could not save the downloaded update.");
                }
            } catch (Exception error) {
                errorMessage = error instanceof IOException && error.getMessage() != null
                    ? error.getMessage() : "Could not prepare the Android update.";
            } finally {
                if (connection != null) connection.disconnect();
                staged.delete();
            }
            String failure = errorMessage;
            activity.runOnUiThread(() -> {
                if (failure == null) requestInstall();
                else finish(failure);
            });
        }, "Local Transfer update").start();
    }

    private void requestInstall() {
        try {
            if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
                Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName()));
                activity.startActivityForResult(settings, ALLOW_INSTALL);
            } else {
                launchInstaller();
            }
        } catch (RuntimeException error) {
            finish("Android could not open the installer.");
        }
    }

    private void launchInstaller() {
        Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE, UpdateApkProvider.URI)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_RETURN_RESULT, true);
        activity.startActivityForResult(install, INSTALL);
    }

    boolean onActivityResult(int request, int status) {
        if (request == ALLOW_INSTALL && pending != null) {
            if (Build.VERSION.SDK_INT >= 26 && activity.getPackageManager().canRequestPackageInstalls()) requestInstall();
            else finish("Allow installs from Local Transfer to install the update.");
            return true;
        }
        if (request != INSTALL || pending == null) return false;
        finish(status == Activity.RESULT_OK ? "Update installed." :
            status == Activity.RESULT_CANCELED ? "Update installation cancelled." : "Android could not install the update.");
        return true;
    }

    private void finish(String message) {
        Result result = pending;
        pending = null;
        activity.revokeUriPermission(UpdateApkProvider.URI, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        UpdateApkProvider.apk(activity).delete();
        if (result != null) result.complete(message);
    }
}
