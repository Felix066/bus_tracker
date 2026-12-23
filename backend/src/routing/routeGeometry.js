// backend/src/routing/routeGeometry.js
// Pure geometry helpers for Phase 4 (nearest-segment projection, monotonic
// remaining route generation) and Phase 7 (persistent deviation detection).

const { haversineMeters, getGpsConfig } = require('./gpsConfig');

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const EARTH_RADIUS_M = 6371000;

function bearingDeg(lat1, lng1, lat2, lng2) {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dLambda = (lng2 - lng1) * DEG_TO_RAD;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360;
}

function headingDiffDeg(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const diff = Math.abs(((a - b) % 360 + 540) % 360 - 180);
  return diff;
}

/**
 * Normalize route geometry into [[lat, lng], ...] and compute cumulative distances.
 * Never mutates the input array.
 */
function normalizeRouteGeometry(coords) {
  if (!Array.isArray(coords) || coords.length < 2) {
    return { points: [], cumDistM: [], totalM: 0 };
  }
  const points = [];
  for (const pt of coords) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lat = Number(pt[0]);
    const lng = Number(pt[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    points.push([lat, lng]);
  }
  if (points.length < 2) {
    return { points: [], cumDistM: [], totalM: 0 };
  }
  const cumDistM = [0];
  let totalM = 0;
  for (let i = 1; i < points.length; i++) {
    totalM += haversineMeters(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
    cumDistM.push(totalM);
  }
  return { points, cumDistM, totalM };
}

/**
 * Equirectangular local projection of (lat, lng) onto segment A->B.
 * Returns clamped t in [0, 1], projected [lat, lng], distance in metres, and segment bearing.
 */
function projectPointToSegment(lat, lng, aLat, aLng, bLat, bLng) {
  const refLatRad = ((aLat + bLat) / 2) * DEG_TO_RAD;
  const cosRef = Math.cos(refLatRad);

  const toXY = (pLat, pLng) => [
    (pLng - aLng) * DEG_TO_RAD * EARTH_RADIUS_M * cosRef,
    (pLat - aLat) * DEG_TO_RAD * EARTH_RADIUS_M
  ];

  const [px, py] = toXY(lat, lng);
  const [bx, by] = toXY(bLat, bLng);
  const segLenSq = bx * bx + by * by;

  let t = 0;
  if (segLenSq > 0) {
    t = (px * bx + py * by) / segLenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }

  const projLat = aLat + t * (bLat - aLat);
  const projLng = aLng + t * (bLng - aLng);
  const distanceM = haversineMeters(lat, lng, projLat, projLng);
  const segBearing = bearingDeg(aLat, aLng, bLat, bLng);
  const segLenM = haversineMeters(aLat, aLng, bLat, bLng);

  return {
    t,
    projectedPoint: [projLat, projLng],
    distanceM,
    segBearing,
    segLenM,
    alongSegM: t * segLenM
  };
}

/**
 * Match a reliable GPS fix onto saved road geometry using nearest-segment
 * projection, heading/parallel-road weighting, monotonic progress, and jump protection.
 */
function matchPointToRoute(routeCoords, state, config = getGpsConfig()) {
  const { points, cumDistM, totalM } = normalizeRouteGeometry(routeCoords);
  if (points.length < 2 || totalM <= 0) {
    return { matched: false, rejectedReason: 'invalid_route', totalM: 0 };
  }

  const prevProgressM = Math.max(0, Number(state.prevProgressM) || 0);
  const prevSegIdx = Math.max(0, Math.min(points.length - 2, Number(state.prevSegmentIndex) || 0));
  const heading = (state.headingDeg !== undefined && state.headingDeg !== null && Number.isFinite(Number(state.headingDeg)))
    ? Number(state.headingDeg)
    : null;
  const dtSec = Number(state.timeDeltaSec) > 0 ? Number(state.timeDeltaSec) : 30;
  // Plausible max forward jump along route between accepted updates
  const maxAdvanceM = Math.max(250, ((config.maxSpeedKmh / 3.6) * dtSec) * config.maxRouteAdvanceFactor);

  // Search forward from prevSegIdx to avoid backward oscillation at intersections/loops
  let best = null;
  for (let i = prevSegIdx; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const proj = projectPointToSegment(state.lat, state.lng, a[0], a[1], b[0], b[1]);
    const candidateProgressM = cumDistM[i] + proj.alongSegM;

    // Penalize opposite-direction parallel roads when heading is known
    let score = proj.distanceM;
    let hDiff = 0;
    if (heading !== null && proj.segLenM > 3) {
      hDiff = headingDiffDeg(heading, proj.segBearing);
      if (hDiff > 110) {
        score += 60;
      } else if (hDiff > 70) {
        score += 20;
      }
    }

    // Mild preference for closer forward progress to disambiguate intersections
    const forwardDeltaM = Math.max(0, candidateProgressM - prevProgressM);
    if (forwardDeltaM > maxAdvanceM) {
      score += 500 + (forwardDeltaM - maxAdvanceM) * 0.5;
    } else {
      score += forwardDeltaM * 0.02;
    }

    if (!best || score < best.score) {
      best = {
        score,
        segmentIndex: i,
        distanceM: proj.distanceM,
        projectedPoint: proj.projectedPoint,
        segBearing: proj.segBearing,
        headingDiff: hDiff,
        candidateProgressM,
        forwardDeltaM
      };
    }
  }

  if (!best) {
    return { matched: false, rejectedReason: 'no_segment', totalM };
  }

  // Enforce distance-to-route threshold (plus GPS accuracy slack capped reasonably)
  const accSlack = Number.isFinite(Number(state.accuracyM)) ? Math.min(25, Math.max(0, Number(state.accuracyM) * 0.5)) : 0;
  const maxSnapM = config.maxRouteSnapDistanceM + accSlack;
  if (best.distanceM > maxSnapM) {
    return {
      matched: false,
      offRoute: true,
      rejectedReason: 'off_route',
      distanceFromRouteM: Math.round(best.distanceM * 10) / 10,
      progressM: prevProgressM,
      progressFraction: totalM > 0 ? Math.min(1, prevProgressM / totalM) : 0,
      segmentIndex: prevSegIdx,
      totalM
    };
  }

  // Prevent large GPS jump from skipping a huge section of the route
  if (prevProgressM > 0 && best.forwardDeltaM > maxAdvanceM) {
    return {
      matched: false,
      offRoute: false,
      rejectedReason: 'route_jump_capped',
      distanceFromRouteM: Math.round(best.distanceM * 10) / 10,
      progressM: prevProgressM,
      progressFraction: Math.min(1, prevProgressM / totalM),
      segmentIndex: prevSegIdx,
      totalM
    };
  }

  // Enforce strictly monotonic progress (never jump backwards)
  const progressM = Math.max(prevProgressM, Math.min(totalM, best.candidateProgressM));
  const segmentIndex = best.candidateProgressM >= prevProgressM ? best.segmentIndex : prevSegIdx;
  const progressFraction = totalM > 0 ? Math.min(1, Math.max(0, progressM / totalM)) : 0;

  return {
    matched: true,
    offRoute: false,
    progressM: Math.round(progressM * 10) / 10,
    progressFraction: Math.round(progressFraction * 10000) / 10000,
    segmentIndex,
    distanceFromRouteM: Math.round(best.distanceM * 10) / 10,
    projectedPoint: best.projectedPoint,
    segBearing: Math.round(best.segBearing * 10) / 10,
    headingDiff: Math.round(best.headingDiff * 10) / 10,
    totalM: Math.round(totalM * 10) / 10
  };
}

/**
 * Build remaining route polyline [projectedPoint, ...futureVertices]
 * WITHOUT mutating the original saved route geometry.
 */
function buildRemainingRoute(routeCoords, segmentIndex, projectedPoint) {
  const { points } = normalizeRouteGeometry(routeCoords);
  if (points.length < 2) return [];
  const safeIdx = Math.max(0, Math.min(points.length - 2, Number(segmentIndex) || 0));
  const startPt = Array.isArray(projectedPoint) && projectedPoint.length >= 2
    ? [Number(projectedPoint[0]), Number(projectedPoint[1])]
    : points[safeIdx];
  const tail = points.slice(safeIdx + 1).map((p) => [p[0], p[1]]);
  return [startPt, ...tail];
}

/**
 * Evaluate persistent deviation state (Phase 7).
 * Only reliable (good/acceptable) off-route readings increment deviationCount.
 */
function evaluateDeviation(matchResult, tripState = {}, nowMs = Date.now(), config = getGpsConfig()) {
  const prevCount = Math.max(0, Number(tripState.deviation_count) || 0);
  const routeVersion = Number(tripState.route_version) || 0;
  const lastRerouteMs = tripState.last_reroute_at ? new Date(tripState.last_reroute_at).getTime() : 0;
  const reroutesDone = Math.max(0, routeVersion - 1);

  if (matchResult.matched && !matchResult.offRoute) {
    return {
      deviationCount: 0,
      deviationDetected: false,
      shouldReroute: false,
      deviationDetectedAt: null
    };
  }

  if (matchResult.offRoute && (matchResult.distanceFromRouteM || 0) > config.deviationThresholdM) {
    const newCount = prevCount + 1;
    const confirmed = newCount >= config.deviationConfirmCount;
    const cooldownOk = !lastRerouteMs || (nowMs - lastRerouteMs) >= config.rerouteCooldownMs;
    const underCap = reroutesDone < config.maxReroutesPerTrip;
    return {
      deviationCount: newCount,
      deviationDetected: confirmed,
      shouldReroute: Boolean(confirmed && cooldownOk && underCap),
      deviationDetectedAt: confirmed ? (tripState.deviation_detected_at || new Date(nowMs).toISOString()) : null
    };
  }

  return {
    deviationCount: prevCount,
    deviationDetected: prevCount >= config.deviationConfirmCount,
    shouldReroute: false,
    deviationDetectedAt: tripState.deviation_detected_at || null
  };
}

module.exports = {
  bearingDeg,
  headingDiffDeg,
  normalizeRouteGeometry,
  projectPointToSegment,
  matchPointToRoute,
  buildRemainingRoute,
  evaluateDeviation
};
