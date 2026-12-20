package com.localtransfer.app;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

public class UploadRetryJob extends JobService {
    private static final int JOB_ID = 4102;

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        ComponentName component = new ComponentName(context, UploadRetryJob.class);
        JobInfo job = new JobInfo.Builder(JOB_ID, component)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setMinimumLatency(10_000L)
            .setOverrideDeadline(120_000L)
            .setPersisted(true)
            .build();
        try {
            scheduler.schedule(job);
        } catch (Exception ignored) {
        }
    }

    static void cancel(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler != null) {
            try { scheduler.cancel(JOB_ID); } catch (Exception ignored) {}
        }
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        if (TransferService.hasWork(this)) {
            String origin = NativeHost.current(this, "");
            if (origin != null && !origin.isEmpty()) {
                TransferService.start(this, origin, false);
            }
        }
        return false;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return TransferService.hasWork(this);
    }
}
