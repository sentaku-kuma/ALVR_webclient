package com.alvr.webclient;

final class VitureLumaPoseProcessor {
    private long previousTimestampNs;
    private float previousW = 1, previousX, previousY, previousZ;

    ImuPacket process(float[] pose, long timestampNs) {
        if (pose == null || pose.length < 7 || timestampNs <= 0
                || (previousTimestampNs != 0 && timestampNs <= previousTimestampNs)) {
            return null;
        }

        float w = pose[3], x = pose[4], y = pose[5], z = pose[6];
        double norm = Math.sqrt((double) w * w + (double) x * x
                + (double) y * y + (double) z * z);
        if (!Double.isFinite(norm) || norm < 0.5 || norm > 1.5) return null;
        w /= (float) norm;
        x /= (float) norm;
        y /= (float) norm;
        z /= (float) norm;

        float gx = 0, gy = 0, gz = 0;
        if (previousTimestampNs != 0) {
            double dt = (timestampNs - previousTimestampNs) * 1e-9;
            double dot = w * previousW + x * previousX + y * previousY + z * previousZ;
            if (dot < 0) {
                w = -w;
                x = -x;
                y = -y;
                z = -z;
                dot = -dot;
            }
            double angle = 2 * Math.acos(Math.min(1, dot));
            double maxAngle = dt < 0.1 ? Math.max(Math.toRadians(20), 25 * dt)
                    : Math.toRadians(120);
            if (angle > maxAngle) return null;

            if (dt < 0.1) {
                float dw = w - previousW, dx = x - previousX;
                float dy = y - previousY, dz = z - previousZ;
                double scale = 2 / dt;
                gx = (float) (scale * (dx * previousW - dw * previousX
                        - dz * previousY + dy * previousZ));
                gy = (float) (scale * (dy * previousW + dz * previousX
                        - dw * previousY - dx * previousZ));
                gz = (float) (scale * (dz * previousW - dy * previousX
                        + dx * previousY - dw * previousZ));
            }
        }

        previousTimestampNs = timestampNs;
        previousW = w;
        previousX = x;
        previousY = y;
        previousZ = z;
        return new ImuPacket(timestampNs, w, x, y, z, gx, gy, gz, 0, 0, 0);
    }
}
