#include <jni.h>

#include "viture_device_carina.h"
#include "viture_glasses_provider.h"

namespace {
XRDeviceProviderHandle handleFromLong(jlong handle) {
    return reinterpret_cast<XRDeviceProviderHandle>(handle);
}
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_alvr_webclient_VitureLumaSdk_create(JNIEnv*, jclass, jint pid, jint fd) {
    return reinterpret_cast<jlong>(xr_device_provider_create(pid, fd));
}

extern "C" JNIEXPORT jint JNICALL
Java_com_alvr_webclient_VitureLumaSdk_set3Dof(JNIEnv*, jclass, jlong handle) {
    return xr_device_provider_set_dof_type_carina(handleFromLong(handle), 0);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_alvr_webclient_VitureLumaSdk_initialize(JNIEnv*, jclass, jlong handle) {
    return xr_device_provider_initialize(handleFromLong(handle), nullptr, nullptr);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_alvr_webclient_VitureLumaSdk_start(JNIEnv*, jclass, jlong handle) {
    return xr_device_provider_start(handleFromLong(handle));
}

extern "C" JNIEXPORT jint JNICALL
Java_com_alvr_webclient_VitureLumaSdk_getPose(JNIEnv* env, jclass, jlong handle,
                                              jfloatArray result) {
    if (!result || env->GetArrayLength(result) < 7) return -1;
    float pose[7] = {};
    int status = 0;
    int rc = xr_device_provider_get_gl_pose_carina(handleFromLong(handle), pose, 0.0, &status);
    if (rc != 0) return rc;
    env->SetFloatArrayRegion(result, 0, 7, pose);
    return status;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_alvr_webclient_VitureLumaSdk_stop(JNIEnv*, jclass, jlong handle) {
    return xr_device_provider_stop(handleFromLong(handle));
}

extern "C" JNIEXPORT jint JNICALL
Java_com_alvr_webclient_VitureLumaSdk_shutdown(JNIEnv*, jclass, jlong handle) {
    return xr_device_provider_shutdown(handleFromLong(handle));
}

extern "C" JNIEXPORT void JNICALL
Java_com_alvr_webclient_VitureLumaSdk_destroy(JNIEnv*, jclass, jlong handle) {
    xr_device_provider_destroy(handleFromLong(handle));
}
