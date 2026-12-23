// backend/src/routing/gpsConfig.js
// Single source of truth for configurable, non-overlapping GPS accuracy tiers
// and reliability thresholds (Phase 5 & Phase 6).

function numEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function getGpsConfig(overrides = {}) {
  const goodMaxM = overrides.goodMaxM ?? numEnv('GPS_ACC_GOOD_MAX_M', 15);
  const acceptableMaxM = Math.max(goodMaxM, overrides.acceptableMaxM ?? numEnv('GPS_ACC_ACCEPTABLE_MAX_M', 30));
  const poorMaxM = Math.max(acceptableMaxM, overrides.poorMaxM ?? numEnv('GPS_ACC_POOR_MAX_M', 50));

  return {
    // Non-overlapping interval boundaries:
    //   invalid:    missing, null, NaN, non-finite, or < 0
    //   good:       0 <= accuracy <= goodMaxM
    //   acceptable: goodMaxM < accuracy <= acceptableMaxM
    //   poor:       acceptableMaxM < accuracy <= poorMaxM
    //   very_poor:  accuracy > poorMaxM
    goodMaxM,
    acceptableMaxM,
    poorMaxM,
    maxSpeedKmh: overrides.maxSpeedKmh ?? numEnv('GPS_MAX_SPEED_KMH', 120),
    maxJumpMetersShortWindow: overrides.maxJumpMetersShortWindow ?? numEnv('GPS_MAX_JUMP_METERS', 3000),
    shortWindowSec: overrides.shortWindowSec ?? numEnv('GPS_JUMP_WINDOW_SEC', 10),
    maxRouteAdvanceFactor: overrides.maxRouteAdvanceFactor ?? numEnv('GPS_MAX_ADVANCE_FACTOR', 2.0),
    maxRouteSnapDistanceM: overrides.maxRouteSnapDistanceM ?? numEnv('ROUTE_SNAP_MAX_M', 80),
    deviationThresholdM: overrides.deviationThresholdM ?? numEnv('ROUTE_DEVIATION_THRESHOLD_M', 80),
    deviationConfirmCount: overrides.deviationConfirmCount ?? numEnv('ROUTE_DEVIATION_CONFIRM_COUNT', 3),
    rerouteCooldownMs: overrides.rerouteCooldownMs ?? numEnv('ROUTE_REROUTE_COOLDOWN_MS', 120000),
    maxReroutesPerTrip: overrides.maxReroutesPerTrip ?? numEnv('ROUTE_MAX_REROUTES_PER_TRIP', 5),
    staleGpsMs: overrides.staleGpsMs ?? numEnv('GPS_STALE_THRESHOLD_MS', 120000),
    maxFutureSkewMs: overrides.maxFutureSkewMs ?? numEnv('GPS_MAX_FUTURE_SKEW_MS', 60000)
  };
}

/**
 * Classify a GPS accuracy reading (in metres) into a strictly non-overlapping tier.
 */
function classifyAccuracy(accuracy, config = getGpsConfig()) {
  if (accuracy === undefined || accuracy === null || accuracy === '') {
    return { tier: 'invalid', reliableForRoute: false, valid: false, value: null };
  }
  const value = Number(accuracy);
  if (!Number.isFinite(value) || value < 0) {
    return { tier: 'invalid', reliableForRoute: false, valid: false, value: null };
  }
  if (value <= config.goodMaxM) {
    return { tier: 'good', reliableForRoute: true, valid: true, value };
  }
  if (value <= config.acceptableMaxM) {
    return { tier: 'acceptable', reliableForRoute: true, valid: true, value };
  }
  if (value <= config.poorMaxM) {
    return { tier: 'poor', reliableForRoute: false, valid: true, value };
  }
  return { tier: 'very_poor', reliableForRoute: false, valid: true, value };
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Validate a GPS fix against sequence numbers, timestamps, accuracy tiers,
 * staleness, speed limits, and teleport jumps.
 */
function validateGpsFix(fix, prevState = {}, nowMs = Date.now(), config = getGpsConfig()) {
  const lat = Number(fix.lat);
  const lng = Number(fix.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { accepted: false, ignoreAsStale: false, reliableForRoute: false, reason: 'invalid_coordinates', accuracyInfo: classifyAccuracy(fix.accuracy, config) };
  }

  const accuracyInfo = classifyAccuracy(fix.accuracy, config);

  // Sequence number validation (reject out-of-order replays)
  const rawSeq = fix.clientSeq;
  const hasSeq = rawSeq !== undefined && rawSeq !== null && rawSeq !== '';
  const clientSeq = hasSeq ? Number(rawSeq) : null;
  if (hasSeq && (!Number.isInteger(clientSeq) || clientSeq < 0)) {
    return { accepted: false, ignoreAsStale: true, reliableForRoute: false, reason: 'invalid_seq', accuracyInfo };
  }
  const prevSeq = Number.isFinite(Number(prevState.lastSeq)) ? Number(prevState.lastSeq) : 0;
  if (hasSeq && prevSeq > 0 && clientSeq <= prevSeq) {
    return { accepted: false, ignoreAsStale: true, reliableForRoute: false, reason: 'out_of_order_seq', accuracyInfo };
  }

  // Recorded timestamp validation (staleness & out-of-order check)
  let recordedMs = nowMs;
  if (fix.recordedAt) {
    const parsed = new Date(fix.recordedAt).getTime();
    if (!Number.isFinite(parsed)) {
      return { accepted: false, ignoreAsStale: true, reliableForRoute: false, reason: 'invalid_timestamp', accuracyInfo };
    }
    recordedMs = parsed;
    if (recordedMs > nowMs + config.maxFutureSkewMs) {
      return { accepted: false, ignoreAsStale: true, reliableForRoute: false, reason: 'future_timestamp', accuracyInfo };
    }
  }

  const ageMs = Math.max(0, nowMs - recordedMs);
  if (fix.recordedAt && ageMs > config.staleGpsMs) {
    return {
      accepted: false,
      ignoreAsStale: true,
      reliableForRoute: false,
      reason: 'stale_gps',
      ageMs,
      recordedAtIso: new Date(recordedMs).toISOString(),
      accuracyInfo
    };
  }

  const prevAtMs = prevState.lastRecordedAt ? new Date(prevState.lastRecordedAt).getTime() : 0;
  if (prevAtMs > 0 && fix.recordedAt && recordedMs < prevAtMs) {
    return {
      accepted: false,
      ignoreAsStale: true,
      reliableForRoute: false,
      reason: 'out_of_order_timestamp',
      recordedAtIso: new Date(recordedMs).toISOString(),
      accuracyInfo
    };
  }

  // Speed & jump detection against previous accepted live position
  let impliedSpeedKmh = (typeof fix.speedKmh === 'number' && Number.isFinite(fix.speedKmh) && fix.speedKmh >= 0) ? fix.speedKmh : 0;
  let distanceFromPrevM = 0;
  let timeDeltaSec = 0;
  let jumpRejected = false;

  const hasPrevPos = Number.isFinite(prevState.prevLat) && Number.isFinite(prevState.prevLng) && prevAtMs > 0;
  if (hasPrevPos) {
    timeDeltaSec = (recordedMs - prevAtMs) / 1000;
    distanceFromPrevM = haversineMeters(prevState.prevLat, prevState.prevLng, lat, lng);
    if (timeDeltaSec > 0 && timeDeltaSec < 120) {
      const calcSpeed = (distanceFromPrevM / timeDeltaSec) * 3.6;
      if (distanceFromPrevM > config.maxJumpMetersShortWindow && timeDeltaSec <= config.shortWindowSec && calcSpeed > 180) {
        jumpRejected = true;
      } else if (calcSpeed > config.maxSpeedKmh && distanceFromPrevM > 150) {
        jumpRejected = true;
      }
      if (!fix.speedKmh || fix.speedKmh <= 0) {
        impliedSpeedKmh = Math.round(calcSpeed * 10) / 10;
      }
    }
  }

  if (jumpRejected) {
    return {
      accepted: false,
      ignoreAsStale: false,
      reliableForRoute: false,
      reason: 'gps_jump_detected',
      distanceFromPrevM,
      impliedSpeedKmh,
      recordedAtIso: new Date(recordedMs).toISOString(),
      accuracyInfo
    };
  }

  return {
    accepted: true,
    ignoreAsStale: false,
    reliableForRoute: accuracyInfo.reliableForRoute,
    reason: accuracyInfo.reliableForRoute ? 'ok' : `accuracy_${accuracyInfo.tier}`,
    lat,
    lng,
    clientSeq: hasSeq ? clientSeq : null,
    recordedAtIso: new Date(recordedMs).toISOString(),
    recordedMs,
    ageMs,
    distanceFromPrevM,
    timeDeltaSec,
    impliedSpeedKmh,
    accuracyInfo
  };
}

module.exports = {
  getGpsConfig,
  classifyAccuracy,
  haversineMeters,
  validateGpsFix
};
