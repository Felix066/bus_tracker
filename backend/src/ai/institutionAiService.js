// backend/src/ai/institutionAiService.js
// Strictly institution-isolated AI training, fallback ETA/delay/deviation/anomaly
// predictions, trip analytics computation, and transport report generation.
//
// CORE PRIVACY & ISOLATION INVARIANT:
//   - Every training run and prediction filters strictly by institution_id.
//   - Different institutions' datasets are NEVER combined by default.
//   - When an institution lacks sufficient historical data, predictions fall back
//     cleanly to conventional physics/distance calculations.

const { haversineMeters } = require('../routing/gpsConfig');

const DEFAULT_MIN_TRAINING_SAMPLES = Number(process.env.AI_MIN_TRAINING_SAMPLES || 20);
const DEFAULT_FALLBACK_SPEED_KMH = 26;

function safeSlug(code) {
  return String(code || 'INST').toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 12) || 'INST';
}

function round(val, decimals = 2) {
  if (!Number.isFinite(val)) return 0;
  const p = 10 ** decimals;
  return Math.round(val * p) / p;
}

/**
 * Compute ML-ready trip_analytics summary strictly from one institution's trip + GPS + stop arrivals.
 */
function computeTripAnalyticsRecord({ institutionId, trip, gpsPoints = [], stopArrivals = [], routeId = null }) {
  if (!institutionId || !trip || trip.institution_id !== institutionId) {
    throw new Error('Cross-institution analytics computation rejected.');
  }

  const ordered = [...gpsPoints]
    .filter((p) => p && p.institution_id === institutionId && Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude)))
    .sort((a, b) => new Date(a.recorded_at || a.created_at || 0).getTime() - new Date(b.recorded_at || b.created_at || 0).getTime());

  let distanceM = 0;
  let speedSum = 0;
  let speedCount = 0;
  let maxSpeedKmh = 0;
  let reliableCount = 0;
  let anomalyCount = 0;

  for (let i = 0; i < ordered.length; i++) {
    const pt = ordered[i];
    if (pt.is_reliable !== false) reliableCount++;
    if (pt.is_anomaly) anomalyCount++;

    const spd = Number(pt.speed_kmh);
    if (Number.isFinite(spd) && spd >= 0 && spd <= 140) {
      speedSum += spd;
      speedCount++;
      if (spd > maxSpeedKmh) maxSpeedKmh = spd;
    }

    if (i > 0) {
      const prev = ordered[i - 1];
      const segM = haversineMeters(Number(prev.latitude), Number(prev.longitude), Number(pt.latitude), Number(pt.longitude));
      if (Number.isFinite(segM) && segM >= 0 && segM < 5000) {
        distanceM += segM;
      }
    }
  }

  if (Number(trip.route_total_m) > 0 && distanceM === 0) {
    distanceM = Number(trip.route_progress_m || 0);
  }

  const startedMs = trip.started_at ? new Date(trip.started_at).getTime() : 0;
  const completedMs = trip.completed_at ? new Date(trip.completed_at).getTime() : Date.now();
  const durationSeconds = (startedMs > 0 && completedMs >= startedMs)
    ? Math.round((completedMs - startedMs) / 1000)
    : 0;

  const avgSpeedKmh = speedCount > 0
    ? round(speedSum / speedCount, 2)
    : (durationSeconds > 60 && distanceM > 100 ? round((distanceM / durationSeconds) * 3.6, 2) : 0);

  const validArrivals = (stopArrivals || []).filter((sa) => !sa.institution_id || sa.institution_id === institutionId);

  return {
    institution_id: institutionId,
    trip_id: trip.id,
    bus_id: trip.bus_id,
    route_id: routeId || trip.route_id || null,
    driver_id: trip.driver_id || null,
    trip_type: trip.trip_type === 'evening' ? 'evening' : 'morning',
    started_at: trip.started_at || null,
    completed_at: trip.completed_at || null,
    duration_seconds: durationSeconds,
    distance_m: round(distanceM, 1),
    gps_points_count: ordered.length,
    reliable_points_count: reliableCount,
    anomaly_count: anomalyCount,
    deviation_count: Math.max(0, Number(trip.deviation_count) || 0),
    avg_speed_kmh: avgSpeedKmh,
    max_speed_kmh: round(maxSpeedKmh, 2),
    delay_minutes: null,
    stop_arrivals_count: validArrivals.length,
    summary_json: {
      had_route_geometry: Array.isArray(trip.route_geometry) && trip.route_geometry.length >= 2,
      route_provider: trip.route_provider || null,
      reliable_ratio: ordered.length > 0 ? round(reliableCount / ordered.length, 3) : null,
      anomaly_ratio: ordered.length > 0 ? round(anomalyCount / ordered.length, 3) : null
    },
    updated_at: new Date().toISOString()
  };
}

/**
 * Calibrate / train an institution-specific ETA & Delay model from THAT institution's
 * completed trip analytics ONLY. Never accepts rows from another institution.
 */
function trainInstitutionEtaModel({
  institution,
  analyticsRows = [],
  existingModels = [],
  minSamples = DEFAULT_MIN_TRAINING_SAMPLES
}) {
  if (!institution || !institution.id) {
    throw new Error('Valid institution object is required for AI training.');
  }
  const instId = institution.id;
  // Defense-in-depth: strictly reject any row from another institution
  const ownRows = (analyticsRows || []).filter((r) => r && r.institution_id === instId);
  const usable = ownRows.filter((r) => Number(r.duration_seconds) >= 60 && Number(r.avg_speed_kmh) >= 3 && Number(r.avg_speed_kmh) <= 100);

  const prevVersions = (existingModels || [])
    .filter((m) => m && m.institution_id === instId && m.model_type === 'eta')
    .map((m) => Number(m.model_version) || 0);
  const nextVersion = (prevVersions.length ? Math.max(...prevVersions) : 0) + 1;
  const slug = safeSlug(institution.institution_code || institution.institution_name);
  const modelIdentifier = `wimb-${slug}-eta-v${nextVersion}`;
  const datasetVersion = `ds-${slug}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-n${usable.length}`;

  if (usable.length < minSamples) {
    return {
      institution_id: instId,
      model_identifier: modelIdentifier,
      model_type: 'eta',
      model_version: nextVersion,
      status: 'fallback_active',
      training_samples: usable.length,
      min_samples_required: minSamples,
      dataset_version: datasetVersion,
      allow_global_sharing: false,
      parameters_json: {
        baseline_speed_kmh: DEFAULT_FALLBACK_SPEED_KMH,
        morning_speed_kmh: DEFAULT_FALLBACK_SPEED_KMH,
        evening_speed_kmh: DEFAULT_FALLBACK_SPEED_KMH,
        by_bus: {},
        by_route: {}
      },
      metrics_json: {
        note: `Insufficient institution training samples (${usable.length}/${minSamples}); using conventional ETA fallback.`,
        mae_minutes: null,
        r2_score: null
      },
      trained_at: new Date().toISOString()
    };
  }

  // Compute institution-specific calibrated speed & duration baselines
  const speeds = usable.map((r) => Number(r.avg_speed_kmh));
  const meanSpeed = speeds.reduce((s, v) => s + v, 0) / speeds.length;
  const morningRows = usable.filter((r) => r.trip_type === 'morning');
  const eveningRows = usable.filter((r) => r.trip_type === 'evening');
  const morningSpeed = morningRows.length > 0
    ? morningRows.reduce((s, r) => s + Number(r.avg_speed_kmh), 0) / morningRows.length
    : meanSpeed;
  const eveningSpeed = eveningRows.length > 0
    ? eveningRows.reduce((s, r) => s + Number(r.avg_speed_kmh), 0) / eveningRows.length
    : meanSpeed;

  const byBus = {};
  const byRoute = {};
  const busGroups = new Map();
  const routeGroups = new Map();
  for (const r of usable) {
    if (r.bus_id) {
      if (!busGroups.has(r.bus_id)) busGroups.set(r.bus_id, []);
      busGroups.get(r.bus_id).push(Number(r.avg_speed_kmh));
    }
    if (r.route_id) {
      if (!routeGroups.has(r.route_id)) routeGroups.set(r.route_id, []);
      routeGroups.get(r.route_id).push(Number(r.avg_speed_kmh));
    }
  }
  for (const [bId, arr] of busGroups.entries()) {
    if (arr.length >= 2) byBus[bId] = round(arr.reduce((a, b) => a + b, 0) / arr.length, 2);
  }
  for (const [rId, arr] of routeGroups.entries()) {
    if (arr.length >= 2) byRoute[rId] = round(arr.reduce((a, b) => a + b, 0) / arr.length, 2);
  }

  // Evaluate in-sample MAE (minutes) against actual trip duration where distance exists
  const evalRows = usable.filter((r) => Number(r.distance_m) > 200);
  let maeMinutes = null;
  if (evalRows.length > 0) {
    const absErrors = evalRows.map((r) => {
      const spd = (r.route_id && byRoute[r.route_id]) || (r.bus_id && byBus[r.bus_id]) || (r.trip_type === 'evening' ? eveningSpeed : morningSpeed);
      const predMin = (Number(r.distance_m) / 1000) / Math.max(5, spd) * 60;
      const actualMin = Number(r.duration_seconds) / 60;
      return Math.abs(predMin - actualMin);
    });
    maeMinutes = round(absErrors.reduce((a, b) => a + b, 0) / absErrors.length, 2);
  }

  const avgDurationMin = round(usable.reduce((s, r) => s + Number(r.duration_seconds) / 60, 0) / usable.length, 2);
  const avgDelayMin = round(
    usable.filter((r) => Number.isFinite(Number(r.delay_minutes))).reduce((s, r) => s + Number(r.delay_minutes), 0) /
    Math.max(1, usable.filter((r) => Number.isFinite(Number(r.delay_minutes))).length),
    2
  );

  return {
    institution_id: instId,
    model_identifier: modelIdentifier,
    model_type: 'eta',
    model_version: nextVersion,
    status: 'ready',
    training_samples: usable.length,
    min_samples_required: minSamples,
    dataset_version: datasetVersion,
    allow_global_sharing: false,
    parameters_json: {
      baseline_speed_kmh: round(meanSpeed, 2),
      morning_speed_kmh: round(morningSpeed, 2),
      evening_speed_kmh: round(eveningSpeed, 2),
      avg_trip_duration_min: avgDurationMin,
      avg_delay_min: avgDelayMin,
      by_bus: byBus,
      by_route: byRoute
    },
    metrics_json: {
      mae_minutes: maeMinutes,
      evaluated_trips: evalRows.length,
      training_source: 'institution_only'
    },
    trained_at: new Date().toISOString()
  };
}

/**
 * Predict ETA using the institution's active trained model if ready, otherwise conventional fallback.
 */
function predictEta({ institutionId, institutionCode, model, busId, routeId, tripType = 'morning', distanceMeters, currentSpeedKmh = null }) {
  const distM = Math.max(0, Number(distanceMeters) || 0);
  const hasReadyModel = Boolean(model && model.institution_id === institutionId && model.status === 'ready' && model.parameters_json);
  const slug = safeSlug(institutionCode);

  let effectiveSpeedKmh = DEFAULT_FALLBACK_SPEED_KMH;
  let method = 'conventional_fallback';
  let confidence = 0.45;
  let modelIdentifier = `wimb-${slug}-conventional-fallback`;
  let modelVersion = 0;

  if (hasReadyModel) {
    const p = model.parameters_json;
    const base = (routeId && p.by_route && p.by_route[routeId])
      || (busId && p.by_bus && p.by_bus[busId])
      || (tripType === 'evening' ? p.evening_speed_kmh : p.morning_speed_kmh)
      || p.baseline_speed_kmh
      || DEFAULT_FALLBACK_SPEED_KMH;

    // Blend live speed conservatively (30%) with calibrated historical baseline (70%)
    const liveSpd = Number(currentSpeedKmh);
    effectiveSpeedKmh = (Number.isFinite(liveSpd) && liveSpd >= 5 && liveSpd <= 100)
      ? (base * 0.7 + liveSpd * 0.3)
      : base;
    method = 'institution_model';
    confidence = Math.min(0.95, round(0.65 + (Math.min(model.training_samples || 0, 100) / 100) * 0.3, 2));
    modelIdentifier = model.model_identifier;
    modelVersion = model.model_version;
  } else {
    const liveSpd = Number(currentSpeedKmh);
    effectiveSpeedKmh = (Number.isFinite(liveSpd) && liveSpd >= 5 && liveSpd <= 100)
      ? liveSpd
      : DEFAULT_FALLBACK_SPEED_KMH;
  }

  const etaSeconds = distM > 0 ? Math.max(30, Math.round((distM / 1000) / Math.max(5, effectiveSpeedKmh) * 3600)) : 0;
  const etaMinutes = distM > 0 ? Math.max(1, Math.round(etaSeconds / 60)) : 0;

  return {
    institution_id: institutionId,
    model_id: hasReadyModel ? model.id || null : null,
    model_identifier: modelIdentifier,
    model_version: modelVersion,
    prediction_type: 'eta',
    bus_id: busId || null,
    route_id: routeId || null,
    method,
    confidence,
    predicted_value_json: {
      distance_meters: round(distM, 1),
      effective_speed_kmh: round(effectiveSpeedKmh, 2),
      eta_seconds: etaSeconds,
      eta_minutes: etaMinutes,
      estimated_arrival_iso: new Date(Date.now() + etaSeconds * 1000).toISOString()
    }
  };
}

/**
 * Predict trip delay relative to historical baseline or scheduled duration.
 */
function predictDelay({ institutionId, institutionCode, model, busId, routeId, tripId = null, elapsedMinutes, remainingDistanceMeters, scheduledDurationMinutes = null }) {
  const etaPred = predictEta({
    institutionId, institutionCode, model, busId, routeId,
    distanceMeters: remainingDistanceMeters
  });
  const projectedTotalMin = round((Number(elapsedMinutes) || 0) + etaPred.predicted_value_json.eta_minutes, 1);
  const baselineMin = Number(scheduledDurationMinutes) > 0
    ? Number(scheduledDurationMinutes)
    : (model && model.parameters_json && Number(model.parameters_json.avg_trip_duration_min)) || 45;
  const delayMin = round(projectedTotalMin - baselineMin, 1);
  const status = delayMin > 10 ? 'delayed' : (delayMin > 3 ? 'slight_delay' : 'on_time');

  return {
    institution_id: institutionId,
    model_id: etaPred.model_id,
    model_identifier: etaPred.model_identifier,
    model_version: etaPred.model_version,
    prediction_type: 'delay',
    bus_id: busId || null,
    route_id: routeId || null,
    trip_id: tripId || null,
    method: etaPred.method,
    confidence: etaPred.confidence,
    predicted_value_json: {
      projected_total_minutes: projectedTotalMin,
      baseline_minutes: baselineMin,
      predicted_delay_minutes: delayMin,
      status
    }
  };
}

/**
 * Detect GPS anomalies inside one institution's tracking history slice.
 */
function detectGpsAnomalies(points = []) {
  const sorted = [...points].sort((a, b) => new Date(a.recorded_at || 0).getTime() - new Date(b.recorded_at || 0).getTime());
  const anomalies = [];
  for (let i = 0; i < sorted.length; i++) {
    const pt = sorted[i];
    const reasons = [];
    if (pt.accuracy_m !== null && pt.accuracy_m !== undefined && Number(pt.accuracy_m) > 50) {
      reasons.push('very_poor_accuracy');
    }
    if (Number(pt.speed_kmh) > 120) {
      reasons.push('overspeed_spike');
    }
    if (i > 0) {
      const prev = sorted[i - 1];
      const dtSec = (new Date(pt.recorded_at || 0).getTime() - new Date(prev.recorded_at || 0).getTime()) / 1000;
      if (dtSec > 0 && dtSec <= 60) {
        const distM = haversineMeters(Number(prev.latitude), Number(prev.longitude), Number(pt.latitude), Number(pt.longitude));
        const impliedKmh = (distM / dtSec) * 3.6;
        if (distM > 150 && impliedKmh > 120) {
          reasons.push('position_teleport_jump');
        }
      }
    }
    if (reasons.length > 0) {
      anomalies.push({
        gps_id: pt.id || null,
        trip_id: pt.trip_id || null,
        bus_id: pt.bus_id || null,
        recorded_at: pt.recorded_at || null,
        reasons
      });
    }
  }
  return anomalies;
}

/**
 * Predict stop-wise arrival times sequentially along an institution's route stops.
 */
function predictStopArrivals({ institutionId, institutionCode, model, busId, routeId, currentLat, currentLng, stops = [], currentSpeedKmh = null }) {
  const ordered = [...stops]
    .filter((s) => s && s.institution_id === institutionId)
    .sort((a, b) => Number(a.stop_order) - Number(b.stop_order));

  let prevLat = Number(currentLat);
  let prevLng = Number(currentLng);
  let cumulativeSec = 0;
  let cumulativeM = 0;

  return ordered.map((stop) => {
    const legM = (Number.isFinite(prevLat) && Number.isFinite(prevLng))
      ? haversineMeters(prevLat, prevLng, Number(stop.latitude), Number(stop.longitude)) * 1.25
      : 0;
    const pred = predictEta({
      institutionId, institutionCode, model, busId, routeId,
      distanceMeters: legM, currentSpeedKmh
    });
    cumulativeM += legM;
    cumulativeSec += pred.predicted_value_json.eta_seconds;
    prevLat = Number(stop.latitude);
    prevLng = Number(stop.longitude);

    return {
      stop_id: stop.id,
      stop_name: stop.stop_name,
      stop_order: stop.stop_order,
      scheduled_time: stop.scheduled_time || null,
      cumulative_distance_m: round(cumulativeM, 1),
      eta_minutes: Math.max(1, Math.round(cumulativeSec / 60)),
      estimated_arrival_iso: new Date(Date.now() + cumulativeSec * 1000).toISOString(),
      method: pred.method,
      model_identifier: pred.model_identifier
    };
  });
}

/**
 * Build an institution-scoped AI transport report summarizing operational KPIs & insights.
 */
function generateTransportReport({ institution, analyticsRows = [], routes = [], activeModel = null }) {
  const instId = institution.id;
  const ownAnalytics = (analyticsRows || []).filter((r) => r && r.institution_id === instId);
  const totalTrips = ownAnalytics.length;
  const totalDistanceKm = round(ownAnalytics.reduce((s, r) => s + Number(r.distance_m || 0), 0) / 1000, 2);
  const totalAnomalies = ownAnalytics.reduce((s, r) => s + Number(r.anomaly_count || 0), 0);
  const totalDeviations = ownAnalytics.reduce((s, r) => s + Number(r.deviation_count || 0), 0);
  const avgSpeed = totalTrips > 0
    ? round(ownAnalytics.reduce((s, r) => s + Number(r.avg_speed_kmh || 0), 0) / totalTrips, 2)
    : 0;
  const avgDurationMin = totalTrips > 0
    ? round(ownAnalytics.reduce((s, r) => s + Number(r.duration_seconds || 0), 0) / totalTrips / 60, 1)
    : 0;

  const insights = [];
  if (totalTrips < DEFAULT_MIN_TRAINING_SAMPLES) {
    insights.push(`Collect ${DEFAULT_MIN_TRAINING_SAMPLES - totalTrips} more completed trips to unlock institution-specific AI ETA calibration (currently using conventional fallback).`);
  } else if (activeModel && activeModel.status === 'ready') {
    insights.push(`Institution AI model ${activeModel.model_identifier} is active using ${activeModel.training_samples} isolated historical trips.`);
  }
  if (totalDeviations > 0) {
    insights.push(`${totalDeviations} route deviation event(s) recorded across analyzed trips.`);
  }
  if (totalAnomalies > 0) {
    insights.push(`${totalAnomalies} GPS anomaly ping(s) flagged and excluded from route-progress corruption.`);
  }
  if (insights.length === 0) {
    insights.push('Operations appear healthy with no anomalies or deviations reported in this window.');
  }

  return {
    institution_id: instId,
    institution_name: institution.institution_name,
    generated_at: new Date().toISOString(),
    routes_count: (routes || []).filter((r) => r && r.institution_id === instId).length,
    total_trips_analyzed: totalTrips,
    total_distance_km: totalDistanceKm,
    average_speed_kmh: avgSpeed,
    average_trip_duration_min: avgDurationMin,
    total_gps_anomalies: totalAnomalies,
    total_route_deviations: totalDeviations,
    active_model: activeModel ? {
      model_identifier: activeModel.model_identifier,
      model_version: activeModel.model_version,
      status: activeModel.status,
      training_samples: activeModel.training_samples
    } : null,
    insights
  };
}

module.exports = {
  DEFAULT_MIN_TRAINING_SAMPLES,
  DEFAULT_FALLBACK_SPEED_KMH,
  computeTripAnalyticsRecord,
  trainInstitutionEtaModel,
  predictEta,
  predictDelay,
  detectGpsAnomalies,
  predictStopArrivals,
  generateTransportReport
};
