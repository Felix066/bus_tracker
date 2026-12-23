// js/student-console.js

let activeTripId = null;
let currentTripType = null;
let busId = null;

let lastLocationUpdatedAt = 0;
let lastEndedTripId = null;
let cachedRouteTripId = null;
let cachedRouteVersion = 0;
let cachedFullRouteGeometry = null;
let cachedRouteSegmentIndex = -1;
let cachedRouteUpdatedAt = null;
try {
    const sp = new URLSearchParams(window.location.search);
    const rawBusParam = sp.get('bus') || sp.get('busId') || '';
    const busNum = rawBusParam.replace(/\D/g, '');
    const normalizedBus = busNum ? `Bus ${busNum}` : rawBusParam.trim();
    lastEndedTripId = normalizedBus
        ? (sessionStorage.getItem('lastEndedTripId_' + normalizedBus) || sessionStorage.getItem('lastEndedTripId_' + rawBusParam) || null)
        : null;
} catch (e) {}

let lastReverseGeocodeTime = 0;
let lastReverseGeocodeLat = null;
let lastReverseGeocodeLon = null;

let globalTripStartTime = null;

// Student GPS coords (updated by watchPosition)
let studentLatGlobal = null;
let studentLonGlobal = null;
let studentAccuracyGlobal = null;

// ============================================================================
// SHARED ETA — Viewer session & heartbeat (new architecture)
// ETA is computed server-side once per bus and broadcast via Supabase Realtime.
// Students NEVER call /api/route/eta directly.
// ============================================================================
let viewerSessionId = null;         // Session ID returned by /api/buses/:busId/view
let etaHeartbeatTimer = null;       // setInterval handle for heartbeat
let etaRealtimeChannel = null;      // Supabase Realtime channel for ETA updates
const HEARTBEAT_INTERVAL_MS = 20000; // 20s — must be < VIEWER_TTL_MS (60s) on server

/**
 * Register this browser tab as an active viewer of the bus.
 * Triggers backend ETA polling if not already running for this bus.
 */
async function registerAsViewer() {
    // Phase 8: Use explicit trip_type (never rely on hardcoded 12:00 PM clock check)
    if (currentTripType === 'evening') {
        console.log('[SharedETA] Evening trip — destination ETA polling disabled');
        return;
    }

    const session = JSON.parse(localStorage.getItem('userSession') || '{}');
    const token = session.token;
    if (!token || !busId) return;

    try {
        const res = await fetch(`${BACKEND_URL}/api/buses/${encodeURIComponent(busId)}/view`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        });
        if (res.ok) {
            const data = await res.json();
            if (data.disabled) return;
            viewerSessionId = data.sessionId;
            console.log('[SharedETA] Registered as viewer, sessionId:', viewerSessionId?.slice(0, 8));

            // Start heartbeat to keep session alive
            startETAHeartbeat(token);

            // Fetch the latest cached ETA immediately (no wait for next broadcast)
            fetchLatestETA(token);
        }
    } catch (e) {
        console.warn('[SharedETA] Could not register viewer:', e.message);
    }
}

/**
 * Fetch the current cached ETA from the backend (one-time on page load).
 * Subsequent updates arrive via Realtime.
 */
async function fetchLatestETA(token) {
    try {
        const res = await fetch(`${BACKEND_URL}/api/buses/${encodeURIComponent(busId)}/eta`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.ok) {
            const data = await res.json();
            if (data.success && data.status !== 'UNAVAILABLE' && typeof RoadETA !== 'undefined') {
                RoadETA.applySharedETA(data, 0, 0);
            }
        }
    } catch (e) {
        console.warn('[SharedETA] Could not fetch initial ETA:', e.message);
    }
}

/**
 * Send periodic heartbeat to keep the viewer session alive.
 * If session expires (410 response), re-register automatically.
 */
function startETAHeartbeat(token) {
    if (etaHeartbeatTimer) clearInterval(etaHeartbeatTimer);

    etaHeartbeatTimer = setInterval(async () => {
        if (!viewerSessionId) return;
        try {
            const res = await fetch(`${BACKEND_URL}/api/buses/${encodeURIComponent(busId)}/heartbeat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                body: JSON.stringify({ sessionId: viewerSessionId })
            });
            if (res.status === 410) {
                // Session expired — re-register
                console.warn('[SharedETA] Session expired, re-registering...');
                viewerSessionId = null;
                await registerAsViewer();
            }
        } catch (e) {
            // Non-fatal — server TTL will handle cleanup
        }
    }, HEARTBEAT_INTERVAL_MS);
}

/**
 * Subscribe to Supabase Realtime channel for ETA broadcasts from the backend.
 * ALL students watching the same bus share ONE ETA calculation.
 */
function subscribeToETAChannel() {
    if (currentTripType !== 'morning') return;
    if (!busId || !window.supabase) return;
    if (etaRealtimeChannel) supabase.removeChannel(etaRealtimeChannel);

    const instId = _getActiveInstitutionId();
    const channelName = instId ? `bus-eta-${instId}-${busId}` : `bus-eta-${busId}`;
    etaRealtimeChannel = supabase
        .channel(channelName)
        .on('broadcast', { event: 'eta_update' }, ({ payload }) => {
            if (currentTripType !== 'morning') return;
            if (typeof RoadETA !== 'undefined') {
                // Get current smoothed speed for local ETA computation if needed
                const lastSpeed = typeof lastGPSSpeedKmh !== 'undefined' ? lastGPSSpeedKmh : 0;
                RoadETA.applySharedETA(payload, lastSpeed, lastSpeed);
            }
        })
        .subscribe();

    console.log(`[SharedETA] Subscribed to ${channelName}`);
}

/**
 * Clean up viewer session on page close (best-effort — TTL handles it anyway).
 * Uses /api/buses/:busId/leave (POST) because navigator.sendBeacon() always sends
 * HTTP POST and cannot attach Authorization headers — the server /leave route is
 * intentionally auth-free, secured only by the random sessionId UUID.
 */
function unregisterViewer() {
    if (!viewerSessionId || !busId) return;

    // Use sendBeacon for reliability on page close.
    // NOTE: sendBeacon sends POST — we use /leave (not DELETE /view) for this reason.
    const url = `${BACKEND_URL}/api/buses/${encodeURIComponent(busId)}/leave`;
    const data = JSON.stringify({ sessionId: viewerSessionId });
    try {
        navigator.sendBeacon(url, new Blob([data], { type: 'application/json' }));
    } catch (e) {
        // Ignored — server TTL handles cleanup
    }

    if (etaHeartbeatTimer) clearInterval(etaHeartbeatTimer);
    if (etaRealtimeChannel) supabase.removeChannel(etaRealtimeChannel);
}

window.addEventListener('beforeunload', unregisterViewer);
window.addEventListener('pagehide', unregisterViewer); // Safari/iOS

document.addEventListener('DOMContentLoaded', async () => {
    // 1. Get Bus ID from URL
    const params = new URLSearchParams(window.location.search);
    const busParam = params.get('bus'); // e.g. "Bus4"
    if (!busParam) {
        window.location.href = 'student-dashboard.html';
        return;
    }
    const busNum = busParam.replace(/\D/g, '');
    busId = busNum ? `Bus ${busNum}` : busParam.trim();

    // 1b. Load destination from admin (road-eta.js) — non-blocking
    if (typeof RoadETA !== 'undefined') {
        RoadETA.init().catch(() => {});
    }

    // 2. Fetch Active Trip and Initial Location first so explicit trip_type is known
    const trip = await getTripInfo(busId);
    const locData = await getBusLocation(busId);
    
    const locRes = { data: locData ? [locData] : null };

    // 3. Fetch Driver Details (Do this early so the UI updates)
    let driverName = 'Unknown Driver';
    try {
        const res = await fetch(`${BACKEND_URL}/api/public/bus-status/${busId}`);
        if (res.ok) {
            const data = await res.json();
            if (data.session_driver) driverName = data.session_driver;
            else if (data.bus_driver) driverName = data.bus_driver;
        }
    } catch(e) {}

    const driverEl = document.getElementById('driver-name-display');
    if (driverEl) driverEl.textContent = driverName;
    const busLabelEl = document.getElementById('assigned-bus-label');
    if (busLabelEl) busLabelEl.textContent = busId;

    if (!trip) {
        const locEl = document.getElementById('location-display');
        if (locEl) locEl.textContent = 'Bus at Depot — No active trip for ' + busId;
        initMap('morning');
        
        let startLat = (locRes.data && locRes.data[0] && locRes.data[0].latitude) ? locRes.data[0].latitude : null;
        let startLon = (locRes.data && locRes.data[0] && locRes.data[0].longitude) ? locRes.data[0].longitude : null;
        if (!startLat) {
            const routeStops = (typeof getRoute === 'function') ? getRoute('morning') : [];
            startLat = (routeStops && routeStops[0]) ? routeStops[0].lat : 8.8932;
            startLon = (routeStops && routeStops[0]) ? routeStops[0].lon : 76.6141;
        }
        processNewLocation(startLat, startLon, 0);
        subscribeToLiveUpdates();
        return;
    }

    activeTripId = trip.id;
    currentTripType = trip.trip_type;
    const isTripActive = trip.status === 'active';
    if (typeof RoadETA !== 'undefined' && typeof RoadETA.setTripType === 'function') {
        RoadETA.setTripType(currentTripType);
    }

    const isAfternoon = currentTripType === 'evening' || currentTripType === 'afternoon';
    const destSection = document.getElementById('dest-eta-section');
    if (destSection) {
        if (isAfternoon) {
            destSection.style.display = 'none';
        } else {
            destSection.style.display = 'block';
        }
    }

    // Subscribe to shared ETA only for active morning trips (after trip_type is verified)
    if (isTripActive && currentTripType === 'morning') {
        subscribeToETAChannel();
        registerAsViewer(); // non-blocking — updates arrive via Realtime
    }

    try {
        const res = await fetch(`${BACKEND_URL}/api/public/bus-status/${busId}`);
        if (res.ok) {
            const data = await res.json();
            if (!isTripActive) {
                handleTripEnded();
            }
        }
    } catch(e) {}

    // 4. Initialize Map and Timer
    initMap(currentTripType || 'morning');
    
    const statusBar = document.getElementById('trip-status-bar');
    if (isTripActive && statusBar) {
        statusBar.classList.add('visible');
    }
    
    if (isTripActive && trip && trip.started_at) {
        globalTripStartTime = new Date(trip.started_at).getTime();
        startTripTimer(globalTripStartTime);
    }

    // 5. Display Initial Location Immediately (with route fallback if DB has no pings yet)
    let initialLat = null, initialLon = null, initialSpeed = 0;
    if (locRes.data && locRes.data.length > 0 && locRes.data[0] && locRes.data[0].latitude) {
        initialLat = locRes.data[0].latitude;
        initialLon = locRes.data[0].longitude;
        initialSpeed = locRes.data[0].speed_kmh || 0;
    }

    if (!initialLat) {
        try {
            const res = await fetch(`${BACKEND_URL}/api/location/bus/${encodeURIComponent(busId)}`);
            if (res.ok) {
                const json = await res.json();
                if (json && json.location && json.location.latitude) {
                    initialLat = json.location.latitude;
                    initialLon = json.location.longitude;
                    initialSpeed = json.location.speed_kmh || 0;
                }
            }
        } catch(e) {}
    }

    // Default route start fallback if no pings exist anywhere yet
    if (!initialLat) {
        const routeStops = (typeof getRoute === 'function') ? getRoute(currentTripType || 'morning') : [];
        initialLat = (routeStops && routeStops[0]) ? routeStops[0].lat : 8.8932;
        initialLon = (routeStops && routeStops[0]) ? routeStops[0].lon : 76.6141;
        initialSpeed = 0;
    }

    // Render initial location immediately on map and cards
    processNewLocation(initialLat, initialLon, initialSpeed);

    // Hydrate saved road route & progress for morning trips (never mutates or clears on GPS loss)
    if (isTripActive && activeTripId) {
        await syncActiveTripRoute();
    }

    // 6. Subscribe to Realtime Updates
    subscribeToLiveUpdates();

    // 7. Auto-detect student position for personal stop AI ETA
    if (isTripActive) {
        checkLocationSharingPrompt();
    }
});

function _sliceRemainingRouteLocal(fullCoords, segmentIndex, anchor) {
    if (!Array.isArray(fullCoords) || fullCoords.length < 2) return [];
    const safeIdx = Math.max(0, Math.min(fullCoords.length - 2, Number(segmentIndex) || 0));
    const startPt = (Array.isArray(anchor) && anchor.length >= 2 && Number.isFinite(Number(anchor[0])) && Number.isFinite(Number(anchor[1])))
        ? [Number(anchor[0]), Number(anchor[1])]
        : fullCoords[safeIdx];
    return [startPt, ...fullCoords.slice(safeIdx + 1)];
}

async function syncActiveTripRoute() {
    if (!activeTripId) return;
    const instId = _getActiveInstitutionId();
    if (!instId) return;
    try {
        const hasCache = cachedRouteTripId === activeTripId && Array.isArray(cachedFullRouteGeometry) && cachedFullRouteGeometry.length >= 2 && cachedRouteVersion > 0;
        const params = [`institution_id=${encodeURIComponent(instId)}`];
        if (hasCache) {
            params.push('client_slice=1');
            params.push(`known_version=${encodeURIComponent(cachedRouteVersion)}`);
        }
        const res = await fetch(`${BACKEND_URL}/api/public/trip/${encodeURIComponent(activeTripId)}/route?${params.join('&')}`);
        if (!res.ok) return;
        const data = await res.json();
        if (!data.success) return;
        if (data.trip_type === 'evening') {
            cachedRouteTripId = null;
            cachedRouteVersion = 0;
            cachedFullRouteGeometry = null;
            cachedRouteSegmentIndex = -1;
            cachedRouteUpdatedAt = null;
            if (typeof clearTripRouteLine === 'function') clearTripRouteLine();
            return;
        }
        if (data.trip_type !== 'morning' || data.route_status !== 'ready') return;

        if (data.unchanged_full && hasCache) {
            const segIdx = Number(data.route_segment_index) || 0;
            const updAt = data.route_updated_at || null;
            // Skip redundant polyline redraws when nothing moved
            if (segIdx === cachedRouteSegmentIndex && updAt === cachedRouteUpdatedAt) {
                return;
            }
            cachedRouteSegmentIndex = segIdx;
            cachedRouteUpdatedAt = updAt;
            const anchor = (Number.isFinite(Number(data.last_reliable_lat)) && Number.isFinite(Number(data.last_reliable_lng)))
                ? [Number(data.last_reliable_lat), Number(data.last_reliable_lng)]
                : null;
            const remainingLocal = _sliceRemainingRouteLocal(cachedFullRouteGeometry, segIdx, anchor);
            if (remainingLocal.length >= 2 && typeof updateTripRouteLine === 'function') {
                updateTripRouteLine(remainingLocal, null);
            }
            return;
        }

        if (Array.isArray(data.full_route_geometry) && data.full_route_geometry.length >= 2) {
            cachedRouteTripId = activeTripId;
            cachedRouteVersion = Number(data.route_version) || 1;
            cachedFullRouteGeometry = data.full_route_geometry;
            cachedRouteSegmentIndex = Number(data.route_segment_index) || 0;
            cachedRouteUpdatedAt = data.route_updated_at || null;
            if (typeof updateTripRouteLine === 'function') {
                updateTripRouteLine(data.remaining_route_geometry || data.full_route_geometry, cachedFullRouteGeometry);
            }
        }
    } catch (e) {
        // Keep previously drawn route intact during temporary network loss
        console.warn('[RouteSync] Preserving existing route on network error:', e.message);
    }
}

function _getActiveInstitutionId() {
    try {
        const raw = sessionStorage.getItem('current_institution') || localStorage.getItem('wimb_institution');
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.id) return parsed.id;
        }
        const userSes = JSON.parse(localStorage.getItem('userSession') || 'null');
        return (userSes && userSes.institution_id) || null;
    } catch (e) {
        return null;
    }
}

function subscribeToLiveUpdates() {
    if (!window.supabase) {
        console.warn('[Realtime] Supabase not available — relying on 3s polling fallback.');
        return;
    }
    const instId = _getActiveInstitutionId();
    supabase.channel(`bus-${busId}-live`)
        .on('postgres_changes', {
            event: '*', // Listen to INSERT and UPDATE since we are using UPSERT
            schema: 'public',
            table: 'current_bus_locations'
        }, (payload) => {
            if (payload.new) {
                if (instId && payload.new.institution_id && payload.new.institution_id !== instId) return;
                const payloadBusId = (payload.new.bus_id || '').replace(/\s+/g, '').toLowerCase();
                const expectedBusId = busId.replace(/\s+/g, '').toLowerCase();
                if (payloadBusId === expectedBusId) {
                    const locTime = new Date(payload.new.updated_at || Date.now()).getTime();
                    if (locTime > lastLocationUpdatedAt) {
                        lastLocationUpdatedAt = locTime;
                        if (activeTripId) {
                            processNewLocation(payload.new.latitude, payload.new.longitude, payload.new.speed_kmh);
                        }
                        if (payload.new.trip_id && !activeTripId && payload.new.trip_id !== lastEndedTripId) {
                            activeTripId = payload.new.trip_id;
                            // Reload to fully initialize active trip UI
                            location.reload();
                        }
                    }
                }
            }
        })
        .on('postgres_changes', {
            event: 'UPDATE',
            schema: 'public',
            table: 'driver_sessions'
        }, (payload) => {
            if (payload.new) {
                if (instId && payload.new.institution_id && payload.new.institution_id !== instId) return;
                const payloadBusId = (payload.new.bus_id || '').replace(/\s+/g, '').toLowerCase();
                const expectedBusId = busId.replace(/\s+/g, '').toLowerCase();
                if (payloadBusId === expectedBusId) {
                    if (payload.new.is_online === false) {
                        handleDriverOffline();
                    } else if (payload.new.is_online === true) {
                        handleDriverOnline();
                    }
                }
            }
        })
        .on('postgres_changes', {
            event: 'UPDATE',
            schema: 'public',
            table: 'trips'
        }, (payload) => {
            if (payload.new && (!instId || !payload.new.institution_id || payload.new.institution_id === instId) && (payload.new.id === activeTripId || (payload.new.bus_id && busId && payload.new.bus_id.replace(/\s+/g, '').toLowerCase() === busId.replace(/\s+/g, '').toLowerCase()))) {
                if (payload.new.status === 'completed' || payload.new.status === 'cancelled') {
                    handleTripEnded();
                }
            }
        })
        .subscribe();

    // Fallback: Check driver and trip status every 3 seconds
    // This guarantees instant updates even if Supabase Realtime is not enabled for these tables
    setInterval(async () => {
        try {
            const instParam = instId ? `institution_id=${encodeURIComponent(instId)}` : '';
            const statusParams = [activeTripId ? `trip_id=${encodeURIComponent(activeTripId)}` : '', instParam].filter(Boolean).join('&');
            const queryUrl = `${BACKEND_URL}/api/public/bus-status/${encodeURIComponent(busId)}${statusParams ? '?' + statusParams : ''}`;
            const res = await fetch(queryUrl);
            if (res.ok) {
                const data = await res.json();
                
                // 1. Check if trip ended
                if (activeTripId && (data.trip_status === 'completed' || data.trip_status === 'cancelled')) {
                    handleTripEnded();
                    return;
                }
            }
            
            // 2. Fetch live location as fallback for Realtime (active trips only)
            const locUrl = `${BACKEND_URL}/api/location/bus/${encodeURIComponent(busId)}${instParam ? '?' + instParam : ''}`;
            const locRes = activeTripId ? await fetch(locUrl) : null;
            if (locRes && locRes.ok) {
                const locData = await locRes.json();
                if (locData.success && locData.location) {
                    const loc = locData.location;
                    if (loc.latitude && loc.longitude) {
                        const locTime = new Date(loc.updated_at || Date.now()).getTime();
                        if (locTime > lastLocationUpdatedAt) {
                            lastLocationUpdatedAt = locTime;
                            processNewLocation(loc.latitude, loc.longitude, loc.speed_kmh);
                        }
                    }
                }
            }
            if (activeTripId && currentTripType === 'morning') {
                syncActiveTripRoute();
            }
        } catch(e) {
            // Internet disconnection: preserve last reliable marker & route and clearly show Connection lost
            if (activeTripId) {
                const statusText = document.getElementById('trip-status-text');
                if (statusText) {
                    const ts = lastGPSTime ? new Date(lastGPSTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                    statusText.textContent = ts ? `Connection lost — Last updated ${ts}` : 'Connection lost — Preserving last known route';
                    statusText.style.color = '#d97706';
                }
            }
        }

        // 3. Check for app crash / forced close (no GPS for 90s)
        if (lastGPSTime > 0) {
            const timeDiffMs = Date.now() - lastGPSTime;
            if (timeDiffMs > 90000) { 
                handleDriverOffline();
            }
        }
    }, 3000);
}

function handleDriverOffline() {
    if (deadReckonTimer) clearInterval(deadReckonTimer);
    
    const statusBar = document.getElementById('trip-status-bar');
    const statusText = document.getElementById('trip-status-text');
    const statusDot = statusBar ? statusBar.querySelector('[class^="status-dot"]') : null;
    
    if (statusBar && statusText) {
        statusBar.classList.add('visible'); // MAKE VISIBLE
        statusBar.style.background = 'rgba(239, 68, 68, 0.1)';
        statusBar.style.border = '1px solid rgba(239, 68, 68, 0.2)';
        const ts = lastGPSTime ? new Date(lastGPSTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
        statusText.textContent = ts ? `Location unavailable — Last updated ${ts}` : 'Location unavailable — Last known location';
        statusText.style.color = '#ef4444';
        if (statusDot) {
            statusDot.style.background = '#ef4444';
            statusDot.style.boxShadow = '0 0 8px #ef4444';
        }
    }
    const liveBadge = document.getElementById('live-badge');
    if (liveBadge) {
        liveBadge.style.background = '#64748b';
        liveBadge.textContent = 'OFFLINE';
        liveBadge.style.boxShadow = 'none';
    }
}

function handleTripEnded() {
    if (deadReckonTimer) clearInterval(deadReckonTimer);
    if (typeof clearTripRouteLine === 'function') clearTripRouteLine();
    cachedRouteTripId = null;
    cachedRouteVersion = 0;
    cachedFullRouteGeometry = null;
    cachedRouteSegmentIndex = -1;
    cachedRouteUpdatedAt = null;

    lastEndedTripId = activeTripId;
    if (busId && activeTripId) {
        try { sessionStorage.setItem('lastEndedTripId_' + busId, activeTripId); } catch(e) {}
    }
    activeTripId = null;

    const statusBar = document.getElementById('trip-status-bar');
    const statusText = document.getElementById('trip-status-text');
    const statusDot = statusBar ? statusBar.querySelector('[class^="status-dot"]') : null;
    
    if (statusBar && statusText) {
        statusBar.classList.add('visible'); // MAKE VISIBLE
        statusBar.style.background = 'rgba(245, 158, 11, 0.1)';
        statusBar.style.border = '1px solid rgba(245, 158, 11, 0.2)';
        statusText.textContent = 'Trip Ended';
        statusText.style.color = '#f59e0b';
        if (statusDot) {
            statusDot.style.background = '#f59e0b';
            statusDot.style.boxShadow = '0 0 8px #f59e0b';
        }
    }
    
    const liveBadge = document.getElementById('live-badge');
    if (liveBadge) {
        liveBadge.style.background = '#64748b';
        liveBadge.textContent = 'TRIP ENDED';
        liveBadge.style.boxShadow = 'none';
    }

    const speedDisplay = document.getElementById('speed-display');
    if (speedDisplay) speedDisplay.textContent = '0 km/h';
    
    if (typeof stopTripTimer === 'function') stopTripTimer();
    
    const locationDisplay = document.getElementById('location-display');
    if (locationDisplay) locationDisplay.textContent = '-';
    
    if (typeof removeBusMarker === 'function') {
        removeBusMarker();
    }
    if (window.busMarker && window.map) {
        window.map.removeLayer(window.busMarker);
        window.busMarker = null;
    }
}

function handleDriverOnline() {
    const statusBar = document.getElementById('trip-status-bar');
    const statusText = document.getElementById('trip-status-text');
    const statusDot = statusBar ? statusBar.querySelector('[class^="status-dot"]') : null;
    
    // Only restore green status if the trip hasn't ended.
    if (activeTripId) {
        const instId = _getActiveInstitutionId();
        const qs = `trip_id=${encodeURIComponent(activeTripId)}${instId ? '&institution_id=' + encodeURIComponent(instId) : ''}`;
        fetch(`${BACKEND_URL}/api/public/bus-status/${encodeURIComponent(busId)}?${qs}`)
            .then(res => res.json())
            .then(data => {
                if (data && data.trip_status === 'active') {
                    if (statusBar && statusText) {
                        statusBar.classList.add('visible');
                        statusBar.style.background = '#F0FDF6';
                        statusBar.style.border = '1px solid #BBF0D6';
                        statusText.textContent = 'Trip active — GPS tracking live';
                        statusText.style.color = '#2A7D55';
                        if (statusDot) {
                            statusDot.className = 'status-dot-green';
                            statusDot.style.background = '#2A7D55';
                            statusDot.style.boxShadow = 'none';
                        }
                    }
                    
                    // Restart timer synchronized with actual trip start time
                    if (globalTripStartTime && typeof startTripTimer === 'function') {
                        startTripTimer(globalTripStartTime);
                    }
                }
            }).catch(e => console.error(e));
    }
}

let lastGPSLat = null;
let lastGPSLon = null;
let lastGPSTime = 0;
let lastGPSSpeedKmh = 30;
let deadReckonTimer = null;
const MAX_DEAD_RECKON_TIME_MS = 60000;

function processNewLocation(lat, lon, speedKmh) {
    // Save last received GPS coordinate and timestamp
    lastGPSLat = lat;
    lastGPSLon = lon;
    lastGPSTime = Date.now();
    if (speedKmh !== null && speedKmh !== undefined) {
        lastGPSSpeedKmh = speedKmh; // preserve actual speed (including 0)
    }

    // Reset signal check timer upon receiving fresh update
    if (deadReckonTimer) clearInterval(deadReckonTimer);
    
    // If we just recovered from a low signal state, restore UI (only if trip is active)
    if (activeTripId) {
        const statusText = document.getElementById('trip-status-text');
        if (statusText && statusText.textContent !== 'Trip active — GPS tracking live') {
            handleDriverOnline();
        }
    }
    
    // Periodically check if GPS stops updating
    deadReckonTimer = setInterval(() => {
        const elapsed = Date.now() - lastGPSTime;
        if (elapsed >= 5000) { // If no real update in 5 seconds
            const statusText = document.getElementById('trip-status-text');
            const statusBar = document.getElementById('trip-status-bar');
            if (statusText && activeTripId) {
                statusText.textContent = 'GPS Signal Low — Showing last known location';
                statusText.style.color = '#d97706'; // warning yellow/orange
                if (statusBar) {
                    statusBar.style.background = 'rgba(217, 119, 6, 0.1)';
                    statusBar.style.border = '1px solid rgba(217, 119, 6, 0.2)';
                }
                
                // Pause the timer since we aren't getting fresh updates!
                if (typeof stopTripTimer === 'function') stopTripTimer();
            }
        }
    }, 1000);

    // A. Update Speed Card
    const speedDisplay = document.getElementById('speed-display');
    if (speedDisplay && speedKmh !== null) {
        speedDisplay.textContent = Math.round(speedKmh) + ' km/h';
    }

    // B. Update Position Card (Reverse Geocoding)
    const now = Date.now();
    const locationDisplay = document.getElementById('location-display');
    if (locationDisplay) {
        let shouldGeocode = (now - lastReverseGeocodeTime > 25000);
        
        if (!shouldGeocode && lastReverseGeocodeLat !== null) {
            const distMoved = haversineDistance(lastReverseGeocodeLat, lastReverseGeocodeLon, lat, lon);
            if (distMoved > 200) shouldGeocode = true;
        }

        if (shouldGeocode || lastReverseGeocodeLat === null) {
            locationDisplay.classList.add('searching');
            geocodeIfNeeded(lat, lon).then(name => {
                locationDisplay.textContent = name;
                locationDisplay.classList.remove('searching');
                lastReverseGeocodeTime = now;
                lastReverseGeocodeLat  = lat;
                lastReverseGeocodeLon  = lon;
            });
        }
    }

    // Restore standard active tracking style if we received standard update
    const statusBar2 = document.getElementById('trip-status-bar');
    const statusText2 = document.getElementById('trip-status-text');
    const statusDot = statusBar2 ? statusBar2.querySelector('[class^="status-dot"]') : null;
    if (statusText2 && activeTripId) {
        statusText2.textContent = 'Trip active — GPS tracking live';
        statusText2.style.color = '#2A7D55';
        if (statusBar2) {
            statusBar2.style.background = '#F0FDF6';
            statusBar2.style.border = '1px solid #BBF0D6';
        }
        if (statusDot) {
            statusDot.style.background = '#2A7D55';
            statusDot.style.boxShadow = 'none';
        }
    }

    // C. Update Map Marker Smoothly (movement-gated: calm when stationary)
    const busLabel = busId.replace(/bus\s*/i, 'B').toUpperCase();
    if (typeof updateBusMarker === 'function') {
        updateBusMarker(lat, lon, busLabel, speedKmh);
    }

    // Proximity Background Notification
    if (studentLatGlobal && studentLonGlobal) {
        const distMeters = haversineDistance(lat, lon, studentLatGlobal, studentLonGlobal);
        if (distMeters < 1000 && !window.hasNotifiedNear) {
            window.hasNotifiedNear = true;
            if (window.Capacitor && window.Capacitor.Plugins.LocalNotifications) {
                window.Capacitor.Plugins.LocalNotifications.requestPermissions().then(() => {
                    window.Capacitor.Plugins.LocalNotifications.schedule({
                        notifications: [{
                            title: "Bus is Approaching!",
                            body: "Your bus is within 1 km.",
                            id: 1,
                            schedule: { at: new Date(Date.now() + 1000) }
                        }]
                    });
                });
            } else if (window.Notification && Notification.permission === "granted") {
                new Notification("Bus is Approaching!", { body: "Your bus is within 1 km." });
            }
        }
    }

    // D. Road-Based ETA: update speed, status, proximity display
    // ETA minutes are NOT computed here — they arrive via Supabase Realtime broadcast.
    // applySharedETA() is called by the Realtime listener in subscribeToETAChannel().
    // If no Realtime ETA received in 90s, road-eta.js falls back to local haversine.
    if (typeof RoadETA !== 'undefined') {
        RoadETA.update(lat, lon, speedKmh || lastGPSSpeedKmh, studentLatGlobal, studentLonGlobal, lastGPSTime, busId, studentAccuracyGlobal);
    }
}

async function geocodeIfNeeded(lat, lon) {
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3500);
        const backendBase = typeof BACKEND_URL !== 'undefined' ? BACKEND_URL : '';
        const response = await fetch(`${backendBase}/api/geocode/reverse?lat=${lat}&lon=${lon}`, { signal: controller.signal });
        clearTimeout(timeoutId);
        const data = await response.json();
        if (data && data.shortName) {
            return data.shortName;
        }
    } catch (err) {}
    return `${Number(lat).toFixed(4)}° N, ${Number(lon).toFixed(4)}° E`;
}

// ---------------------------------------------
// Optional Student Location Sharing
// ---------------------------------------------
function checkLocationSharingPrompt() {
    if (!sessionStorage.getItem(`locationPrompted_${busId}`)) {
        const modal = document.getElementById('locationPrompt');
        if (modal) modal.classList.add('active');
    } else if (sessionStorage.getItem(`locationGranted_${busId}`) === 'true') {
        startStudentGPS();
    }
}

document.getElementById('btn-deny')?.addEventListener('click', () => {
    sessionStorage.setItem(`locationPrompted_${busId}`, 'true');
    sessionStorage.setItem(`locationGranted_${busId}`, 'false');
    document.getElementById('locationPrompt').classList.remove('active');
});

document.getElementById('btn-allow')?.addEventListener('click', () => {
    sessionStorage.setItem(`locationPrompted_${busId}`, 'true');
    sessionStorage.setItem(`locationGranted_${busId}`, 'true');
    document.getElementById('locationPrompt').classList.remove('active');
    
    startStudentGPS();
});

let studentWatchId = null;

function startStudentGPS() {
    if (navigator.geolocation) {
        studentWatchId = navigator.geolocation.watchPosition((pos) => {
            const sLat = pos.coords.latitude;
            const sLon = pos.coords.longitude;
            const accuracy = pos.coords.accuracy;

            // Store globally for use in processNewLocation
            studentLatGlobal = sLat;
            studentLonGlobal = sLon;
            studentAccuracyGlobal = accuracy;

            // NOTE: Student marker removed from map per design requirements.
            // Student location is used internally for proximity/ETA only.
            
            // Road ETA update with student coords
            if (lastGPSLat && lastGPSLon && typeof RoadETA !== 'undefined') {
                RoadETA.update(lastGPSLat, lastGPSLon, lastGPSSpeedKmh, sLat, sLon, lastGPSTime, busId, studentAccuracyGlobal)
                    .catch(() => {});
            }
        }, (err) => {
            console.warn("Student GPS tracking error:", err);
        }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
    }
}

// ============================================================================
// FOLLOW BUS MODE — Always enabled (button removed, map always follows bus)
// ============================================================================
window.isFollowBusEnabled = true;

// toggleFollowBusMode and toggleNearbyAlert removed — UI buttons no longer exist.
// checkNearbyAlert is a no-op stub so map.js calls don't throw errors.
function checkNearbyAlert() {}
window.checkNearbyAlert = checkNearbyAlert;
