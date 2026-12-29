package com.alvr.webclient;

final class VitureLumaSdk {
    static {
        System.loadLibrary("viture_luma_jni");
    }

    private VitureLumaSdk() {}

    static native long create(int productId, int fileDescriptor);
    static native int set3Dof(long handle);
    static native int initialize(long handle);
    static native int start(long handle);
    static native int getPose(long handle, float[] pose);
    static native int stop(long handle);
    static native int shutdown(long handle);
    static native void destroy(long handle);
}
