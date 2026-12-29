package com.alvr.webclient;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class XrGlassesDeviceTest {
    @Test
    public void lumaRecognitionRequiresSdkWithoutAffectingExistingViture() {
        assertEquals(BuildConfig.VITURE_LUMA_SDK,
                XrGlassesDevice.fromUsbIds(0x35CA, 0x1101) != null);
        assertEquals(BuildConfig.VITURE_LUMA_SDK,
                XrGlassesDevice.fromUsbIds(0x35CA, 0x1104) != null);
        assertEquals(XrGlassesDevice.VITURE_PRO,
                XrGlassesDevice.fromUsbIds(0x35CA, 0x101D));
    }
}
