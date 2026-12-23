let map, busMarker, polyline;
const stopMarkers = [];

function createBusIcon(label = 'Bus') {
  let safeLabel = '';
  if (label !== null && label !== undefined) {
      safeLabel = String(label).replace(/[&<>'"]/g, tag => {
        switch (tag) {
          case '&': return '&amp;';
          case '<': return '&lt;';
          case '>': return '&gt;';
          case "'": return '&#39;';
          case '"': return '&quot;';
          default: return tag;
        }
      });
  } else {
      safeLabel = 'BUS';
  }

  return L.divIcon({
    className: 'custom-bus-icon',
    html: '<div style="display: flex; flex-direction: column; align-items: center; justify-content: center;">' +
          '<div style="font-size: 32px; filter: drop-shadow(0 4px 6px rgba(0,0,0,0.3)); line-height: 1;">🚌</div>' +
          '<div style="background: #1e40af; color: white; font-weight: 800; font-size: 11px; padding: 2px 6px; border-radius: 12px; border: 2px solid white; margin-top: -8px; white-space: nowrap; box-shadow: 0 2px 4px rgba(0,0,0,0.2); text-transform: uppercase;">' + 
          safeLabel + '</div></div>',
    iconSize: [45, 45],
    iconAnchor: [22, 22]
  });
}

function initMap(tripType) {
  map = L.map('map').setView([9.1500, 76.7200], 11);
  window.map = map;

  // Multiple tile server URLs to try, in order of preference.
  // The first entry is a LOCAL PROXY running on the backend server —
  // it fetches tiles server-side (bypassing firewall blocks on the browser).
  var backendBase = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.hostname === '')
    ? 'http://localhost:3001'
    : '';
  var tileServers = [
    { url: backendBase + '/tiles/{z}/{x}/{y}', attr: '&copy; OpenStreetMap contributors (via proxy)' },
    { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '&copy; OpenStreetMap contributors' },
    { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '&copy; OpenStreetMap contributors' },
    { url: 'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png', attr: '&copy; OpenStreetMap &copy; CARTO' },
    { url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png', attr: '&copy; OpenStreetMap &copy; CARTO' }
  ];

  var currentIdx = 0;
  var errorCount = 0;
  var currentLayer = null;
  var switched = false; // prevents rapid looping

  function tryTileServer(idx) {
    if (idx >= tileServers.length) {
      console.error('[Map] All tile servers exhausted.');
      return;
    }
    currentIdx = idx;
    errorCount = 0;
    switched = false;
    var srv = tileServers[idx];
    console.log('[Map] Trying tile server ' + idx + ': ' + srv.url);

    if (currentLayer) {
      try { map.removeLayer(currentLayer); } catch(e) {}
    }

    currentLayer = L.tileLayer(srv.url, {
      attribution: srv.attr,
      maxZoom: 19
    });

    currentLayer.on('tileerror', function() {
      errorCount++;
      // If more than 3 tiles fail, switch to the next server
      if (errorCount > 3 && !switched) {
        switched = true;
        console.warn('[Map] Tile server ' + idx + ' failed (' + errorCount + ' errors). Trying next...');
        tryTileServer(idx + 1);
      }
    });

    currentLayer.addTo(map);
  }

  tryTileServer(0);

  const route = getRoute(tripType);
  const coords = route.map(s => [s.lat, s.lon]);

  // Draw Route Polyline
  // polyline = L.polyline(coords, { color: '#2563EB', weight: 4, opacity: 0.8 }).addTo(map);

  // Draw Stop Markers
  // route.forEach((stop, i) => {
  //   const marker = L.circleMarker([stop.lat, stop.lon], {
  //     radius: 6,
  //     fillColor: 'white',
  //     color: '#2563EB',
  //     weight: 2,
  //     fillOpacity: 1
  //   }).addTo(map).bindPopup(stop.name);
  //   stopMarkers.push(marker);
  // });

  showCachedLocationIfAvailable();
  prewarmTileCache(map);

  // Google Maps–style camera follow: pause auto-follow when user drags the map,
  // and show a floating Recenter button to resume following the bus.
  attachFollowControl(map);

  return map;
}

function prewarmTileCache(map) {
  // Pre-warming disabled — was creating hidden map instances that fail on blocked networks
  console.log('[Cache] Tile pre-warming skipped (uses live tile server)');
}

const LOCATION_CACHE_KEY = 'bustrack_last_location';

function cacheCurrentLocation(lat, lon, accuracy) {
  try {
    localStorage.setItem(LOCATION_CACHE_KEY, JSON.stringify({
      lat: lat,
      lon: lon,
      accuracy: accuracy,
      timestamp: Date.now()
    }));
    console.log('[Cache] Location saved:', lat, lon);
  } catch {
    console.warn('[Cache] Could not save location');
  }
}

function getCachedLocation() {
  try {
    const cached = localStorage.getItem(LOCATION_CACHE_KEY);
    if (!cached) return null;
    const parsed = JSON.parse(cached);
    const ageMinutes = (Date.now() - parsed.timestamp) / 60000;
    if (ageMinutes > 10) {
      console.log('[Cache] Cached location too old:', ageMinutes.toFixed(1), 'minutes');
      return null;
    }
    console.log('[Cache] Using cached location from', ageMinutes.toFixed(1), 'minutes ago');
    return parsed;
  } catch {
    return null;
  }
}

function showCachedLocationIfAvailable() {
  const cached = getCachedLocation();
  if (!cached) return;

  if (!busMarker) {
    busMarker = L.marker([cached.lat, cached.lon], { icon: createBusIcon() }).addTo(map);
    window.busMarker = busMarker;
  } else {
    busMarker.setLatLng([cached.lat, cached.lon]);
  }
  map.setView([cached.lat, cached.lon], 14);

  const ageSeconds = Math.floor((Date.now() - cached.timestamp) / 1000);
  console.log('[Cache] Showing last known location', ageSeconds, 'seconds old');
}

// UPDATE 9 — Smooth Map Marker Movement (single cancellable RAF loop)
let activeMarkerAnimFrame = null;
let currentBusMarkerLabel = null;
let lastRenderedBusLat = null;
let lastRenderedBusLon = null;
let userPausedFollow = false;
let recenterControlBtn = null;
let isProgrammaticPan = false;

const STATIONARY_SPEED_KMH = 2;     // <= 2 km/h treated as stopped
const STATIONARY_JITTER_M = 10;     // ignore < 10m GPS drift while stopped
const MOVING_THRESHOLD_M = 4;       // ignore < 4m noise while moving
const MAX_GLIDE_DISTANCE_M = 500;   // snap directly if jump > 500m

function _updateRecenterButtonVisibility() {
  if (!recenterControlBtn) return;
  recenterControlBtn.style.display = userPausedFollow ? 'flex' : 'none';
}

function attachFollowControl(leafletMap) {
  if (!leafletMap || typeof L === 'undefined') return;

  leafletMap.on('dragstart', () => {
    if (!isProgrammaticPan) {
      userPausedFollow = true;
      _updateRecenterButtonVisibility();
    }
  });

  const RecenterControl = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd: function () {
      const btn = L.DomUtil.create('button', 'wimb-recenter-btn');
      btn.type = 'button';
      btn.title = 'Recenter on bus';
      btn.setAttribute('aria-label', 'Recenter map on bus');
      btn.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
        '<circle cx="12" cy="12" r="3"></circle>' +
        '<circle cx="12" cy="12" r="8"></circle>' +
        '<line x1="12" y1="2" x2="12" y2="4"></line>' +
        '<line x1="12" y1="20" x2="12" y2="22"></line>' +
        '<line x1="2" y1="12" x2="4" y2="12"></line>' +
        '<line x1="20" y1="12" x2="22" y2="12"></line>' +
        '</svg>' +
        '<span>Recenter</span>';
      btn.style.cssText =
        'display:none;align-items:center;gap:6px;padding:8px 12px;' +
        'background:#ffffff;color:#1e40af;border:1px solid #cbd5e1;' +
        'border-radius:999px;font-family:Inter,sans-serif;font-size:12px;' +
        'font-weight:700;cursor:pointer;box-shadow:0 4px 12px rgba(15,23,42,0.16);' +
        'margin-bottom:8px;margin-right:4px;';

      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.disableScrollPropagation(btn);
      L.DomEvent.on(btn, 'click', (e) => {
        L.DomEvent.preventDefault(e);
        recenterOnBus();
      });

      recenterControlBtn = btn;
      _updateRecenterButtonVisibility();
      return btn;
    }
  });

  new RecenterControl().addTo(leafletMap);
}

function recenterOnBus() {
  userPausedFollow = false;
  _updateRecenterButtonVisibility();
  if (!map) return;
  const lat = lastRenderedBusLat;
  const lon = lastRenderedBusLon;
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    isProgrammaticPan = true;
    map.panTo([lat, lon], { animate: true, duration: 0.6 });
    setTimeout(() => { isProgrammaticPan = false; }, 700);
  }
}

function animateMarker(marker, fromLat, fromLon, toLat, toLon, durationMs) {
  if (activeMarkerAnimFrame !== null) {
    cancelAnimationFrame(activeMarkerAnimFrame);
    activeMarkerAnimFrame = null;
  }
  const startTime = performance.now();

  function step(currentTime) {
    const elapsed = currentTime - startTime;
    const progress = Math.min(elapsed / durationMs, 1);
    const lat = fromLat + (toLat - fromLat) * progress;
    const lon = fromLon + (toLon - fromLon) * progress;
    marker.setLatLng([lat, lon]);
    if (progress < 1) {
      activeMarkerAnimFrame = requestAnimationFrame(step);
    } else {
      activeMarkerAnimFrame = null;
    }
  }

  activeMarkerAnimFrame = requestAnimationFrame(step);
}

if (typeof window.isFollowBusEnabled === 'undefined') {
  window.isFollowBusEnabled = true; // Auto-follow bus by default when moving
}

let lastMarkerUpdateTime = 0;

function updateBusMarker(lat, lon, label = 'Bus', speedKmh = null) {
  if (!map || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return;
  lat = Number(lat);
  lon = Number(lon);
  const now = Date.now();
  const targetZoom = map.getZoom() < 13 ? 15 : map.getZoom();

  if (!busMarker) {
    busMarker = L.marker([lat, lon], { icon: createBusIcon(label) }).addTo(map);
    window.busMarker = busMarker;
    currentBusMarkerLabel = label;
    lastRenderedBusLat = lat;
    lastRenderedBusLon = lon;
    isProgrammaticPan = true;
    map.setView([lat, lon], targetZoom);
    setTimeout(() => { isProgrammaticPan = false; }, 400);
    if (typeof checkNearbyAlert === 'function') checkNearbyAlert(lat, lon);
    lastMarkerUpdateTime = now;
    return;
  }

  // Only update marker icon if label actually changed (avoids DOM flicker)
  if (label !== currentBusMarkerLabel) {
    busMarker.setIcon(createBusIcon(label));
    currentBusMarkerLabel = label;
  }

  const oldPos = busMarker.getLatLng();
  let distance = 0;
  if (typeof haversineDistance === 'function') {
    distance = haversineDistance(oldPos.lat, oldPos.lng, lat, lon);
  } else {
    const dLat = (lat - oldPos.lat) * 111320;
    const dLon = (lon - oldPos.lng) * 111320 * Math.cos(lat * Math.PI / 180);
    distance = Math.hypot(dLat, dLon);
  }

  // Movement & GPS jitter gate: keep marker and map completely calm while stopped
  const hasSpeed = typeof speedKmh === 'number' && Number.isFinite(speedKmh);
  const isStationary = hasSpeed && speedKmh <= STATIONARY_SPEED_KMH;
  const minMoveMeters = isStationary ? STATIONARY_JITTER_M : MOVING_THRESHOLD_M;

  if (distance < minMoveMeters) {
    return; // Bus is stationary / GPS jitter — do not move marker or pan camera
  }

  // Calculate dynamic animation duration based on update cadence
  let duration = 2000;
  if (lastMarkerUpdateTime > 0) {
    duration = now - lastMarkerUpdateTime;
    if (duration < 1000) duration = 1000;
    if (duration > 5000) duration = 5000;
  }
  lastMarkerUpdateTime = now;
  lastRenderedBusLat = lat;
  lastRenderedBusLon = lon;

  if (distance > MAX_GLIDE_DISTANCE_M) {
    if (activeMarkerAnimFrame !== null) {
      cancelAnimationFrame(activeMarkerAnimFrame);
      activeMarkerAnimFrame = null;
    }
    busMarker.setLatLng([lat, lon]);
  } else {
    animateMarker(busMarker, oldPos.lat, oldPos.lng, lat, lon, duration);
  }

  if (typeof checkNearbyAlert === 'function') checkNearbyAlert(lat, lon);

  // Google Maps–style camera follow: only pan when moving, auto-follow is active,
  // user hasn't dragged away, and the bus approaches the edge of the viewport.
  if (window.isFollowBusEnabled !== false && !userPausedFollow && map) {
    const safeBounds = map.getBounds().pad(-0.2);
    if (!safeBounds.contains([lat, lon])) {
      isProgrammaticPan = true;
      map.panTo([lat, lon], { animate: true, duration: 0.8 });
      setTimeout(() => { isProgrammaticPan = false; }, 900);
    }
  }
}


let maxReachedStopIndex = -1;

function setMaxReachedStopIndex(index) {
  if (index > maxReachedStopIndex) {
    maxReachedStopIndex = index;
  }
}

function markStopVisited(index) {
  if (index > maxReachedStopIndex) {
    maxReachedStopIndex = index;
    console.log('Progress Update: Stop', index, 'reached');
  }

  // Turn all stops up to the reached index green
  stopMarkers.forEach((marker, i) => {
    if (i <= maxReachedStopIndex && marker) {
      marker.setStyle({ fillColor: '#10B981', color: '#047857' });
    }
  });
}

let tripFullRouteLine = null;
let tripRemainingRouteLine = null;

/**
 * Draw/update saved road route geometry on Leaflet using normalized [[lat, lng], ...] pairs.
 * Keeps original full route separate (faint dashed guide) from the remaining active route.
 * Never mutates input arrays and never clears on temporary GPS/network errors.
 */
function updateTripRouteLine(remainingCoords, fullCoords) {
  if (!map || typeof L === 'undefined') return;
  if (Array.isArray(fullCoords) && fullCoords.length >= 2) {
    const safeFull = fullCoords.map((p) => [Number(p[0]), Number(p[1])]);
    if (tripFullRouteLine) {
      tripFullRouteLine.setLatLngs(safeFull);
    } else {
      tripFullRouteLine = L.polyline(safeFull, {
        color: '#94a3b8',
        weight: 4,
        opacity: 0.45,
        dashArray: '6, 8'
      }).addTo(map);
    }
  }
  if (Array.isArray(remainingCoords) && remainingCoords.length >= 2) {
    const safeRem = remainingCoords.map((p) => [Number(p[0]), Number(p[1])]);
    if (tripRemainingRouteLine) {
      tripRemainingRouteLine.setLatLngs(safeRem);
    } else {
      tripRemainingRouteLine = L.polyline(safeRem, {
        color: '#2563EB',
        weight: 5,
        opacity: 0.9
      }).addTo(map);
    }
    if (typeof tripRemainingRouteLine.bringToFront === 'function') {
      tripRemainingRouteLine.bringToFront();
    }
  }
}

function clearTripRouteLine() {
  if (map && tripRemainingRouteLine) {
    try { map.removeLayer(tripRemainingRouteLine); } catch (e) {}
  }
  if (map && tripFullRouteLine) {
    try { map.removeLayer(tripFullRouteLine); } catch (e) {}
  }
  tripRemainingRouteLine = null;
  tripFullRouteLine = null;
}

function removeBusMarker() {
  if (activeMarkerAnimFrame !== null) {
    cancelAnimationFrame(activeMarkerAnimFrame);
    activeMarkerAnimFrame = null;
  }
  if (map && busMarker) {
    try { map.removeLayer(busMarker); } catch (e) {}
  }
  busMarker = null;
  window.busMarker = null;
  currentBusMarkerLabel = null;
  lastRenderedBusLat = null;
  lastRenderedBusLon = null;
  lastMarkerUpdateTime = 0;
}

window.initMap = initMap;
window.updateBusMarker = updateBusMarker;
window.removeBusMarker = removeBusMarker;
window.recenterOnBus = recenterOnBus;
window.updateTripRouteLine = updateTripRouteLine;
window.clearTripRouteLine = clearTripRouteLine;
window.markStopVisited = markStopVisited;
window.setMaxReachedStopIndex = setMaxReachedStopIndex;
window.cacheCurrentLocation = cacheCurrentLocation;
window.showCachedLocationIfAvailable = showCachedLocationIfAvailable;
