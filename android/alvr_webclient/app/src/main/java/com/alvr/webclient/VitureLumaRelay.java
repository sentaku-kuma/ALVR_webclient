package com.alvr.webclient;

import android.content.Context;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import java.util.function.Consumer;

final class VitureLumaRelay {
    private static final String TAG = "VitureLumaRelay";
    private static final long POLL_INTERVAL_MS = 11;
    private static final long NO_POSE_TIMEOUT_MS = 3000;

    private final Object lock = new Object();
    private final UsbManager usbManager;
    private final PowerManager.WakeLock wakeLock;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Consumer<ImuPacket> onPacket;

    private UsbDevice requestedDevice;
    private long revision;
    private boolean paused;
    private Thread worker;
    private ImuPacket pendingPacket;
    private long pendingRevision;
    private boolean deliveryPosted;

    VitureLumaRelay(Context context, Consumer<ImuPacket> onPacket) {
        Context appContext = context.getApplicationContext();
        usbManager = (UsbManager) appContext.getSystemService(Context.USB_SERVICE);
        PowerManager powerManager = (PowerManager) appContext.getSystemService(Context.POWER_SERVICE);
        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,
                "AlvrWebClient:LumaImuWakeLock");
        this.onPacket = onPacket;
    }

    void start(UsbDevice device) {
        synchronized (lock) {
            if (requestedDevice != null) return;
            requestedDevice = device;
            paused = false;
            revision++;
            if (worker == null) {
                worker = new Thread(this::run, "viture-luma-relay");
                worker.start();
            }
            lock.notifyAll();
        }
    }

    void stop() {
        synchronized (lock) {
            requestedDevice = null;
            paused = false;
            revision++;
            pendingPacket = null;
            lock.notifyAll();
        }
    }

    boolean isRunning() {
        synchronized (lock) {
            return requestedDevice != null;
        }
    }

    String getDeviceName() {
        synchronized (lock) {
            return requestedDevice == null ? null : requestedDevice.getDeviceName();
        }
    }

    void pauseStreaming() {
        synchronized (lock) {
            if (requestedDevice == null || paused) return;
            paused = true;
            revision++;
            pendingPacket = null;
            lock.notifyAll();
        }
    }

    void resumeStreaming() {
        synchronized (lock) {
            if (requestedDevice == null || !paused) return;
            paused = false;
            revision++;
            lock.notifyAll();
        }
    }

    private boolean isCurrent(long sessionRevision) {
        synchronized (lock) {
            return requestedDevice != null && !paused && revision == sessionRevision;
        }
    }

    private void run() {
        try {
            while (true) {
                UsbDevice device;
                long sessionRevision;
                synchronized (lock) {
                    while (requestedDevice != null && paused) lock.wait();
                    if (requestedDevice == null) {
                        worker = null;
                        return;
                    }
                    device = requestedDevice;
                    sessionRevision = revision;
                }

                try {
                    runSession(device, sessionRevision);
                } catch (RuntimeException | LinkageError e) {
                    Log.e(TAG, "Luma Ultra SDK relay failed", e);
                    synchronized (lock) {
                        if (revision == sessionRevision) {
                            requestedDevice = null;
                            revision++;
                        }
                    }
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            Log.w(TAG, "Luma Ultra relay interrupted", e);
            synchronized (lock) {
                requestedDevice = null;
                worker = null;
                revision++;
            }
        }
    }

    private void runSession(UsbDevice device, long sessionRevision) throws InterruptedException {
        UsbDeviceConnection connection = usbManager.openDevice(device);
        if (connection == null) throw new IllegalStateException("USB device could not be opened");

        long handle = 0;
        boolean initialized = false;
        boolean started = false;
        try {
            wakeLock.acquire(30 * 60 * 1000L);
            handle = VitureLumaSdk.create(device.getProductId(), connection.getFileDescriptor());
            if (handle == 0) throw new IllegalStateException("SDK provider creation failed");
            requireSuccess("set 3DoF", VitureLumaSdk.set3Dof(handle));
            if (!isCurrent(sessionRevision)) return;
            requireSuccess("initialize", VitureLumaSdk.initialize(handle));
            initialized = true;
            if (!isCurrent(sessionRevision)) return;
            requireSuccess("start", VitureLumaSdk.start(handle));
            started = true;
            Log.i(TAG, "Luma Ultra SDK 3DoF started");

            VitureLumaPoseProcessor processor = new VitureLumaPoseProcessor();
            float[] pose = new float[7];
            long lastValidMs = SystemClock.elapsedRealtime();
            int lastResult = 0;
            boolean receivedPose = false;
            while (isCurrent(sessionRevision)) {
                int result = VitureLumaSdk.getPose(handle, pose);
                lastResult = result;
                ImuPacket packet = result >= 0 ? processor.process(pose, System.nanoTime()) : null;
                if (packet != null) {
                    if (!receivedPose) {
                        Log.i(TAG, "First valid Luma Ultra SDK pose received");
                        receivedPose = true;
                    }
                    lastValidMs = SystemClock.elapsedRealtime();
                    enqueue(packet, sessionRevision);
                } else if (SystemClock.elapsedRealtime() - lastValidMs >= NO_POSE_TIMEOUT_MS) {
                    throw new IllegalStateException("No valid SDK pose for "
                            + NO_POSE_TIMEOUT_MS + " ms; result=" + lastResult);
                }
                synchronized (lock) {
                    if (requestedDevice != null && !paused && revision == sessionRevision) {
                        lock.wait(POLL_INTERVAL_MS);
                    }
                }
            }
        } finally {
            try {
                if (started) logCleanupError("stop", VitureLumaSdk.stop(handle));
            } finally {
                try {
                    if (initialized) logCleanupError("shutdown", VitureLumaSdk.shutdown(handle));
                } finally {
                    try {
                        if (handle != 0) VitureLumaSdk.destroy(handle);
                    } finally {
                        connection.close();
                        if (wakeLock.isHeld()) wakeLock.release();
                    }
                }
            }
        }
    }

    private void enqueue(ImuPacket packet, long sessionRevision) {
        synchronized (lock) {
            if (requestedDevice == null || paused || revision != sessionRevision) return;
            pendingPacket = packet;
            pendingRevision = sessionRevision;
            if (deliveryPosted) return;
            deliveryPosted = true;
            if (!mainHandler.post(this::deliver)) {
                deliveryPosted = false;
                pendingPacket = null;
                Log.e(TAG, "Could not post Luma Ultra pose to the main thread");
            }
        }
    }

    private void deliver() {
        ImuPacket packet;
        synchronized (lock) {
            deliveryPosted = false;
            packet = requestedDevice != null && !paused && pendingRevision == revision
                    ? pendingPacket : null;
            pendingPacket = null;
        }
        if (packet != null) onPacket.accept(packet);
    }

    private static void requireSuccess(String operation, int result) {
        if (result != 0) {
            throw new IllegalStateException("SDK " + operation + " failed: " + result);
        }
    }

    private static void logCleanupError(String operation, int result) {
        if (result != 0) Log.e(TAG, "SDK " + operation + " failed: " + result);
    }
}
