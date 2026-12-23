let watchId = null;
let currentStopIndex = 0;
let lastLat, lastLon, lastTime;
let lastSavedLat  = null;
let lastSavedLon  = null;
let lastSavedTime = 0;
let lastComputedLat = null;
let lastComputedLon = null;
let lastSpeedKmh = 0;
let tripStartTime = null;
let activeTripId = null;
let currentTripType = null;
let lastReverseGeocodeTime = 0;
let lastReverseGeocodeLat = null;
let lastReverseGeocodeLon = null;
let driverKalman = null;

// Screen Wake Lock API & Background GPS Resilience
let wakeLock = null;
const PENDING_GPS_STORAGE_KEY = 'wimb_pending_gps';
const STALE_QUEUE_AGE_MS = 120000; // Drop queued GPS points older than 2 min on replay
let gpsFlushTimer = null;
let gpsRetryBackoffMs = 3000;
let isFlushingPendingGps = false;
let isStartingTrip = false;
let isGeneratingRoute = false;
let isRerouting = false;
let currentRouteStatus = 'not_applicable';
let currentFullRouteGeometry = null;
let routeGenRetryAfterMs = 0;

function nextClientSeq(tripId) {
    if (!tripId) return 1;
    const key = `wimb_trip_seq_${tripId}`;
    let seq = 0;
    try { seq = parseInt(localStorage.getItem(key) || '0', 10) || 0; } catch (e) {}
    seq += 1;
    try { localStorage.setItem(key, String(seq)); } catch (e) {}
    return seq;
}

function isReliableFixForRoute(accuracy) {
    return typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 30;
}

function showRouteStatusHint(text, isWarning = false) {
    let pill = document.getElementById('wimb-route-status-pill');
    if (!pill) {
        pill = document.createElement('div');
        pill.id = 'wimb-route-status-pill';
        pill.style.cssText = 'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:9998;padding:8px 14px;border-radius:999px;font-size:12px;font-weight:700;font-family:Inter,sans-serif;box-shadow:0 4px 16px rgba(15,23,42,0.18);pointer-events:none;white-space:nowrap;max-width:92vw;overflow:hidden;text-overflow:ellipsis;';
        document.body.appendChild(pill);
    }
    pill.textContent = text;
    pill.style.background = isWarning ? '#fef3c7' : '#eff6ff';
    pill.style.color = isWarning ? '#92400e' : '#1d4ed8';
    pill.style.border = isWarning ? '1px solid #fcd34d' : '1px solid #93c5fd';
    pill.style.display = 'block';
}

function hideRouteStatusHint() {
    const pill = document.getElementById('wimb-route-status-pill');
    if (pill) pill.style.display = 'none';
}

async function maybeGenerateMorningRoute(tripId, lat, lon, accuracy, recordedAtIso) {
    if (!tripId || currentTripType !== 'morning') return;
    if (currentRouteStatus === 'ready' || isGeneratingRoute) return;
    if (Date.now() < routeGenRetryAfterMs) return;
    if (!isReliableFixForRoute(accuracy)) {
        const accText = Number.isFinite(accuracy) ? `${Math.round(accuracy)}m` : 'unknown';
        showRouteStatusHint(`Waiting for GPS ≤ 30m to draw route (got ${accText})`, true);
        console.log(`[RouteGen] Waiting for reliable GPS <= 30m (got ${accText})`);
        return;
    }

    const token = JSON.parse(localStorage.getItem('driverSession') || '{}')?.token;
    if (!token || !navigator.onLine) return;

    isGeneratingRoute = true;
    showRouteStatusHint('Generating road route...', false);
    try {
        const res = await fetch(`${BACKEND_URL}/api/trip/${encodeURIComponent(tripId)}/route/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ latitude: lat, longitude: lon, accuracy, recorded_at: recordedAtIso })
        });
        const data = await res.json();
        if (res.ok && data.success && data.route_status === 'ready') {
            currentRouteStatus = 'ready';
            currentFullRouteGeometry = data.full_route_geometry || null;
            if (typeof updateTripRouteLine === 'function') {
                updateTripRouteLine(data.remaining_route_geometry || data.full_route_geometry, currentFullRouteGeometry);
            }
            showRouteStatusHint('Road route active', false);
            setTimeout(hideRouteStatusHint, 3500);
        } else if (data && data.skipped) {
            currentRouteStatus = 'not_applicable';
            hideRouteStatusHint();
        } else {
            // Routing failure must NOT stop ordinary GPS tracking — retry later with backoff
            currentRouteStatus = (data && data.route_status) || 'failed';
            routeGenRetryAfterMs = Date.now() + 30000;
            showRouteStatusHint(`Route unavailable: ${(data && data.error) || 'retrying'}`, true);
            console.warn('[RouteGen] Failed (GPS tracking continues):', data && data.error);
        }
    } catch (err) {
        currentRouteStatus = 'failed';
        routeGenRetryAfterMs = Date.now() + 30000;
        showRouteStatusHint('Route network error — GPS continues', true);
        console.warn('[RouteGen] Network error (GPS tracking continues):', err.message);
    } finally {
        isGeneratingRoute = false;
    }
}

async function maybeTriggerReroute(tripId, lat, lon, accuracy) {
    if (!tripId || currentTripType !== 'morning' || isRerouting || !navigator.onLine) return;
    if (!isReliableFixForRoute(accuracy)) return;
    const token = JSON.parse(localStorage.getItem('driverSession') || '{}')?.token;
    if (!token) return;
    isRerouting = true;
    try {
        const res = await fetch(`${BACKEND_URL}/api/trip/${encodeURIComponent(tripId)}/route/reroute`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ latitude: lat, longitude: lon, accuracy })
        });
        if (res.ok) {
            const data = await res.json();
            if (data.success && data.full_route_geometry) {
                currentFullRouteGeometry = data.full_route_geometry;
                if (typeof updateTripRouteLine === 'function') {
                    updateTripRouteLine(data.remaining_route_geometry || data.full_route_geometry, currentFullRouteGeometry);
                }
            }
        }
    } catch (e) {
        console.warn('[Reroute] Skipped:', e.message);
    } finally {
        isRerouting = false;
    }
}

async function requestWakeLock() {
    try {
        if ('wakeLock' in navigator && document.visibilityState === 'visible') {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => {
                wakeLock = null;
            });
            console.log('Screen Wake Lock is active. Phone will not sleep.');
        }
    } catch (err) {
        console.warn('Wake Lock failed:', err && err.message ? err.message : err);
    }
}

function releaseWakeLock() {
    if (wakeLock !== null) {
        const currentLock = wakeLock;
        wakeLock = null;
        currentLock.release().then(() => {
            console.log('Screen Wake Lock released.');
        }).catch(() => {});
    }
}

function pingServiceWorkerKeepAlive() {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        try {
            const channel = new MessageChannel();
            navigator.serviceWorker.controller.postMessage({ type: 'KEEP_ALIVE' }, [channel.port2]);
        } catch (e) {}
    }
}

document.addEventListener('visibilitychange', () => {
    if (!activeTripId) return;
    if (document.visibilityState === 'visible') {
        requestWakeLock();
        flushPendingLocationUpdates();
    } else {
        // Tab switched or app minimized: do NOT stop GPS watch or end the active trip.
        pingServiceWorkerKeepAlive();
    }
});

window.addEventListener('online', () => {
    gpsRetryBackoffMs = 3000;
    if (activeTripId) {
        flushPendingLocationUpdates();
    }
});

// Caching and validation states
const geocodeCache = new Map();
let stopConfirmationStart = null;
let stopConfirmationIndex = null;
const alreadyMarked = new Set();
let lastRawLat = null;
let lastRawLon = null;
let lastRawTime = 0;
let lastProcessedLat = null;
let lastProcessedLon = null;
let lastProcessedTime = 0;

const MIN_DISTANCE_METERS = 1;
const MAX_SAVE_INTERVAL_MS = 2500;
const MIN_COMPUTED_MOVEMENT = 1; // meters

async function startTrip() {
    if (isStartingTrip) return; // Prevent duplicate requests on repeated taps
    const driver = JSON.parse(localStorage.getItem('driverSession'));
    let busId = driver.assignedBus || driver.busId;
    
    const tripSelect = document.getElementById('trip-select');
    const tripType = tripSelect ? tripSelect.value : 'morning';
    const btn = document.getElementById('start-btn');

    if (!busId) { alert('No bus assigned to this driver.'); return; }

    if (typeof showCachedLocationIfAvailable === 'function') {
        showCachedLocationIfAvailable();
    }

    // Visual feedback for 'lag'
    isStartingTrip = true;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting...';

    let res;
    try {
        const token = JSON.parse(localStorage.getItem('driverSession'))?.token;
        res = await fetch(`${BACKEND_URL}/api/trip/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ bus_id: busId, trip_type: tripType })
        });
    } catch (netErr) {
        alert('Failed to start trip due to network error.');
        btn.textContent = originalText;
        btn.disabled = false;
        isStartingTrip = false;
        return;
    }
    
    if (!res.ok) {
        const errData = await res.json();
        console.error("Start trip error:", errData.error);
        alert("Failed to start trip: " + (errData.error || "Unknown error"));
        btn.textContent = originalText;
        btn.disabled = false;
        isStartingTrip = false;
        return;
    }
    const { trip } = await res.json();

    localStorage.setItem('activeTripId', trip.id);
    localStorage.setItem('activeBusId', busId);
    localStorage.setItem('activeTripType', trip.trip_type || tripType);

    activeTripId = trip.id;
    currentTripType = trip.trip_type || tripType;
    if (tripSelect) {
        tripSelect.value = currentTripType;
        tripSelect.disabled = true;
    }
    currentRouteStatus = trip.route_status || (currentTripType === 'morning' ? 'pending_gps' : 'not_applicable');
    currentFullRouteGeometry = Array.isArray(trip.route_geometry) ? trip.route_geometry : null;
    routeGenRetryAfterMs = 0;

    if (currentTripType === 'evening' && typeof clearTripRouteLine === 'function') {
        clearTripRouteLine();
    } else if (currentTripType === 'morning' && currentFullRouteGeometry && typeof updateTripRouteLine === 'function') {
        updateTripRouteLine(trip.remaining_route_geometry || currentFullRouteGeometry, currentFullRouteGeometry);
    }

    startDriverGPS(trip.id, busId, currentTripType);
    startTripTimer();
    requestWakeLock(); // Request wake lock to keep screen on

    btn.disabled = false; // re-enable for End Trip
    btn.textContent = 'End Trip';
    btn.style.background = '#DC2626';
    btn.onclick = endTrip;
    isStartingTrip = false;

    // Show the screen-off warning banner
    const screenWarn = document.getElementById('screen-off-warning');
    if (screenWarn) screenWarn.classList.add('visible');
}

// UPDATE 4 — Safe Speed Calculation
function calculateSafeSpeed(lat1, lon1, lat2, lon2, timeDiffMs) {
    if (timeDiffMs < 1000) return null;           // skip if under 1 second
    const dist     = haversineDistance(lat1, lon1, lat2, lon2);
    const speedKmh = (dist / (timeDiffMs / 1000)) * 3.6;
    if (speedKmh > 120) return null;              // discard unrealistic value
    return parseFloat(speedKmh.toFixed(1));
}

function roundCoord(value) {
    return Math.round(value * 1000000) / 1000000; // 6 decimal places (~11cm accuracy)
}

// UPDATE 14 — Database Load Control
function shouldSaveLocation(lat, lon) {
    const now      = Date.now();
    const timeDiff = now - lastSavedTime;

    if (timeDiff >= MAX_SAVE_INTERVAL_MS) return true; // 10 seconds passed

    if (lastSavedLat !== null) {
        const dist = haversineDistance(lastSavedLat, lastSavedLon, lat, lon);
        if (dist >= MIN_DISTANCE_METERS) return true;    // moved more than 5m
    }

    return lastSavedLat === null;
}

function getPendingLocationQueue() {
    try {
        const rawQueue = localStorage.getItem(PENDING_GPS_STORAGE_KEY);
        const parsed = rawQueue ? JSON.parse(rawQueue) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

function setPendingLocationQueue(queue) {
    try {
        // Cap queue to latest 20 points so battery/storage stays bounded during offline tunnels
        const trimmed = queue.slice(-20);
        if (trimmed.length === 0) {
            localStorage.removeItem(PENDING_GPS_STORAGE_KEY);
        } else {
            localStorage.setItem(PENDING_GPS_STORAGE_KEY, JSON.stringify(trimmed));
        }
    } catch (e) {}
}

function queuePendingLocationUpdate(payload) {
    const queue = getPendingLocationQueue();
    queue.push({ ...payload, queuedAt: Date.now() });
    setPendingLocationQueue(queue);
    schedulePendingLocationFlush();
}

function schedulePendingLocationFlush() {
    if (gpsFlushTimer) return;
    const delay = gpsRetryBackoffMs;
    gpsFlushTimer = setTimeout(() => {
        gpsFlushTimer = null;
        flushPendingLocationUpdates();
    }, delay);
}

async function flushPendingLocationUpdates() {
    if (isFlushingPendingGps || !navigator.onLine) return;
    const queue = getPendingLocationQueue();
    if (queue.length === 0) return;

    // Drop stale points older than STALE_QUEUE_AGE_MS so old readings never appear live
    const nowMs = Date.now();
    const freshQueue = queue.filter((pt) => {
        const ts = pt.recorded_at ? new Date(pt.recorded_at).getTime() : (pt.queuedAt || 0);
        return ts > 0 && (nowMs - ts) <= STALE_QUEUE_AGE_MS;
    });
    if (freshQueue.length === 0) {
        setPendingLocationQueue([]);
        return;
    }

    isFlushingPendingGps = true;
    try {
        // Send latest fresh queued update with its original recorded_at and client_seq
        const latest = freshQueue[freshQueue.length - 1];
        const result = await submitLocationSecure(
            latest.lat, latest.lon, latest.speed, latest.tripId, latest.busId, 'driver', latest.driverId,
            {
                accuracy: latest.accuracy,
                heading_deg: latest.heading_deg,
                client_seq: latest.client_seq,
                recorded_at: latest.recorded_at
            }
        );
        if (result && result.success) {
            setPendingLocationQueue([]);
            gpsRetryBackoffMs = 3000;
        } else {
            setPendingLocationQueue(freshQueue);
            gpsRetryBackoffMs = Math.min(gpsRetryBackoffMs * 2, 30000);
            schedulePendingLocationFlush();
        }
    } catch (err) {
        setPendingLocationQueue(freshQueue);
        gpsRetryBackoffMs = Math.min(gpsRetryBackoffMs * 2, 30000);
        schedulePendingLocationFlush();
    } finally {
        isFlushingPendingGps = false;
    }
}

// OPTIMIZATION 9 — Non-blocking Background Saves with Offline Queue
function saveLocationBackground(tripId, busId, lat, lon, speed, meta = {}) {
    const driver = JSON.parse(localStorage.getItem('driverSession'));
    const driverId = driver ? driver.driverId : 'unknown';
    const extra = {
        accuracy: meta.accuracy ?? null,
        heading_deg: meta.heading_deg ?? null,
        client_seq: nextClientSeq(tripId),
        recorded_at: meta.recorded_at || new Date().toISOString()
    };

    if (!navigator.onLine) {
        queuePendingLocationUpdate({ tripId, busId, lat, lon, speed, driverId, ...extra });
        return;
    }

    submitLocationSecure(lat, lon, speed, tripId, busId, 'driver', driverId, extra)
      .then(result => {
          if (result && result.success) {
              gpsRetryBackoffMs = 3000;
              if (result.route_update && result.route_update.matched && result.route_update.remaining_route_geometry && typeof updateTripRouteLine === 'function') {
                  updateTripRouteLine(result.route_update.remaining_route_geometry, currentFullRouteGeometry);
              }
              if (result.route_update && result.route_update.should_reroute) {
                  maybeTriggerReroute(tripId, lat, lon, extra.accuracy);
              }
              flushPendingLocationUpdates();
          } else {
              console.warn('Location submission failed, queueing for retry:', result && result.error);
              queuePendingLocationUpdate({ tripId, busId, lat, lon, speed, driverId, ...extra });
          }
      })
      .catch(err => {
          console.error('Save error, queueing for retry:', err);
          queuePendingLocationUpdate({ tripId, busId, lat, lon, speed, driverId, ...extra });
      });
}


let lastComputedTime = 0;

// UPDATE 18 — Realtime Update Optimization
async function saveComputedLocationIfChanged(tripId, busId, lat, lon, speedKmh) {
    const roundedLat = parseFloat(lat.toFixed(6));
    const roundedLon = parseFloat(lon.toFixed(6));
    const now = Date.now();

    // STRICT RATE LIMIT: Only send to server exactly every 3 seconds
    if (lastComputedLat !== null) {
        if (now - lastComputedTime < 3000) return; 
    }

    // Handled by backend UPSERT to current_bus_locations now
    // We can just rely on saveLocationBackground if we merge them, but we'll keep this separate if needed
    // Actually, we'll let saveLocationBackground handle the UPSERT to current_bus_locations via backend
    lastComputedLat = roundedLat;
    lastComputedLon = roundedLon;
    lastComputedTime = now;
}

// UPDATE 15 — Stop Arrival Duplicate Protection
async function recordStopArrival(tripId, stopName, stopIndex) {
    const token = JSON.parse(localStorage.getItem('driverSession'))?.token;
    const res = await fetch(`${BACKEND_URL}/api/trip/stop-arrival`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ trip_id: tripId, stop_name: stopName, stop_index: stopIndex })
    });
    if (!res.ok) {
        console.error("Error recording stop arrival");
    }
}

// UPDATE 19 — Student-Assisted Location Improvement (The Core Hub)
async function processNewDriverLocation(tripId, busId, smoothedLat, smoothedLon, meta = {}) {
    const roundedLat = roundCoord(smoothedLat);
    const roundedLon = roundCoord(smoothedLon);

    // Trigger decoupled morning road route generation once a reliable initial GPS fix arrives
    if (currentTripType === 'morning' && currentRouteStatus !== 'ready') {
        maybeGenerateMorningRoute(tripId, roundedLat, roundedLon, meta.accuracy, meta.recorded_at);
    }

    // 1. Save driver location — following load control
    if (shouldSaveLocation(roundedLat, roundedLon)) {
        saveLocationBackground(tripId, busId, roundedLat, roundedLon, lastSpeedKmh, meta);
        lastSavedLat = roundedLat;
        lastSavedLon = roundedLon;
        lastSavedTime = Date.now();
    }

    // 2. Use Driver Location Only (Bypass student averaging)
    saveComputedLocationIfChanged(tripId, busId, roundedLat, roundedLon, lastSpeedKmh);
}

// Reverse Geocoding via Secure Server Proxy
async function getPlaceName(lat, lon) {
    const key = roundCoord(lat) + "," + roundCoord(lon);
    if (geocodeCache.has(key)) {
        return geocodeCache.get(key);
    }

    try {
        const backendBase = typeof BACKEND_URL !== 'undefined' ? BACKEND_URL : '';
        const response = await fetch(`${backendBase}/api/geocode/reverse?lat=${lat}&lon=${lon}`);
        const data = await response.json();
        const name = data.shortName || data.displayName || 'Unknown location';
        geocodeCache.set(key, name);
        return name;
    } catch (error) {
        console.warn("Server reverse geocoding fallback:", error);
        return `${Number(lat).toFixed(4)}° N, ${Number(lon).toFixed(4)}° E`;
    }
}

async function geocodeIfNeeded(lat, lon) {
    const name = await getPlaceName(lat, lon);
    return name;
}

function getDynamicInterval(speedKmh) {
    if (speedKmh > 20) return 1000;  // fast — send every 1s
    return 2000;                      // slow or stopped — send every 2s
}

function isValidGPSReading(lat1, lon1, lat2, lon2, timeDiffSec) {
    if (timeDiffSec <= 0) return false;
    const dist = haversineDistance(lat1, lon1, lat2, lon2);
    const speedMps = dist / timeDiffSec;
    return speedMps <= 100; // max 100 meters per second allowed
}

function shouldProcessUpdate(lat1, lon1, lat2, lon2, timeDiffSec) {
    const MIN_MOVEMENT_METERS = 20;
    const MAX_TIME_WITHOUT_UPDATE_SEC = 10;
    
    if (timeDiffSec >= MAX_TIME_WITHOUT_UPDATE_SEC) return true;
    
    const dist = haversineDistance(lat1, lon1, lat2, lon2);
    return dist >= MIN_MOVEMENT_METERS;
}

// UPDATE 1 — startDriverTracking renamed to startDriverGPS
function startDriverGPS(tripId, busId, tripType) {
    const busLabel = busId.toLowerCase().includes('bus') ? 
                     busId.replace(/bus\s*/i, 'B').toUpperCase() : busId;

    if (window.KalmanFilter) {
        driverKalman = new window.KalmanFilter();
    }

    // Resilient GPS Fetch with High-Accuracy -> Standard Fallback
    const forceFetchGPS = () => {
        const locationDisplay = document.getElementById('location-display');
        
        const onGpsSuccess = (pos) => {
            const lat = pos.coords.latitude;
            const lon = pos.coords.longitude;
            if (typeof cacheCurrentLocation === 'function') {
                cacheCurrentLocation(lat, lon, pos.coords.accuracy);
            }
            updateBusMarker(lat, lon, busLabel);
            
            // Clear any error states immediately
            if (locationDisplay) {
                locationDisplay.classList.remove('gps-error', 'searching');
                if (locationDisplay.textContent.includes('Error') || locationDisplay.textContent.includes('Searching')) {
                    locationDisplay.textContent = `${lat.toFixed(4)}°, ${lon.toFixed(4)}°`;
                }
            }
            
            if (!lastTime || (Date.now() - lastTime > 15000)) {
                const recordedAtIso = pos.timestamp ? new Date(pos.timestamp).toISOString() : new Date().toISOString();
                processNewDriverLocation(tripId, busId, lat, lon, {
                    accuracy: pos.coords.accuracy,
                    heading_deg: (pos.coords.heading !== null && Number.isFinite(pos.coords.heading)) ? pos.coords.heading : null,
                    recorded_at: recordedAtIso
                });
                lastLat = lat;
                lastLon = lon;
                lastTime = Date.now();
            }
        };

        const onGpsError = (err) => {
            console.warn("High-accuracy GPS failed, trying fallback...", err.code, err.message);
            
            if (err.code === 1) { // PERMISSION_DENIED
                if (locationDisplay) {
                    locationDisplay.textContent = 'Location Permission Denied';
                    locationDisplay.classList.add('gps-error');
                }
                return;
            }

            // Fallback: Try standard accuracy (cellular/WiFi/IP) if GPS hardware times out
            navigator.geolocation.getCurrentPosition(
                onGpsSuccess,
                (fallbackErr) => {
                    console.warn("GPS Fallback Error:", fallbackErr.code, fallbackErr.message);
                    if (locationDisplay && !lastLat) {
                        locationDisplay.textContent = 'Weak GPS — Retrying...';
                        locationDisplay.classList.add('gps-error');
                    }
                },
                { maximumAge: 30000, timeout: 10000, enableHighAccuracy: false }
            );
        };

        navigator.geolocation.getCurrentPosition(
            onGpsSuccess,
            onGpsError,
            { maximumAge: 0, timeout: 10000, enableHighAccuracy: true }
        );
    };

    forceFetchGPS();
    
    // Clear any pre-existing GPS watch or timers to prevent duplicate loops
    if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }
    if (window.gpsRetryInterval) {
        clearInterval(window.gpsRetryInterval);
        window.gpsRetryInterval = null;
    }

    // GPS Auto-Retry Mechanism for initial failures & network drops
    window.gpsRetryInterval = setInterval(() => {
        const now = Date.now();
        // If we haven't received a location yet, or it's been > 15s since the last ping
        if (!lastTime || (now - lastTime) > 15000) {
            console.log("No recent GPS update, forcing fetch...");
            forceFetchGPS();
        }
        if (navigator.onLine) {
            flushPendingLocationUpdates();
        }
    }, 10000); // Check every 10 seconds

    watchId = navigator.geolocation.watchPosition(async (pos) => {
        const now = Date.now();
        
        let lat = pos.coords.latitude;
        let lon = pos.coords.longitude;
        const accuracy = pos.coords.accuracy;

        // Immediately clear error indicators on live GPS ping
        const locationDisplay = document.getElementById('location-display');
        if (locationDisplay) {
            locationDisplay.classList.remove('gps-error', 'searching');
        }

        // ==========================================
        // GPS SPIKE FILTERING (100m+ Jump Protection)
        // ==========================================
        
        // 1. Hardware Accuracy Check: Relaxed for testing (allows desktop IP location up to 20000m)
        if (accuracy >= 20000) {
            console.warn(`[GPS Filter] Discarding ping: Accuracy too low (${Math.round(accuracy)}m)`);
            return;
        }

        // 2. Teleportation Check: Discard if the bus supposedly jumped an impossible distance instantly
        if (lastLat && lastLon && lastTime) {
            const timeDiffSec = (now - lastTime) / 1000;
            if (timeDiffSec > 0) {
                const distMoved = haversineDistance(lastLat, lastLon, lat, lon); // distance in meters
                const speedMps = distMoved / timeDiffSec;
                
                // If the bus supposedly moved faster than 120km/h (~33 meters/second), it's a GPS glitch.
                // We discard this ping to prevent the marker from jumping 100m+ away.
                if (speedMps > 35) {
                    console.warn(`[GPS Filter] Discarding glitch jump: ${Math.round(distMoved)}m in ${Math.round(timeDiffSec)}s`);
                    return;
                }
            }
        }

        // Run through Kalman Filter for mathematical smoothing
        if (driverKalman) {
            const smoothed = driverKalman.process(lat, lon, accuracy, now);
            lat = smoothed.lat;
            lon = smoothed.lon;
        }

        if (typeof cacheCurrentLocation === 'function') {
            cacheCurrentLocation(lat, lon, accuracy);
        }

        // UPDATE 4 — Safe Speed Calculation
        if (lastLat && lastLon) {
            const speed = calculateSafeSpeed(lastLat, lastLon, lat, lon, now - lastTime);
            if (speed !== null) lastSpeedKmh = speed;
        }
        
        lastLat = lat; 
        lastLon = lon; 
        lastTime = now;

        // UI Updates for Driver
        const speedDisplay = document.getElementById('speed-display');
        if (speedDisplay) speedDisplay.textContent = lastSpeedKmh + ' km/h';

        if (locationDisplay) {
            let shouldGeocode = (now - lastReverseGeocodeTime > 25000);
            if (!shouldGeocode && lastReverseGeocodeLat !== null) {
                const distMoved = haversineDistance(lastReverseGeocodeLat, lastReverseGeocodeLon, lat, lon);
                if (distMoved > 200) shouldGeocode = true;
            }

            if (shouldGeocode || lastReverseGeocodeLat === null) {
                geocodeIfNeeded(lat, lon).then(name => {
                    if (locationDisplay) {
                        locationDisplay.textContent = name;
                        locationDisplay.classList.remove('gps-error', 'searching');
                    }
                    lastReverseGeocodeTime = now;
                    lastReverseGeocodeLat  = lat;
                    lastReverseGeocodeLon  = lon;
                }).catch(() => {
                    if (locationDisplay) {
                        locationDisplay.textContent = `${lat.toFixed(4)}°, ${lon.toFixed(4)}°`;
                    }
                });
            }
        }

        updateBusMarker(lat, lon, busLabel);

        const recordedAtIso = pos.timestamp ? new Date(pos.timestamp).toISOString() : new Date(now).toISOString();
        processNewDriverLocation(tripId, busId, lat, lon, {
            accuracy,
            heading_deg: (pos.coords.heading !== null && Number.isFinite(pos.coords.heading)) ? pos.coords.heading : null,
            recorded_at: recordedAtIso
        });
        checkStopArrivalDualRadius(lat, lon, tripType, tripId);

    }, (err) => {
        console.error("GPS Watch Error:", err);
        const locationDisplay = document.getElementById('location-display');
        if (locationDisplay && !lastLat) {
            locationDisplay.textContent = err.code === 1 ? 'Location Permission Denied' : 'GPS Signal Lost';
            locationDisplay.classList.add('gps-error');
        }
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 });
}

function advanceStopIndex(newIndex, tripId) {
    if (newIndex > currentStopIndex) {
        currentStopIndex = newIndex;
        // Point 8 — Forward only stop progression — stop index must never decrease
        const token = JSON.parse(localStorage.getItem('driverSession'))?.token;
        fetch(`${BACKEND_URL}/api/trip/stop-index`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ trip_id: tripId, stop_index: currentStopIndex })
        }).then(async res => {
            if (!res.ok) console.error("Error updating stop index in DB:", await res.text());
        });
    }
}

async function checkStopArrivalDualRadius(lat, lon, tripType, tripId) {
    const route = getRoute(tripType);
    if (currentStopIndex >= route.length) return;

    const next = route[currentStopIndex];
    const dist = haversineDistance(lat, lon, next.lat, next.lon);
    const nextStopDisplay = document.getElementById('next-stop-display');

    const isFinalStop = currentStopIndex === route.length - 1;
    const REACHED_RADIUS = isFinalStop ? 500 : 60;
    const APPROACHING_RADIUS = isFinalStop ? 700 : 100;
    const CONFIRM_DURATION = 7000;

    if (dist <= REACHED_RADIUS) {
        if (stopConfirmationIndex !== currentStopIndex) {
            stopConfirmationIndex = currentStopIndex;
            stopConfirmationStart = Date.now();
        } else if (Date.now() - stopConfirmationStart >= CONFIRM_DURATION) {
            const stopKey = `${tripId}-${currentStopIndex}`;
            if (!alreadyMarked.has(stopKey)) {
                alreadyMarked.add(stopKey);
                recordStopArrival(tripId, next.name, currentStopIndex);
                
                route[currentStopIndex].arrivedAt = new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
                if (typeof markStopVisited === 'function') markStopVisited(currentStopIndex);
                
                advanceStopIndex(currentStopIndex + 1, tripId);
            }

            stopConfirmationIndex = null;
            stopConfirmationStart = null;

            if (nextStopDisplay) {
                nextStopDisplay.textContent = currentStopIndex < route.length ? route[currentStopIndex].name : 'Arrived';
            }
        }
    } else {
        if (stopConfirmationIndex === currentStopIndex) {
            stopConfirmationIndex = null;
            stopConfirmationStart = null;
        }

        if (dist <= APPROACHING_RADIUS) {
            if (nextStopDisplay) {
                nextStopDisplay.textContent = 'Approaching ' + next.name;
            }
        } else {
            if (nextStopDisplay) {
                nextStopDisplay.textContent = next.name;
            }
        }
    }
}

// UPDATE 1 — clearWatch replaced with clearTimeout
async function endTrip() {
    const tripId = localStorage.getItem('activeTripId');
    const btn = document.getElementById('start-btn');
    if (!tripId) return;

    // Visual feedback
    btn.disabled = true;
    btn.textContent = 'Ending...';

    // FIX: Use AbortController so the request cannot hang indefinitely.
    // If the backend takes more than 10 seconds to respond, we abort and let the driver retry.
    const controller = new AbortController();
    const endTripTimeout = setTimeout(() => controller.abort(), 10000);

    const token = JSON.parse(localStorage.getItem('driverSession'))?.token;
    try {
        const res = await fetch(`${BACKEND_URL}/api/trip/end`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ trip_id: tripId }),
            signal: controller.signal
        });
        clearTimeout(endTripTimeout);
        
        if (!res.ok) {
            const errData = await res.json();
            console.error("End trip error:", errData.error);
            alert("Failed to end trip: " + (errData.error || "Unknown error"));
            btn.textContent = 'End Trip';
            btn.disabled = false;
            return;
        }
    } catch (err) {
        clearTimeout(endTripTimeout);
        if (err.name === 'AbortError') {
            console.error("End trip request timed out after 10 seconds.");
            alert("Request timed out. The server took too long to respond. Please try again.");
        } else {
            console.error("Network error ending trip:", err);
            alert("Failed to end trip due to network error.");
        }
        btn.textContent = 'End Trip';
        btn.disabled = false;
        return;
    }

    if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
        watchId = null;
    }
    
    if (window.gpsRetryInterval) {
        clearInterval(window.gpsRetryInterval);
        window.gpsRetryInterval = null;
    }

    stopTripTimer();
    const endedBusId = localStorage.getItem('activeBusId') || (JSON.parse(localStorage.getItem('driverSession') || '{}').assignedBus);

    localStorage.removeItem('activeTripId');
    localStorage.removeItem('activeBusId');
    localStorage.removeItem('activeTripType');
    if (tripId) localStorage.removeItem(`wimb_trip_seq_${tripId}`);
    localStorage.removeItem(PENDING_GPS_STORAGE_KEY);
    currentRouteStatus = 'not_applicable';
    currentFullRouteGeometry = null;
    const tripSelectEnd = document.getElementById('trip-select');
    if (tripSelectEnd) tripSelectEnd.disabled = false;
    hideRouteStatusHint();
    if (typeof clearTripRouteLine === 'function') clearTripRouteLine();
    if (gpsFlushTimer) {
        clearTimeout(gpsFlushTimer);
        gpsFlushTimer = null;
    }
    // DO NOT clear bustrack_last_location, so the map can instantly show a marker on next start

    releaseWakeLock(); // Release wake lock

    // Hide the screen-off warning banner
    const screenWarn = document.getElementById('screen-off-warning');
    if (screenWarn) screenWarn.classList.remove('visible');

    // Auto-clear chat for this bus when the trip ends
    // Clear chat for ended bus if available
    if (endedBusId && typeof clearChatOnTripEnd === 'function') {
        await clearChatOnTripEnd(endedBusId).catch(() => {});
    }

    location.reload();
}

// UPDATE 13 — Trip Recovery After Page Refresh
async function recoverActiveTrip() {
    const session = JSON.parse(localStorage.getItem('driverSession'));
    if (!session || !session.token) return;

    let trip = null;
    try {
        const res = await fetch(`${BACKEND_URL}/api/trip/active/me`, {
            headers: { 'Authorization': `Bearer ${session.token}` }
        });
        if (res.ok) {
            const payload = await res.json();
            trip = payload && payload.trip ? payload.trip : null;
        } else if (res.status === 401 || res.status === 403) {
            return;
        }
    } catch (err) {
        console.warn('Recover active trip network fallback failed:', err);
    }

    if (!trip) return; // No active trip to recover

    localStorage.setItem('activeTripId', trip.id);
    localStorage.setItem('activeBusId',  trip.bus_id);
    localStorage.setItem('activeTripType', trip.trip_type);

    activeTripId       = trip.id;
    currentTripType    = trip.trip_type;
    const tripSelectRecover = document.getElementById('trip-select');
    if (tripSelectRecover) {
        tripSelectRecover.value = trip.trip_type || 'morning';
        tripSelectRecover.disabled = true;
    }
    currentRouteStatus = trip.route_status || (trip.trip_type === 'morning' ? 'pending_gps' : 'not_applicable');
    currentFullRouteGeometry = Array.isArray(trip.route_geometry) ? trip.route_geometry : null;

    if (trip.trip_type === 'morning' && currentFullRouteGeometry && typeof updateTripRouteLine === 'function') {
        updateTripRouteLine(trip.remaining_route_geometry || currentFullRouteGeometry, currentFullRouteGeometry);
    } else if (trip.trip_type === 'evening' && typeof clearTripRouteLine === 'function') {
        clearTripRouteLine();
    }
    
    // Point 8 — Forward only stop progression — stop index must never decrease
    const recoveredIndex = trip.current_stop_index || 0;
    if (recoveredIndex > currentStopIndex) {
        currentStopIndex = recoveredIndex;
    }

    // Restore timer from actual start time
    if (trip.started_at) {
        const startedAt  = new Date(trip.started_at).getTime();
        tripStartTime    = startedAt;
        // timer.js should handle tripStartTime if it's external or uses global
        startTripTimer(startedAt); 
    }

    // Resume GPS

    startDriverGPS(trip.id, trip.bus_id, trip.trip_type);
    requestWakeLock(); // Re-acquire wake lock on recovery

    // Update UI
    const btn = document.getElementById('start-btn');
    if (btn) {
        btn.textContent  = 'End Trip';
        btn.style.background = '#DC2626';
        btn.onclick      = endTrip;
    }

    // Show the screen-off warning banner on recovery too
    const screenWarn = document.getElementById('screen-off-warning');
    if (screenWarn) screenWarn.classList.add('visible');

    const nextStopDisplay = document.getElementById('next-stop-display');
    if (nextStopDisplay) {
        const route = getRoute(trip.trip_type);
        nextStopDisplay.textContent = currentStopIndex < route.length ? route[currentStopIndex].name : 'Arrived';
    }
}

window.startTrip = startTrip;
window.endTrip = endTrip;
window.recoverActiveTrip = recoverActiveTrip;

// --- V3 SOS FUNCTIONALITY ---
window.triggerSOS = async function() {
    const driver = JSON.parse(localStorage.getItem('driverSession'));
    if (!driver) return;
    
    let busId = driver.assignedBus || driver.busId;
    if (!busId) { alert("No bus assigned!"); return; }

    const btn = document.getElementById('sos-btn');
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> SENDING...';
    btn.disabled = true;

    try {
        const token = JSON.parse(localStorage.getItem('driverSession'))?.token;
        const res = await fetch(`${BACKEND_URL}/api/trip/sos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ bus_id: busId, latitude: lastLat || null, longitude: lastLon || null })
        });
        if (!res.ok) throw new Error("Failed to send SOS via backend");

        btn.innerHTML = '<i class="fas fa-check"></i> SOS SENT!';
        btn.style.background = '#991b1b'; // Darker red to indicate it is active
        // Show the post-SOS emergency panel with chat option
        if (typeof openSosPanel === 'function') openSosPanel();
    } catch (err) {
        console.error(err);
        alert("Failed to send SOS! " + err.message);
        btn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> SOS EMERGENCY';
        btn.disabled = false;
    }
};
