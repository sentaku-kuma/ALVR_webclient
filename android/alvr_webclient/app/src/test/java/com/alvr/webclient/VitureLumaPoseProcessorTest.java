package com.alvr.webclient;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

public class VitureLumaPoseProcessorTest {
    @Test
    public void normalizesPoseAndKeepsQuaternionSignContinuous() {
        VitureLumaPoseProcessor processor = new VitureLumaPoseProcessor();
        ImuPacket first = processor.process(new float[]{0, 0, 0, 0.8f, 0, 0, 0}, 1_000_000_000L);
        assertNotNull(first);
        assertEquals(1f, first.qw, 0.0001f);

        ImuPacket second = processor.process(
                new float[]{0, 0, 0, -0.999f, 0, -0.0447f, 0}, 1_020_000_000L);
        assertNotNull(second);
        assertEquals(0.0447f, second.qy, 0.0001f);
        assertEquals(4.47f, second.gyrY, 0.02f);
    }

    @Test
    public void rejectsInvalidPosesAndOutOfOrderTimestamps() {
        VitureLumaPoseProcessor processor = new VitureLumaPoseProcessor();
        assertNull(processor.process(new float[]{0, 0, 0, Float.NaN, 0, 0, 0}, 10));
        assertNull(processor.process(new float[]{0, 0, 0, 0, 0, 0, 0}, 10));
        assertNotNull(processor.process(new float[]{0, 0, 0, 1, 0, 0, 0}, 100));
        assertNull(processor.process(new float[]{0, 0, 0, 1, 0, 0, 0}, 100));
    }

    @Test
    public void dropsSuddenPoseJumpWithoutCorruptingPreviousPose() {
        VitureLumaPoseProcessor processor = new VitureLumaPoseProcessor();
        assertNotNull(processor.process(new float[]{0, 0, 0, 1, 0, 0, 0}, 1_000_000_000L));
        assertNull(processor.process(new float[]{0, 0, 0, 0, 0, 1, 0}, 1_010_000_000L));
        ImuPacket recovered = processor.process(
                new float[]{0, 0, 0, 0.999f, 0, 0.0447f, 0}, 1_020_000_000L);
        assertNotNull(recovered);
        assertEquals(4.47f, recovered.gyrY, 0.02f);
    }
}
