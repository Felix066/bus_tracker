// backend/src/eta/ETAPollerManager.js
// Manages per-bus ETA polling workers.
//
// CORE INVARIANT:
//   ONE bus + ANY number of active viewers = ONE poller + ONE ORS API call per interval
//   ONE bus + ZERO active viewers         = ZERO ORS calls
//
// State machine per bus:
//   INACTIVE -> ACTIVE (first viewer joins)
//   ACTIVE   -> GRACE  (last viewer leaves)
//   GRACE    -> INACTIVE (grace period expires with no new viewers)
//   GRACE    -> ACTIVE   (new viewer joins during grace period)

const ETAProvider  = require('./ETAProvider');
const ETACache     = require('./ETACache');
const ETALock      = require('./ETALock');
const ETABroadcast = require('./ETABroadcast');

const ETA_POLL_INTERVAL_MS = parseInt(process.env.ETA_POLL_INTERVAL_MS || '45000', 10);
const ETA_GRACE_PERIOD_MS  = parseInt(process.env.ETA_GRACE_PERIOD_MS  || '30000', 10);
const ETA_GPS_MAX_AGE_MS   = parseInt(process.env.ETA_GPS_MAX_AGE_MS   || '120000', 10);

// In-memory state: Map<stateKey, BusPollerState>
const busState = new Map();

// Per-institution destination cache: Map<institutionId, dest>
const destinationsByInst = new Map();
let cachedDestination = null; // legacy fallback when institutionId is omitted

let supabase = null;

function makeScopeKey(busId, institutionId = null) {
  return institutionId ? `${institutionId}::${busId}` : busId;
}

function init(supabaseClient) {
  supabase = supabaseClient;
  ETACache.init(supabaseClient);
  ETALock.init(supabaseClient);
  ETABroadcast.init(supabaseClient);
}

/**
 * Update in-memory destination cache (called on startup and when admin changes destination).
 * Scoped per institution_id so colleges never mix destinations.
 */
function setDestination(dest, institutionId = null) {
  const instId = institutionId || (dest && dest.institution_id) || null;
  if (instId) {
    destinationsByInst.set(instId, dest);
  } else {
    cachedDestination = dest;
  }
  console.log(`[ETAPollerManager] Destination updated${instId ? ` [${instId}]` : ''}: ${dest?.name} (${dest?.latitude}, ${dest?.longitude})`);
}

function getDestination(institutionId = null) {
  if (institutionId && destinationsByInst.has(institutionId)) {
    return destinationsByInst.get(institutionId);
  }
  return institutionId ? null : cachedDestination;
}

async function resolveDestination(institutionId = null) {
  const cached = getDestination(institutionId);
  if (cached && cached.latitude && cached.longitude) return cached;
  if (!supabase || !institutionId) return cached;
  try {
    const { data } = await supabase
      .from('destinations')
      .select('id, name, latitude, longitude, institution_id')
      .eq('institution_id', institutionId)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data && data.latitude && data.longitude) {
      destinationsByInst.set(institutionId, data);
      return data;
    }
  } catch (e) {
    console.warn(`[ETAPollerManager] Destination lookup failed for ${institutionId}:`, e.message);
  }
  return null;
}

function getBusState(busId, institutionId = null) {
  const key = makeScopeKey(busId, institutionId);
  if (!busState.has(key)) {
    busState.set(key, {
      busId,
      institutionId: institutionId || null,
      pollerStatus: 'INACTIVE',
      viewerCount: 0,
      intervalHandle: null,
      graceTimer: null,
      // Session metrics
      apiCallCount: 0,
      cacheHitCount: 0,
      cacheMissCount: 0,
      lastApiCall: null,
      lastEtaMinutes: null,
      lastCacheStatus: 'NO_VIEWERS',
    });
  }
  return busState.get(key);
}

/**
 * Determine whether a bus is currently on an explicit morning trip.
 * Replaces hardcoded 12:00 PM clock checks so delayed morning trips keep ETA
 * and evening trips never poll destination ETA regardless of time of day.
 */
async function isBusOnMorningTrip(busId, institutionId = null) {
  if (!supabase || !busId) return false;
  try {
    let query = supabase
      .from('trips')
      .select('trip_type')
      .eq('bus_id', busId)
      .eq('status', 'active');
    if (institutionId) query = query.eq('institution_id', institutionId);
    const { data, error } = await query.order('started_at', { ascending: false }).limit(1);
    if (error || !data || data.length === 0) return false;
    return data[0].trip_type === 'morning';
  } catch (e) {
    return false;
  }
}

/**
 * Called by ViewerService when a student starts viewing a bus.
 * @param {string} busId
 * @param {string|null} institutionId
 */
function onViewerJoin(busId, institutionId = null) {
  const state = getBusState(busId, institutionId);
  state.viewerCount++;

  // Cancel any pending grace period shutdown
  if (state.graceTimer) {
    clearTimeout(state.graceTimer);
    state.graceTimer = null;
    console.log(`[ETA_VIEWER_JOIN] bus=${busId} count=${state.viewerCount} (grace cancelled)`);
  } else {
    console.log(`[ETA_VIEWER_JOIN] bus=${busId} count=${state.viewerCount}`);
  }

  // Start the poller if it's not already running (pollBus gates on explicit trip_type === 'morning')
  if (state.pollerStatus === 'INACTIVE' || state.pollerStatus === 'GRACE') {
    startPoller(busId, institutionId);
  }
}

/**
 * Called by ViewerService when a student stops viewing a bus.
 * @param {string} busId
 * @param {string|null} institutionId
 */
function onViewerLeave(busId, institutionId = null) {
  const state = getBusState(busId, institutionId);
  state.viewerCount = Math.max(0, state.viewerCount - 1);
  console.log(`[ETA_VIEWER_LEAVE] bus=${busId} count=${state.viewerCount}`);

  if (state.viewerCount === 0 && state.pollerStatus === 'ACTIVE') {
    enterGracePeriod(busId, institutionId);
  }
}

function startPoller(busId, institutionId = null) {
  const state = getBusState(busId, institutionId);

  // Prevent duplicate pollers — critical invariant
  if (state.intervalHandle) {
    state.pollerStatus = 'ACTIVE';
    return;
  }

  state.pollerStatus = 'ACTIVE';
  console.log(`[ETA_POLL_START] bus=${busId} inst=${institutionId || 'global'} interval=${ETA_POLL_INTERVAL_MS}ms`);

  // Trigger an immediate first poll so students get ETA right away
  pollBus(busId, institutionId).catch((e) => console.error(`[ETAPollerManager] First poll error ${busId}:`, e.message));

  state.intervalHandle = setInterval(() => {
    pollBus(busId, institutionId).catch((e) => console.error(`[ETAPollerManager] Poll error ${busId}:`, e.message));
  }, ETA_POLL_INTERVAL_MS);
}

function enterGracePeriod(busId, institutionId = null) {
  const state = getBusState(busId, institutionId);
  state.pollerStatus = 'GRACE';
  console.log(`[ETA_POLL_GRACE] bus=${busId} grace=${ETA_GRACE_PERIOD_MS}ms`);

  state.graceTimer = setTimeout(() => {
    // Recheck — a viewer might have joined during grace
    const currentState = getBusState(busId, institutionId);
    if (currentState.viewerCount === 0) {
      stopPoller(busId, institutionId);
    }
  }, ETA_GRACE_PERIOD_MS);
}

function stopPoller(busId, institutionId = null) {
  const state = getBusState(busId, institutionId);
  if (state.intervalHandle) {
    clearInterval(state.intervalHandle);
    state.intervalHandle = null;
  }
  if (state.graceTimer) {
    clearTimeout(state.graceTimer);
    state.graceTimer = null;
  }
  state.pollerStatus = 'INACTIVE';
  state.lastCacheStatus = 'NO_VIEWERS';
  console.log(`[ETA_POLL_STOP] bus=${busId}`);
}

/**
 * Core poll cycle for a single bus (tenant-scoped).
 * Guarantees at most ONE ORS API call regardless of viewer count.
 */
async function pollBus(busId, institutionId = null) {
  if (!supabase) return;
  const cacheKey = makeScopeKey(busId, institutionId);

  // 0. Check explicit trip_type (morning only — no hardcoded 12:00 PM check)
  const isMorning = await isBusOnMorningTrip(busId, institutionId);
  if (!isMorning) {
    return;
  }

  // 1. Get latest bus GPS (scoped to institution when known)
  let locQuery = supabase
    .from('current_bus_locations')
    .select('latitude, longitude, speed_kmh, updated_at, institution_id')
    .eq('bus_id', busId);
  if (institutionId) locQuery = locQuery.eq('institution_id', institutionId);
  const { data: locRows, error: locErr } = await locQuery.limit(1);

  if (locErr || !locRows || locRows.length === 0) {
    console.warn(`[ETAPollerManager] No GPS data for ${busId}`);
    const stale = await ETACache.getStale(cacheKey);
    await ETABroadcast.broadcastStatus(busId, 'UNAVAILABLE', stale, institutionId);
    return;
  }

  const loc = locRows[0];
  const gpsAge = Date.now() - new Date(loc.updated_at).getTime();

  // 2. Validate GPS freshness
  if (gpsAge > ETA_GPS_MAX_AGE_MS) {
    console.warn(`[ETAPollerManager] GPS stale for ${busId} (${Math.round(gpsAge / 1000)}s old)`);
    const stale = await ETACache.getStale(cacheKey);
    await ETABroadcast.broadcastStatus(busId, 'GPS_STALE', stale, institutionId);
    return;
  }

  // 3. Get institution-specific destination
  const effectiveInstId = institutionId || loc.institution_id || null;
  const dest = await resolveDestination(effectiveInstId);
  if (!dest || !dest.latitude || !dest.longitude) {
    return;
  }

  const state = getBusState(busId, institutionId);

  // 4. Check cache (FRESH check)
  const cached = await ETACache.get(cacheKey);
  if (cached) {
    state.cacheHitCount++;
    state.lastCacheStatus = 'FRESH';
    state.lastEtaMinutes = cached.eta_minutes;
    console.log(`[ETA_CACHE_HIT] bus=${busId} eta=${cached.eta_minutes}min`);
    await ETABroadcast.broadcast(busId, {
      eta_seconds: cached.eta_seconds,
      eta_minutes: cached.eta_minutes,
      distance_meters: cached.distance_meters,
      status: 'FRESH',
      provider: cached.provider,
      calculated_at: cached.calculated_at,
    }, institutionId);
    return;
  }

  // 5. Cache miss — attempt to acquire distributed lock
  state.cacheMissCount++;
  state.lastCacheStatus = 'MISS';
  console.log(`[ETA_CACHE_MISS] bus=${busId}`);

  const lockAcquired = await ETALock.acquire(cacheKey);

  if (!lockAcquired) {
    // Another instance is already computing — wait and read the result
    console.log(`[ETA_LOCK_SKIPPED] bus=${busId} — waiting for peer to finish`);
    await new Promise((r) => setTimeout(r, 3000));
    const freshResult = await ETACache.get(cacheKey);
    if (freshResult) {
      await ETABroadcast.broadcast(busId, {
        eta_seconds: freshResult.eta_seconds,
        eta_minutes: freshResult.eta_minutes,
        distance_meters: freshResult.distance_meters,
        status: 'FRESH',
        provider: freshResult.provider,
        calculated_at: freshResult.calculated_at,
      }, institutionId);
    }
    return;
  }

  // 6. Double-check cache after acquiring lock (prevents stampede)
  const doubleCheck = await ETACache.get(cacheKey);
  if (doubleCheck) {
    await ETALock.release(cacheKey);
    state.cacheHitCount++;
    await ETABroadcast.broadcast(busId, {
      eta_seconds: doubleCheck.eta_seconds,
      eta_minutes: doubleCheck.eta_minutes,
      distance_meters: doubleCheck.distance_meters,
      status: 'FRESH',
      provider: doubleCheck.provider,
      calculated_at: doubleCheck.calculated_at,
    }, institutionId);
    return;
  }

  // 7. Call external ETA API (ONE call per bus per interval — guaranteed by lock)
  console.log(`[ETA_LOCK_ACQUIRED] bus=${busId}`);
  console.log(`[ETA_API_REQUEST] bus=${busId} from=(${loc.latitude},${loc.longitude}) to=(${dest.latitude},${dest.longitude})`);

  const callStart = Date.now();
  let routeResult = null;

  try {
    routeResult = await ETAProvider.calculateETA(
      loc.latitude, loc.longitude,
      dest.latitude, dest.longitude,
      busId
    );
    state.apiCallCount++;
    state.lastApiCall = new Date().toISOString();
    console.log(`[ETA_API_SUCCESS] bus=${busId} source=${routeResult.source} latency=${Date.now() - callStart}ms`);
  } catch (apiErr) {
    console.error(`[ETA_API_FAILURE] bus=${busId}:`, apiErr.message);
    await ETALock.release(cacheKey);
    // Mark cache as stale and broadcast last known
    await ETACache.markStale(cacheKey);
    const lastKnown = await ETACache.getStale(cacheKey);
    await ETABroadcast.broadcastStatus(busId, 'STALE', lastKnown, institutionId);
    return;
  }

  // 8. Compute ETA minutes from route distance + current speed
  const speedKmh = Math.max(loc.speed_kmh || 15, 5);
  const etaSeconds = routeResult.duration_s > 0
    ? Math.round(routeResult.duration_s * (30 / speedKmh)) // scale ORS 30km/h assumption
    : Math.round((routeResult.road_distance_m / (speedKmh / 3.6)));
  const etaMinutes = Math.max(1, Math.round(etaSeconds / 60));

  const etaData = {
    eta_seconds: etaSeconds,
    eta_minutes: etaMinutes,
    distance_meters: routeResult.road_distance_m,
    base_duration_s: routeResult.duration_s,
    origin_lat: loc.latitude,
    origin_lon: loc.longitude,
    destination_lat: dest.latitude,
    destination_lon: dest.longitude,
    provider: routeResult.source,
    status: 'FRESH',
  };

  // 9. Store in cache
  await ETACache.set(cacheKey, etaData);
  state.lastEtaMinutes = etaMinutes;

  // 10. Release lock before broadcasting (reduces lock hold time)
  await ETALock.release(cacheKey);
  console.log(`[ETA_LOCK_RELEASED] bus=${busId}`);

  // 11. Broadcast to ALL students on this bus via Supabase Realtime
  await ETABroadcast.broadcast(busId, {
    eta_seconds: etaSeconds,
    eta_minutes: etaMinutes,
    distance_meters: routeResult.road_distance_m,
    base_duration_s: routeResult.duration_s,
    status: 'FRESH',
    provider: routeResult.source,
    calculated_at: new Date().toISOString(),
  }, institutionId);

  console.log(`[ETA_BROADCAST] bus=${busId} eta=${etaMinutes}min viewers=${state.viewerCount}`);
}

/**
 * Get monitoring data for all buses (optionally filtered to one institution).
 */
function getMonitoringData(institutionId = null) {
  const buses = [];
  for (const [key, state] of busState.entries()) {
    if (institutionId && state.institutionId && state.institutionId !== institutionId) continue;
    if (institutionId && !state.institutionId) continue;
    const callsAvoided = Math.max(0, (state.viewerCount - 1) * state.apiCallCount);
    buses.push({
      bus_id: state.busId || key,
      institution_id: state.institutionId || null,
      viewer_count: state.viewerCount,
      poller_status: state.pollerStatus,
      last_api_call: state.lastApiCall,
      last_eta_minutes: state.lastEtaMinutes,
      cache_status: state.lastCacheStatus,
      api_call_count_session: state.apiCallCount,
      cache_hit_count_session: state.cacheHitCount,
      cache_miss_count_session: state.cacheMissCount,
      estimated_calls_avoided: callsAvoided,
    });
  }
  return buses;
}

module.exports = { init, onViewerJoin, onViewerLeave, setDestination, getDestination, makeScopeKey, isBusOnMorningTrip, getMonitoringData, getBusState };
