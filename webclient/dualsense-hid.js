export const SONY_VID = 0x054C;
const DS_PID = 0x0CE6;
const DS_EDGE_PID = 0x0DF2;

export const DS_HID_FILTERS = [
  { vendorId: SONY_VID, productId: DS_PID },
  { vendorId: SONY_VID, productId: DS_EDGE_PID },
];

const DS_USB_REPORT_SIZE = 63;
const DS_BT_REPORT_SIZE = 77;
const DS_IMU_OFFSET = { gyroPitch: 15, gyroYaw: 17, gyroRoll: 19, motionTimeStamp: 27 };
const DS_GYRO_DEFAULT_SCALE = (2000 / 32768) * Math.PI / 180;

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let j = 0; j < 8; j++) crc = (crc & 1) ? (0xEDB88320 ^ (crc >>> 1)) : (crc >>> 1);
    table[i] = crc >>> 0;
  }
  return table;
})();

function dsCrc32(prefix, data) {
  let crc = 0xFFFFFFFF;
  for (const b of prefix) crc = (crc >>> 8) ^ crc32Table[(crc ^ b) & 0xFF];
  for (let i = 0; i < data.length; i++) crc = (crc >>> 8) ^ crc32Table[(crc ^ data[i]) & 0xFF];
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function parseDsGyroCalibration(data) {
  if (!data || data.byteLength < 23 || data.getUint8(0) !== 0x05) return null;
  const s16 = offset => data.getInt16(offset, true);
  const bias = [s16(1), s16(3), s16(5)];
  const plus = [s16(7), s16(11), s16(15)];
  const minus = [s16(9), s16(13), s16(17)];
  const speed2x = s16(19) + s16(21);
  const scale = [];
  for (let i = 0; i < 3; i++) {
    const denom = Math.abs(plus[i] - bias[i]) + Math.abs(minus[i] - bias[i]);
    if (denom === 0 || speed2x <= 0) return null;
    const degPerLsb = speed2x / denom;
    if (!(degPerLsb > 0.01 && degPerLsb < 0.5) || Math.abs(bias[i]) > 2000) return null;
    scale.push(degPerLsb * Math.PI / 180);
  }
  return { bias, scale };
}

function detectDsConnectionType(device) {
  for (const collection of device.collections) {
    if (collection.usagePage !== 0x0001 || collection.usage !== 0x0005) continue;
    const maxBits = collection.inputReports.reduce((max, report) =>
      Math.max(max, report.items.reduce((sum, item) => sum + item.reportSize * item.reportCount, 0)), 0);
    if (maxBits === 504) return 'usb';
    if (maxBits === 616) return 'bluetooth';
  }
  return 'usb';
}

function parseDsImu(data, shift) {
  return {
    gx: data.getInt16(DS_IMU_OFFSET.gyroPitch + shift, true),
    gy: data.getInt16(DS_IMU_OFFSET.gyroYaw + shift, true),
    gz: data.getInt16(DS_IMU_OFFSET.gyroRoll + shift, true),
    ts: data.getUint32(DS_IMU_OFFSET.motionTimeStamp + shift, true),
  };
}

function parseDsTouchPoints(data, offset) {
  function parseOne(position) {
    const b0 = data.getUint8(position);
    const b1 = data.getUint8(position + 1);
    const b2 = data.getUint8(position + 2);
    const b3 = data.getUint8(position + 3);
    return {
      active: !(b0 & 0x80),
      id: b0 & 0x7F,
      x: ((b2 & 0x0F) << 8) | b1,
      y: (b3 << 4) | ((b2 & 0xF0) >> 4),
    };
  }
  return { t0: parseOne(offset), t1: parseOne(offset + 4) };
}

export function createDualSenseHid({
  isNativeApp,
  log,
  logDebug,
  onInput,
  onConnectionChange,
  onCalibration,
  onDisconnected,
  showDsStatus,
}) {
  let device = null;
  let connectionType = null;
  let outputSeq = 0;
  let outputTimer = null;
  let outputReportCount = 0;
  const seenReports = new Set();

  async function sendBtOutputReport() {
    if (!device || connectionType !== 'bluetooth') return;
    try {
      const data = new Uint8Array(77);
      data[0] = (outputSeq & 0xF) << 4;
      outputSeq = (outputSeq + 1) & 0xF;
      data[1] = 0x10;
      data[2] = 0xFF;
      data[3] = 0xF7;
      const crc = dsCrc32([0xa2, 0x31], data.subarray(0, 73));
      data[73] = crc & 0xFF;
      data[74] = (crc >>> 8) & 0xFF;
      data[75] = (crc >>> 16) & 0xFF;
      data[76] = (crc >>> 24) & 0xFF;
      await device.sendReport(0x31, data);
      outputReportCount++;
      if (outputReportCount === 1 || outputReportCount === 4) {
        logDebug(`[DS diag] BT output report sent OK (count=${outputReportCount}) crc=0x${crc.toString(16).padStart(8, '0')}`);
      }
    } catch (err) {
      logDebug(`[DS diag] BT output report FAILED: ${err.message}`);
    }
  }

  async function loadGyroCalibration(controller) {
    let calibration = null;
    try {
      calibration = parseDsGyroCalibration(await controller.receiveFeatureReport(0x05));
    } catch (err) {
      logDebug(`[DS gyro] receiveFeatureReport(0x05) failed: ${err.message}`);
    }
    if (!calibration) {
      log('[DualSense] Gyro calibration unavailable – using default scale');
      return { bias: [0, 0, 0], scale: [DS_GYRO_DEFAULT_SCALE, DS_GYRO_DEFAULT_SCALE, DS_GYRO_DEFAULT_SCALE] };
    }
    logDebug(`[DS gyro] calibration bias=${calibration.bias.join(',')} ` +
             `scale(°/s/LSB)=${calibration.scale.map(v => (v * 180 / Math.PI).toFixed(4)).join(',')}`);
    return calibration;
  }

  function emitInput(data, shift) {
    const stickOffset = shift;
    const btnOffset = shift;
    const touchOffset = 32 + shift;
    onInput({
      stickLX: data.getUint8(stickOffset),
      stickLY: data.getUint8(stickOffset + 1),
      stickRX: data.getUint8(stickOffset + 2),
      stickRY: data.getUint8(stickOffset + 3),
      trigL: data.getUint8(stickOffset + 4),
      trigR: data.getUint8(stickOffset + 5),
      btn0: data.getUint8(7 + btnOffset),
      btn1: data.getUint8(8 + btnOffset),
      btn2: data.getUint8(9 + btnOffset),
      touchPoints: parseDsTouchPoints(data, touchOffset),
      imu: parseDsImu(data, shift),
    });
  }

  function onInputReport(event) {
    const { reportId, data } = event;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const key = `${reportId}:${view.byteLength}`;
    if (!seenReports.has(key)) {
      seenReports.add(key);
      const raw = Array.from({ length: Math.min(16, view.byteLength) },
        (_, i) => view.getUint8(i).toString(16).padStart(2, '0')).join(' ');
      logDebug(`[DS diag] NEW report id=0x${reportId.toString(16).padStart(2, '0')} size=${view.byteLength}` +
          ` connType=${connectionType} outputSent=${outputReportCount} raw[0..15]: ${raw}`);
    }

    if (connectionType === 'usb' && reportId === 0x01) {
      if (view.byteLength < DS_USB_REPORT_SIZE) {
        logDebug(`[DS diag] USB report too short: ${view.byteLength} < ${DS_USB_REPORT_SIZE}`);
        return;
      }
      emitInput(view, 0);
    } else if (connectionType === 'bluetooth' && reportId === 0x31) {
      if (view.byteLength < DS_BT_REPORT_SIZE) {
        logDebug(`[DS diag] BT full report too short: ${view.byteLength} < ${DS_BT_REPORT_SIZE}`);
        return;
      }
      emitInput(view, 1);
    } else {
      logDebug(`[DS diag] unhandled report id=0x${reportId.toString(16).padStart(2, '0')} size=${view.byteLength} connType=${connectionType}`);
    }
  }

  async function tryConnect() {
    if (isNativeApp) return false;
    if (device) return true;
    try {
      const devices = await navigator.hid.getDevices();
      const controller = devices.find(candidate =>
        candidate.vendorId === SONY_VID &&
        (candidate.productId === DS_PID || candidate.productId === DS_EDGE_PID)
      );
      if (!controller) return false;

      await controller.open();
      device = controller;
      connectionType = detectDsConnectionType(controller);
      log(`DualSense HID opened: ${controller.productName} (${connectionType})`);
      showDsStatus(`Connected (${connectionType})`);
      onConnectionChange(connectionType);

      const calibration = await loadGyroCalibration(controller);
      onCalibration(calibration);

      if (connectionType === 'bluetooth') {
        await sendBtOutputReport();
        outputTimer = setInterval(sendBtOutputReport, 250);
      }

      controller.addEventListener('inputreport', onInputReport);
      onConnectionChange(connectionType);
      return true;
    } catch (err) {
      log(`DualSense HID error: ${err.message}`);
      return false;
    }
  }

  async function requestDevice() {
    try {
      const devices = await navigator.hid.requestDevice({ filters: DS_HID_FILTERS });
      if (devices.length > 0) await tryConnect();
    } catch (err) {
      log(`DualSense request failed: ${err.message}`);
    }
  }

  async function close() {
    if (isNativeApp || !device) return;
    if (outputTimer !== null) { clearInterval(outputTimer); outputTimer = null; }
    device.removeEventListener('inputreport', onInputReport);
    await device.close().catch(() => {});
    device = null;
    connectionType = null;
    outputSeq = 0;
    outputReportCount = 0;
    onCalibration(null);
    onConnectionChange(null);
    onDisconnected();
    log('DualSense HID closed');
    showDsStatus('–');
  }

  return {
    tryConnect,
    requestDevice,
    close,
    isConnected: () => device !== null,
  };
}

// ---------------------------------------------------------------------------
// DualSense input shared by WebHID and the Android native bridge
// ---------------------------------------------------------------------------

// Threshold for considering a trigger pressed.
const TRIGGER_THRESHOLD = 0.1;

// Virtual controllers
const DS_TP_WIDTH    = 1920;
const DS_TP_HEIGHT   = 942;
const DS_TP_CENTER_X = DS_TP_WIDTH / 2;
const DS_CONTROLLER_DEFAULT_DEPTH = -0.3;  // Default camera-local Z position of the virtual controllers (m).
function defaultDsControllerPosition() {
  return {
    left: { x: 0, y: 0, z: DS_CONTROLLER_DEFAULT_DEPTH },
    right: { x: 0, y: 0, z: DS_CONTROLLER_DEFAULT_DEPTH },
  };
}

// Maps DualSense gyro axes [pitch(X), yaw(Y), roll(Z)] to client space: [source index, sign].
const DS_GYRO_AXIS_MAP = { x: [0, +1], y: [1, +1], z: [2, +1] };
// 'view': rotate about head/view axes (headQuat × gyro × base); 'local': about controller axes.
const DS_GYRO_COMPOSE_MODE = 'view';
const DS_GYRO_DEADBAND     = 0.5 * Math.PI / 180;  // rad/s; suppresses drift while at rest.
const DS_GYRO_MAX_DT       = 0.1;                  // s; skip integration across report gaps.
const DS_GYRO_GAIN           = 2.0;                  // Apparent rotation = gyro offset angle × gain (linear region).
const DS_GYRO_MAX_VIEW_ANGLE = Math.PI / 2;          // Per-axis asymptotic limit of the apparent rotation.
const DS_GYRO_KNEE_ANGLE     = Math.PI / 3;          // Apparent angle where soft saturation starts (0 = pure tanh).
const DS_GYRO_SAFETY_ANGLE   = 150 * Math.PI / 180;  // Max total angle of dsGyroOffsetQuat; keeps log map away from 180°.
const DS_MOTION_TS_PER_SEC = 3e6;                  // Motion timestamp unit: 1/3 µs.
// Fallback when calibration is unavailable: ±2000 °/s full scale.

function quatNormalize(q) {
  const n = Math.hypot(q.w, q.x, q.y, q.z);
  return n > 0 ? { w: q.w / n, x: q.x / n, y: q.y / n, z: q.z / n } : { w: 1, x: 0, y: 0, z: 0 };
}

/** Unit quaternion -> rotation vector (axis × angle, rad), using the w >= 0 hemisphere. */
function quatToRotVec(q) {
  const s = q.w < 0 ? -1 : 1;
  const w = s * q.w, x = s * q.x, y = s * q.y, z = s * q.z;
  const n = Math.hypot(x, y, z);
  if (n < 1e-9) return { x: 2 * x, y: 2 * y, z: 2 * z };
  const k = 2 * Math.atan2(n, w) / n;
  return { x: x * k, y: y * k, z: z * k };
}

/** Rotation vector (rad) -> unit quaternion. */
function rotVecToQuat(r) {
  const th = Math.hypot(r.x, r.y, r.z);
  if (th < 1e-9) return quatNormalize({ w: 1, x: r.x / 2, y: r.y / 2, z: r.z / 2 });
  const k = Math.sin(th / 2) / th;
  return { w: Math.cos(th / 2), x: r.x * k, y: r.y * k, z: r.z * k };
}

function limitDsGyroOffsetAngle(q) {
  const r = quatToRotVec(q);
  const th = Math.hypot(r.x, r.y, r.z);
  if (th <= DS_GYRO_SAFETY_ANGLE) return q;
  const k = DS_GYRO_SAFETY_ANGLE / th;
  return rotVecToQuat({ x: r.x * k, y: r.y * k, z: r.z * k });
}

/** Per-axis apparent angle: linear gain up to the knee, then tanh toward DS_GYRO_MAX_VIEW_ANGLE. */
function dsGyroViewAngle(v) {
  const u = DS_GYRO_GAIN * v;
  const a = Math.abs(u);
  if (a <= DS_GYRO_KNEE_ANGLE) return u;
  const span = DS_GYRO_MAX_VIEW_ANGLE - DS_GYRO_KNEE_ANGLE;
  return Math.sign(u) * (DS_GYRO_KNEE_ANGLE + span * Math.tanh((a - DS_GYRO_KNEE_ANGLE) / span));
}

/** Maps the stored gyro offset (DualSense orientation) to the rotation applied to the virtual controller. */
function dsGyroViewQuat(q) {
  const r = quatToRotVec(q);
  return rotVecToQuat({ x: dsGyroViewAngle(r.x), y: dsGyroViewAngle(r.y), z: dsGyroViewAngle(r.z) });
}

function normStick(v)   { return (2 * v) / 0xFF - 1.0; }
function normTrigger(v) { return v / 0xFF; }

// ── Virtual 6DoF ──────────────────────────────────────────────────────────

const DS_OPTIONS_LONG_PRESS_MS = 2000;
const DS_6DOF_MOVE_SPEED   = 1.5;   // m/s (time-based)
const DS_6DOF_ROTATE_SPEED = 2.0;   // rad/s (time-based)
const DS_STICK_DEADZONE    = 0.12;
const DS_DPAD_MOVE_SPEED   = 1.5;   // m/s (time-based)
const DS_TP_DOUBLE_CLICK_MS = 400;  // Max interval between touchpad clicks for a double click.

// ── Quaternion utilities ──────────────────────────────────────────────────

function yawPitchToQuat(yaw, pitch) {
  const cy = Math.cos(yaw * 0.5),   sy = Math.sin(yaw * 0.5);
  const cp = Math.cos(pitch * 0.5), sp = Math.sin(pitch * 0.5);
  return { w: cy*cp, x: cy*sp, y: sy*cp, z: -sy*sp };
}

function quatMultiply(q1, q2) {
  return {
    w: q1.w*q2.w - q1.x*q2.x - q1.y*q2.y - q1.z*q2.z,
    x: q1.w*q2.x + q1.x*q2.w + q1.y*q2.z - q1.z*q2.y,
    y: q1.w*q2.y - q1.x*q2.z + q1.y*q2.w + q1.z*q2.x,
    z: q1.w*q2.z + q1.x*q2.y - q1.y*q2.x + q1.z*q2.w,
  };
}

function quatRotateVec(q, v) {
  const qv = { w: 0, x: v.x, y: v.y, z: v.z };
  const qc = { w: q.w, x: -q.x, y: -q.y, z: -q.z };
  const t  = quatMultiply(q, qv);
  const r  = quatMultiply(t, qc);
  return { x: r.x, y: r.y, z: r.z };
}

function controllerToWorldPos(localPos, headQuat, headPos) {
  const rotated = quatRotateVec(headQuat, localPos);
  return {
    x: headPos.x + rotated.x,
    y: headPos.y + rotated.y,
    z: headPos.z + rotated.z,
  };
}

/**
 * DualSense input shared by the WebHID and Android native bridge paths: Oculus Touch
 * button / axis entries, virtual 6DoF camera, touchpad virtual controllers and gyro offsets.
 */
export function createDualSense({
  isNativeApp,
  log,
  logDebug,
  showDsStatus,
  isPresentationActive,
  onVirtual6DofModeChange,
  onCameraReset,
}) {
  // DualSense state shared with the Android native bridge.
  let dsHidConnected   = false;
  let dsConnectionType = null;   // 'usb' | 'bluetooth' | null
  let dsPrevButtons    = {};     // { path: value } – for delta detection
  let dsPrevAxes       = {};     // { path: value } – for delta detection
  let dsPendingButtons = [];     // Button entries to include in the next /ws/tracking send.
  let _recenterYaw    = 0;       // headQuat yaw (radians) at the most recent recenter.
                                 // Used to align L-Stick / D-pad movement with SteamVR coordinates.
                                 // effectiveYaw = dsVirtualYaw - _recenterYaw
  // Virtual 6DoF mode
  let dsVirtual6DofMode  = false;   // Toggled by a short press of Options.
  let dsOptionsHoldStart = 0;       // Time Options was pressed (ms; 0 = not pressed).
  let dsOptionsWasHeld   = false;   // Whether the long-press threshold has been reached.
  let _dsTpClickPrev     = false;   // Previous touchpad click state.
  let _dsTpLastClickMs   = null;    // Time of the last single touchpad click (ms), for double-click detection.

  // Virtual camera orientation
  let dsVirtualPos   = { x: 0, y: 1.36, z: 0 };
  let dsVirtualYaw   = 0;   // Horizontal rotation angle (rad).
  let dsVirtualPitch = 0;   // Vertical rotation angle (rad).
  let dsLastMoveTime = 0;

  // Game loop (DPAD / stick -> time-based movement)
  let _dsDpadHeld      = { up: false, down: false, left: false, right: false };
  let _dsStickHeld     = { lx: 0, ly: 0, rx: 0, ry: 0 };  // Deadzone already applied.
  let _dsGameLoopId    = null;   // requestAnimationFrame handle
  let _dsGameLoopPrev  = null;   // performance.now() from the previous frame.

  let dsTouchToSide      = {};   // { [touchId]: 'left' | 'right' }
  let dsActiveControllers = {};  // { left?: {x,y}, right?: {x,y} }
  let dsTouchDepthMode    = false;  // false: vertical movement; true: forward/backward movement.
  let dsControllerPosition = defaultDsControllerPosition();  // Last camera-local position per side (m).
  let dsTouchPositionAnchors = {};  // Relative positioning origins, keyed by touch ID.

  // DualSense gyro -> virtual controller rotation offset.
  // One finger: live gyro offset on the 1st touched controller.
  // Two fingers: the 1st controller keeps the offset it had when the 2nd finger touched
  // (dsGyroHeldOffsetQuat); the live gyro offset (reset at that moment) goes to the 2nd controller.
  // Touch count change resets the live offset to identity, except 2 -> 1: if the 1st finger remains it
  // resumes from dsGyroHeldOffsetQuat, if the 2nd finger remains it keeps its live offset.
  // dsGyroHeldOffsetQuat itself is cleared when the count drops to 0.
  let dsTouchOrder         = [];    // Active touch IDs in the order they touched (object keys are numerically sorted).
  let dsGyroOffsetQuat     = { w: 1, x: 0, y: 0, z: 0 };
  let dsGyroTargetSide     = null;  // 'left' | 'right' | null – controller receiving the live gyro offset.
  let dsGyroHeldOffsetQuat = null;  // 1st controller's offset saved when the 2nd finger touched (null if none; kept until 0 fingers).
  let dsGyroHeldSide       = null;  // 'left' | 'right' | null – controller receiving dsGyroHeldOffsetQuat.
  let dsGyroHeldTouchId    = null;  // Touch ID owning dsGyroHeldOffsetQuat (the 1st finger).
  let dsGyroLiveTouchId    = null;  // Touch ID owning the live dsGyroOffsetQuat.
  let dsGyroPrevTouchCount = 0;
  let dsGyroPrevSensorTs   = null;  // WebHID: previous raw motion timestamp (uint32, 1/3 µs units).
  let dsGyroCalib          = null;  // WebHID: { bias: [x,y,z], scale: [x,y,z] (rad/s per LSB) }

  // Diagnostic: previous raw input state for change detection
  let _dsDiagPrev = null;

  function resetDsGyroOffset() {
    dsGyroOffsetQuat = { w: 1, x: 0, y: 0, z: 0 };
  }

  /** Controller reset (Options long press / touchpad double click): also clears the held 1st-controller offset. */
  function resetDsGyroAllOffsets() {
    resetDsGyroOffset();
    if (dsGyroHeldOffsetQuat) dsGyroHeldOffsetQuat = { w: 1, x: 0, y: 0, z: 0 };
  }

  /** Full reset on disconnect. */
  function resetDsGyroState() {
    resetDsGyroOffset();
    dsGyroHeldOffsetQuat = null;
    dsGyroHeldSide       = null;
    dsGyroHeldTouchId    = null;
    dsGyroLiveTouchId    = null;
    dsTouchToSide        = {};
    dsActiveControllers  = {};
    dsTouchDepthMode     = false;
    dsControllerPosition = defaultDsControllerPosition();
    dsTouchPositionAnchors = {};
    _dsTpClickPrev       = false;
    _dsTpLastClickMs     = null;
    dsTouchOrder         = [];
    dsGyroTargetSide     = null;
    dsGyroPrevTouchCount = 0;
    dsGyroPrevSensorTs   = null;
    dsGyroCalib          = null;
  }

  /** Composes a body-frame delta rotation into the gyro offset (shared by WebHID and native paths). */
  function dsGyroApplyDelta(dq) {
    if (dsGyroTargetSide === null) return;
    dsGyroOffsetQuat = limitDsGyroOffsetAngle(quatNormalize(quatMultiply(dsGyroOffsetQuat, dq)));
  }

  /** Integrates angular velocity (rad/s, client axes) over dtSec. */
  function dsGyroIntegrateRate(gx, gy, gz, dtSec) {
    const w = Math.hypot(gx, gy, gz);
    if (w < DS_GYRO_DEADBAND) return;
    const half = w * dtSec * 0.5;
    const s = Math.sin(half) / w;
    dsGyroApplyDelta({ w: Math.cos(half), x: gx * s, y: gy * s, z: gz * s });
  }

  /** WebHID path: convert one raw IMU sample and integrate it. */
  function handleDsGyroSample(imu) {
    const prevTs = dsGyroPrevSensorTs;
    dsGyroPrevSensorTs = imu.ts;
    if (prevTs === null || !dsGyroCalib) return;
    const dt = ((imu.ts - prevTs) >>> 0) / DS_MOTION_TS_PER_SEC;
    if (dt <= 0 || dt > DS_GYRO_MAX_DT) return;

    const raw = [imu.gx, imu.gy, imu.gz];
    const rate = i => (raw[i] - dsGyroCalib.bias[i]) * dsGyroCalib.scale[i];
    const axis = ([idx, sign]) => sign * rate(idx);
    dsGyroIntegrateRate(axis(DS_GYRO_AXIS_MAP.x), axis(DS_GYRO_AXIS_MAP.y), axis(DS_GYRO_AXIS_MAP.z), dt);
  }

  /** Applies the reset-on-count-change rule and picks the gyro target (dsTouchOrder must be up to date). */
  function updateDsGyroTarget() {
    const count = dsTouchOrder.length;
    if (count !== dsGyroPrevTouchCount) {
      const prevCount = dsGyroPrevTouchCount;
      // A 2nd finger touched: keep the 1st controller's gyro offset applied while two fingers are down.
      if (count >= 2 && prevCount < 2) {
        dsGyroHeldOffsetQuat = dsGyroOffsetQuat;
        dsGyroHeldTouchId    = dsTouchOrder[0];
      } else if (count === 0) {
        dsGyroHeldOffsetQuat = null;
        dsGyroHeldTouchId    = null;
      }
      const remainingId = dsTouchOrder[0];
      if (count === 1 && prevCount >= 2 && remainingId === dsGyroHeldTouchId && dsGyroHeldOffsetQuat) {
        // 2 -> 1, 1st finger remains: resume from its held offset.
        dsGyroOffsetQuat = dsGyroHeldOffsetQuat;
      } else if (count === 1 && prevCount >= 2 && remainingId === dsGyroLiveTouchId) {
        // 2 -> 1, 2nd finger remains: keep its live offset.
      } else {
        resetDsGyroOffset();
      }
      dsGyroPrevTouchCount = count;
    }

    const prevTarget = dsGyroTargetSide;
    const liveIndex = count >= 2 ? 1 : 0;
    dsGyroLiveTouchId = count > 0 ? dsTouchOrder[liveIndex] : null;
    dsGyroTargetSide  = count > 0 ? (dsTouchToSide[dsGyroLiveTouchId] ?? null) : null;
    dsGyroHeldSide    = (count >= 2) ? (dsTouchToSide[dsTouchOrder[0]] ?? null) : null;
    if (dsGyroTargetSide !== prevTarget) {
      logDebug(`[DS gyro] target=${dsGyroTargetSide} held=${dsGyroHeldSide} touches=${count}`);
    }
  }

  /** Returns the gyro rotation offset to compose into the given side's controller, or null. */
  function getDsGyroOffsetForSide(side) {
    if (side === dsGyroTargetSide) return dsGyroOffsetQuat;
    if (side === dsGyroHeldSide && dsGyroHeldOffsetQuat) return dsGyroHeldOffsetQuat;
    return null;
  }

  function processDsInput(stickLX, stickLY, stickRX, stickRY,
                          trigL, trigR, btn0, btn1, btn2, tp, imu = null) {
    // Do not process DS input before the user presses "Stream to XR Glasses".
    // This prevents dsPendingButtons from accumulating stale events that would
    // be flushed as phantom button presses when streaming actually starts.
    if (!isPresentationActive()) return;

    // --- Diagnostic: log on any state change ---
    const _cur = { stickLX, stickLY, stickRX, stickRY, trigL, trigR, btn0, btn1, btn2 };
    if (_dsDiagPrev === null ||
        _cur.stickLX !== _dsDiagPrev.stickLX || _cur.stickLY !== _dsDiagPrev.stickLY ||
        _cur.stickRX !== _dsDiagPrev.stickRX || _cur.stickRY !== _dsDiagPrev.stickRY ||
        _cur.trigL   !== _dsDiagPrev.trigL   || _cur.trigR   !== _dsDiagPrev.trigR   ||
        _cur.btn0    !== _dsDiagPrev.btn0    || _cur.btn1    !== _dsDiagPrev.btn1    ||
        _cur.btn2    !== _dsDiagPrev.btn2) {
      const h = v => v.toString(16).padStart(2, '0');
      logDebug(`[DS diag] LX=${stickLX} LY=${stickLY} RX=${stickRX} RY=${stickRY}` +
          ` L2=${trigL} R2=${trigR}` +
          ` btn0=0x${h(btn0)} btn1=0x${h(btn1)} btn2=0x${h(btn2)}`);
      _dsDiagPrev = _cur;
    }

    const entries = [];

    // ── Buttons ──
    pushBtnEntry(entries, btn0 & 0x20, '/user/hand/right/input/a/click');       // Cross
    pushBtnEntry(entries, btn0 & 0x40, '/user/hand/right/input/b/click');       // Circle
    pushBtnEntry(entries, btn0 & 0x10, '/user/hand/left/input/x/click');        // Square
    pushBtnEntry(entries, btn0 & 0x80, '/user/hand/left/input/y/click');        // Triangle
    pushBtnEntry(entries, btn1 & 0x01, '/user/hand/left/input/squeeze/click');  // L1
    // Also send grip/value (1.0/0.0) so games that bind squeeze/value respond to L1
    const _l1v = (btn1 & 0x01) ? 1.0 : 0.0;
    if ((dsPrevAxes['l1'] ?? -1) !== _l1v) {
      dsPrevAxes['l1'] = _l1v;
      entries.push({ path: '/user/hand/left/input/squeeze/value', value: _l1v });
    }
    pushBtnEntry(entries, btn1 & 0x02, '/user/hand/right/input/squeeze/click'); // R1
    // Also send grip/value (1.0/0.0) so games that bind squeeze/value respond to R1
    const _r1v = (btn1 & 0x02) ? 1.0 : 0.0;
    if ((dsPrevAxes['r1'] ?? -1) !== _r1v) {
      dsPrevAxes['r1'] = _r1v;
      entries.push({ path: '/user/hand/right/input/squeeze/value', value: _r1v });
    }
    // Share is not supported.
    // pushBtnEntry(entries, btn1 & 0x10, '/user/hand/left/input/menu/click'); // Share
    pushBtnEntry(entries, btn2 & 0x01, '/user/hand/left/input/menu/click');     // PS
    pushBtnEntry(entries, btn1 & 0x40, '/user/hand/left/input/thumbstick/click');  // L3
    pushBtnEntry(entries, btn1 & 0x80, '/user/hand/right/input/thumbstick/click'); // R3

    // ── Triggers ──
    const l2Val = normTrigger(trigL);
    const r2Val = normTrigger(trigR);
    pushAnalogEntry(entries, l2Val, '/user/hand/left/input/trigger/value',
                               '/user/hand/left/input/trigger/click', 'trigL');
    pushAnalogEntry(entries, r2Val, '/user/hand/right/input/trigger/value',
                               '/user/hand/right/input/trigger/click', 'trigR');

    // ── Options button (short press = 6DoF toggle / long press = reset) ──
    handleOptionsButton(!!(btn1 & 0x20));
    // ── Touchpad click: toggle vertical / depth positioning; double click: reset controller offsets ──
    handleTpClick(!!(btn2 & 0x02));

    // ── DPAD: update held state (the game loop applies time-based movement) ──
    const dpad = btn0 & 0x0F;
    const dpadUp    = (dpad === 0 || dpad === 1 || dpad === 7);
    const dpadDown  = (dpad === 3 || dpad === 4 || dpad === 5);
    const dpadLeft  = (dpad === 5 || dpad === 6 || dpad === 7);
    const dpadRight = (dpad === 1 || dpad === 2 || dpad === 3);
    _dsDpadHeld = { up: dpadUp, down: dpadDown, left: dpadLeft, right: dpadRight };

    // ── Sticks ──
    const lx = normStick(stickLX);
    const ly = normStick(stickLY);
    const rx = normStick(stickRX);
    const ry = normStick(stickRY);

    const applyDZ = v => Math.abs(v) < DS_STICK_DEADZONE ? 0 : v;
    if (dsVirtual6DofMode) {
      // Only store the deadzone-adjusted state; movement is applied by the game loop.
      _dsStickHeld = { lx: applyDZ(lx), ly: applyDZ(ly), rx: applyDZ(rx), ry: applyDZ(ry) };
    } else {
      _dsStickHeld = { lx: 0, ly: 0, rx: 0, ry: 0 };  // The game loop is unnecessary when 6DoF is off.
      pushAxisEntry(entries, lx,  '/user/hand/left/input/thumbstick/x',  'lx');
      pushAxisEntry(entries, -ly, '/user/hand/left/input/thumbstick/y',  'ly');
      pushAxisEntry(entries, rx,  '/user/hand/right/input/thumbstick/x', 'rx');
      pushAxisEntry(entries, -ry, '/user/hand/right/input/thumbstick/y', 'ry');
    }

    // ── Touchpad virtual controllers ──
    updateVirtualControllers(tp);
    // ── Gyro: integrate after the touch-count reset has been decided ──
    if (imu) handleDsGyroSample(imu);

    if (entries.length > 0) {
      dsPendingButtons = dsPendingButtons.concat(entries);
    }
  }

  function pushBtnEntry(entries, rawBit, path) {
    const val = !!rawBit;  // boolean true/false → Rust Binary(bool) → BUTTON_TYPE_BINARY
    if (dsPrevButtons[path] === val) return;
    dsPrevButtons[path] = val;
    entries.push({ path, value: val });
  }

  function pushAnalogEntry(entries, val, valuePath, clickPath, key) {
    const prev = dsPrevAxes[key] ?? 0;
    if (Math.abs(val - prev) <= 0.01) return;
    dsPrevAxes[key] = val;
    entries.push({ path: valuePath, value: val });
    const clicked = val > TRIGGER_THRESHOLD, prevClicked = prev > TRIGGER_THRESHOLD;
    if (clicked !== prevClicked)
      entries.push({ path: clickPath, value: clicked });  // boolean → Binary(bool)
  }

  function pushAxisEntry(entries, val, path, key) {
    const prev = dsPrevAxes[key] ?? 0;
    if (Math.abs(val - prev) <= 0.02) return;
    dsPrevAxes[key] = val;
    entries.push({ path, value: val });
  }

  function handleOptionsButton(pressed) {
    const now = performance.now();
    if (pressed) {
      if (dsOptionsHoldStart === 0) {
        dsOptionsHoldStart = now;
        dsOptionsWasHeld = false;
      } else if (!dsOptionsWasHeld &&
                 now - dsOptionsHoldStart >= DS_OPTIONS_LONG_PRESS_MS) {
        dsOptionsWasHeld = true;
        resetVirtual6DoFCamera();
        log('[DualSense] Camera reset (Options long press)');
      }
    } else {
      if (dsOptionsHoldStart !== 0) {
        const held = now - dsOptionsHoldStart;
        dsOptionsHoldStart = 0;
        if (!dsOptionsWasHeld && held < DS_OPTIONS_LONG_PRESS_MS) {
          dsVirtual6DofMode = !dsVirtual6DofMode;
          _dsStickHeld = { lx: 0, ly: 0, rx: 0, ry: 0 };  // Reset stick state when switching modes.
          log(`[DualSense] Virtual 6DoF mode: ${dsVirtual6DofMode ? 'ON' : 'OFF'}`);
          onVirtual6DofModeChange(dsVirtual6DofMode);
        }
        dsOptionsWasHeld = false;
      }
    }
  }

  /** Resets virtual controller position, depth, positioning mode and gyro offsets (not the camera). */
  function resetDsControllerOffsets() {
    dsTouchDepthMode = false;
    dsControllerPosition = defaultDsControllerPosition();
    dsTouchPositionAnchors = {};
    resetDsGyroAllOffsets();
  }

  function handleTpClick(pressed) {
    if (pressed && !_dsTpClickPrev) {
      const now = performance.now();
      if (_dsTpLastClickMs !== null && now - _dsTpLastClickMs <= DS_TP_DOUBLE_CLICK_MS) {
        _dsTpLastClickMs = null;  // A third click starts a new sequence.
        resetDsControllerOffsets();
        log('[DualSense] Controller offsets reset (touchpad double click)');
        _dsTpClickPrev = pressed;
        return;
      }
      _dsTpLastClickMs = now;
      dsTouchDepthMode = !dsTouchDepthMode;
      for (const id of dsTouchOrder) {
        dsTouchPositionAnchors[id] = {
          x: 0, y: 0,
          position: { ...dsControllerPosition[dsTouchToSide[id]] },
          pending: true,
        };
      }
      log(`[DualSense] Touchpad position mode: ${dsTouchDepthMode ? 'depth' : 'vertical'}`);
    }
    _dsTpClickPrev = pressed;
  }

  // ── Game loop: apply time-based movement on each frame ─────────────────────

  function startDsGameLoop() {
    if (_dsGameLoopId !== null) return;
    _dsGameLoopPrev = performance.now();
    function tick() {
      const now = performance.now();
      const dt = Math.min((now - _dsGameLoopPrev) / 1000, 0.1); // Seconds, clamped to 100 ms.
      _dsGameLoopPrev = now;

      const { up, down, left, right } = _dsDpadHeld;
      if (up || down || left || right) {
        _applyDpadMove(up, down, left, right, dt);
      }

      if (dsVirtual6DofMode) {
        const { lx, ly, rx, ry } = _dsStickHeld;
        if (lx !== 0 || ly !== 0 || rx !== 0 || ry !== 0) {
          _applyStickMove(lx, ly, rx, ry, dt);
        }
      }

      _dsGameLoopId = requestAnimationFrame(tick);
    }
    _dsGameLoopId = requestAnimationFrame(tick);
  }

  function stopDsGameLoop() {
    if (_dsGameLoopId !== null) {
      cancelAnimationFrame(_dsGameLoopId);
      _dsGameLoopId = null;
    }
    // Reset held state.
    _dsDpadHeld  = { up: false, down: false, left: false, right: false };
    _dsStickHeld = { lx: 0, ly: 0, rx: 0, ry: 0 };
  }

  function _applyStickMove(lx, ly, rx, ry, dt) {
    // Right stick: left/right = Yaw rotation, up/down = Y-axis translation
    dsVirtualYaw   -= rx * DS_6DOF_ROTATE_SPEED * dt;
    dsVirtualPos.y -= ry * DS_6DOF_MOVE_SPEED   * dt;

    // Left stick: translate in the Yaw-rotated local XZ plane
    //
    // Forward vector in SteamVR world coordinates = (-sinθ, 0, -cosθ) (correct value).
    //   dy = 0 (movement on the xz plane), ly=-1 (up), lx=+1 (right)
    //
    // The server applies the headQuat yaw at recenter time (physical device yaw ≈ _recenterYaw)
    // as an inverse transform to the coordinates of all poses.
    // The client must account for this inverse transform when calculating movement
    //   effectiveYaw = dsVirtualYaw + _recenterYaw
    // so the signs in the movement equations are correct.
    //
    // Derivation:
    //   raw_delta = (-sin(eY), 0, -cos(eY)) (correct forward delta for ly=-1)
    //   SteamVR_delta = R_y(-_recenterYaw) * raw_delta = (-sin(dsVY), 0, -cos(dsVY))
    const effectiveYaw = dsVirtualYaw + _recenterYaw;
    const cosY = Math.cos(effectiveYaw);
    const sinY = Math.sin(effectiveYaw);
    dsVirtualPos.x += ( lx * cosY + ly * sinY) * DS_6DOF_MOVE_SPEED * dt;
    dsVirtualPos.z += (-lx * sinY + ly * cosY) * DS_6DOF_MOVE_SPEED * dt;
  }

  function _applyDpadMove(up, down, left, right, dt) {
    if (up)   dsVirtualPos.y += DS_DPAD_MOVE_SPEED * dt;
    if (down) dsVirtualPos.y -= DS_DPAD_MOVE_SPEED * dt;
    // Right = (cos(eY), 0, -sin(eY)); left = (-cos(eY), 0, +sin(eY)).
    const effectiveYaw = dsVirtualYaw + _recenterYaw;
    const cosY = Math.cos(effectiveYaw);
    const sinY = Math.sin(effectiveYaw);
    if (left) {
      dsVirtualPos.x -= cosY * DS_DPAD_MOVE_SPEED * dt;
      dsVirtualPos.z += sinY * DS_DPAD_MOVE_SPEED * dt;  // Left = +sin(eY).
    }
    if (right) {
      dsVirtualPos.x += cosY * DS_DPAD_MOVE_SPEED * dt;
      dsVirtualPos.z -= sinY * DS_DPAD_MOVE_SPEED * dt;  // Right = -sin(eY).
    }
  }

  // (The old updateVirtual6DoF / updateDpadPosition were replaced by the logic above.)
  function updateVirtual6DoF(lx, ly, rx, ry) {
    // Keep as an alias for compatibility (for event-driven calls).
    const applyDZ = v => Math.abs(v) < DS_STICK_DEADZONE ? 0 : v;
    _dsStickHeld = { lx: applyDZ(lx), ly: applyDZ(ly), rx: applyDZ(rx), ry: applyDZ(ry) };
  }

  function updateDpadPosition(up, down, left, right) {
    _dsDpadHeld = { up, down, left, right };
  }

  function resetVirtual6DoFCamera() {
    dsVirtualPos   = { x: 0, y: 1.36, z: 0 };
    dsVirtualYaw   = 0;
    dsVirtualPitch = 0;
    resetDsControllerOffsets();
    // The client sends recenter: true on the next tracking send and resets its last pose.
    onCameraReset();
  }

  // ── Virtual controllers (touchpad) ───────────────────────────────────────

  function updateVirtualControllers(tp) {
    const touches  = [tp.t0, tp.t1].filter(t => t.active);
    const activeIds = new Set(touches.map(t => t.id));

    for (const touch of touches) {
      if (dsTouchToSide[touch.id] !== undefined) continue;
      if (dsTouchOrder.length === 0) {
        dsTouchToSide[touch.id] = touch.x < DS_TP_CENTER_X ? 'left' : 'right';
      } else {
        const firstSide = dsTouchToSide[dsTouchOrder[0]];
        dsTouchToSide[touch.id] = firstSide === 'left' ? 'right' : 'left';
      }
      dsTouchOrder.push(touch.id);
    }

    for (const id of Object.keys(dsTouchToSide)) {
      if (!activeIds.has(parseInt(id))) {
        const side = dsTouchToSide[id];
        delete dsTouchToSide[id];
        delete dsActiveControllers[side];
        delete dsTouchPositionAnchors[id];
      }
    }
    dsTouchOrder = dsTouchOrder.filter(id => activeIds.has(id));

    dsActiveControllers = {};
    for (const touch of touches) {
      const side = dsTouchToSide[touch.id];
      if (side) {
        dsActiveControllers[side] = { x: touch.x, y: touch.y };
        const position = dsControllerPosition[side];
        const anchor = dsTouchPositionAnchors[touch.id];
        if (anchor?.pending) {
          // Use the click report's coordinates so movement since the previous report cannot cause a jump.
          anchor.x = touch.x;
          anchor.y = touch.y;
          anchor.pending = false;
        }
        const dx = (touch.x - (anchor ? anchor.x : DS_TP_WIDTH / 2)) / DS_TP_WIDTH * 0.7;
        const dy = (touch.y - (anchor ? anchor.y : DS_TP_HEIGHT / 2)) / DS_TP_HEIGHT * 0.7;
        position.x = (anchor ? anchor.position.x : 0) + dx;
        if (dsTouchDepthMode) {
          position.z = (anchor ? anchor.position.z : DS_CONTROLLER_DEFAULT_DEPTH) + dy;
        } else {
          position.y = (anchor ? anchor.position.y : 0) - dy;
        }
      }
    }

    updateDsGyroTarget();
  }

  function buildVirtualControllerPose(headQuat, headPos) {
    const result = {};
    const zeroVel = { x: 0, y: 0, z: 0 };

    // Do not create controllers when the DualSense is disconnected.
    // WebHID connection state and native bridge connection type are separate.
    if (!dsHidConnected && !dsConnectionType) return result;

    // Base pitch offset (initially tilted upward).
    const PITCH_OFFSET = Math.PI / 3;    // +60°
    const pitchUp = { w: Math.cos(PITCH_OFFSET / 2), x: Math.sin(PITCH_OFFSET / 2), y: 0, z: 0 };

    for (const side of ['left', 'right']) {
      const tc = dsActiveControllers[side];
      let pos;
      if (tc) {
        pos = controllerToWorldPos(dsControllerPosition[side], headQuat, headPos);
      } else {
        // When the touchpad is not touched, use a fixed offset in front of and below the camera.
        // Left: -0.25 m (left), -1.0 m (down) / right: +0.25 m (right), -1.0 m (down).
        const localX = side === 'left' ? -0.25 : 0.25;
        const rotated = quatRotateVec(headQuat, { x: localX, y: -1.0, z: 0 });
        pos = {
          x: headPos.x + rotated.x,
          y: headPos.y + rotated.y,
          z: headPos.z + rotated.z,
        };
      }

      // Compose the base orientation in controller-local space.
      // Do not apply the PITCH_OFFSET when the touchpad is not touched (replace it with the identity quaternion).
      const baseQuat = tc ? pitchUp : { w: 1, x: 0, y: 0, z: 0 };
      const localOffset  = baseQuat;
      // DualSense gyro offset: live offset on the target, held offset on the 1st controller (two fingers).
      const gyroOffset = tc ? getDsGyroOffsetForSide(side) : null;
      const gyroQ = gyroOffset ? dsGyroViewQuat(gyroOffset) : null;
      let orientation;
      if (!gyroQ) {
        orientation = quatMultiply(headQuat, localOffset);
      } else if (DS_GYRO_COMPOSE_MODE === 'local') {
        orientation = quatMultiply(headQuat, quatMultiply(localOffset, gyroQ));
      } else {
        orientation = quatMultiply(headQuat, quatMultiply(gyroQ, localOffset));
      }
      const orientEntry  = { x: orientation.x, y: orientation.y, z: orientation.z, w: orientation.w };

      result[side] = {
        orientation:      orientEntry,
        position:         pos,
        linear_velocity:  zeroVel,
        angular_velocity: zeroVel,
      };
    }
    return result;
  }

  const hid = createDualSenseHid({
    isNativeApp,
    log,
    logDebug,
    showDsStatus,
    onInput: input => processDsInput(
      input.stickLX, input.stickLY, input.stickRX, input.stickRY,
      input.trigL, input.trigR, input.btn0, input.btn1, input.btn2,
      input.touchPoints, input.imu,
    ),
    onConnectionChange: connectionType => {
      dsHidConnected = connectionType !== null;
      dsConnectionType = connectionType;
      if (connectionType !== null) startDsGameLoop();
    },
    onCalibration: calibration => { dsGyroCalib = calibration; },
    onDisconnected: () => {
      dsOptionsHoldStart = 0;
      dsPrevButtons = {};
      dsPrevAxes = {};
      dsPendingButtons = [];
      _dsDiagPrev = null;
      resetDsGyroState();
      stopDsGameLoop();
    },
  });

  // ── Android native bridge ────────────────────────────────────────────────

  /**
   * Java DualSenseInputProcessor callback.
   * Includes touchpad data (available through SOURCE_TOUCHPAD over Bluetooth).
   */
  function handleNativeInput(
      stickLX, stickLY, stickRX, stickRY,
      trigL, trigR, btn0, btn1, btn2,
      tp0Active, tp0x, tp0y,
      tp1Active, tp1x, tp1y,
      tp0Id = 0, tp1Id = 1   // MotionEvent pointer IDs (stable per finger).
  ) {
    const tp = {
      t0: { active: !!tp0Active, id: tp0Id, x: tp0x, y: tp0y },
      t1: { active: !!tp1Active, id: tp1Id, x: tp1x, y: tp1y },
    };
    processDsInput(stickLX, stickLY, stickRX, stickRY, trigL, trigR, btn0, btn1, btn2, tp);
  }

  /**
   * Java DualSenseGyroRelay callback (~60 Hz) with the body-frame rotation accumulated
   * since the previous call (unit quaternion, same axes as the WebHID path).
   */
  function handleNativeGyroDelta(qw, qx, qy, qz) {
    if (!isPresentationActive()) return;
    dsGyroApplyDelta({ w: qw, x: qx, y: qy, z: qz });
  }

  function handleNativeConnected(connectionType) {
    dsHidConnected = false;
    dsConnectionType = connectionType || 'bluetooth';
    log(`DualSense connected via native bridge (${dsConnectionType})`);
    showDsStatus(`Connected (${dsConnectionType})`);
    startDsGameLoop();
  }

  function handleNativeDisconnected() {
    dsHidConnected = false;
    dsConnectionType   = null;
    dsPrevButtons      = {};
    dsPrevAxes         = {};
    dsPendingButtons   = [];
    resetDsGyroState();
    stopDsGameLoop();
    log('DualSense disconnected (native bridge)');
    showDsStatus('–');
  }

  // ── Tracking interface ───────────────────────────────────────────────────

  /** Composes the virtual camera with the head orientation from the IMU. */
  function composeHeadPose(qw, qx, qy, qz) {
    const position = { x: dsVirtualPos.x, y: dsVirtualPos.y, z: dsVirtualPos.z };
    const virtualQuat = yawPitchToQuat(dsVirtualYaw, dsVirtualPitch);
    return {
      position,
      orientation: quatMultiply(virtualQuat, { x: qx, y: qy, z: qz, w: qw }),
      yaw: dsVirtualYaw,
      pitch: dsVirtualPitch,
    };
  }

  /** Returns the button / axis entries queued since the previous call and clears the queue. */
  function takePendingButtons() {
    const buttons = dsPendingButtons;
    dsPendingButtons = [];
    return buttons;
  }

  function resetVirtual6DofMode() {
    if (dsVirtual6DofMode) {
      dsVirtual6DofMode = false;
      _dsStickHeld = { lx: 0, ly: 0, rx: 0, ry: 0 };
      log('[DualSense] Virtual 6DoF mode reset on disconnect');
    }
  }

  return {
    tryConnect: hid.tryConnect,
    requestDevice: hid.requestDevice,
    close: hid.close,
    handleNativeInput,
    handleNativeGyroDelta,
    handleNativeConnected,
    handleNativeDisconnected,
    composeHeadPose,
    buildControllerPoses: buildVirtualControllerPose,
    takePendingButtons,
    setRecenterYaw: yaw => { _recenterYaw = yaw; },
    isVirtual6DofMode: () => dsVirtual6DofMode,
    resetVirtual6DofMode,
    resetVirtualCamera: resetVirtual6DoFCamera,
  };
}
