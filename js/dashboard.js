// js/dashboard.js

let busesData = [];
let driverSessions = [];

let activeTripsData = [];
let busLocationsData = [];
let serverClockOffsetMs = 0;

// Normalize bus_id to strip the "Bus " prefix for comparison,
// so both "1" and "Bus 1" are treated as the same bus.
function normalizeBusId(id) {
  if (!id) return '';
  return String(id).replace(/^Bus\s*/i, '').trim();
}

async function loadStudentDashboard() {
  const container = document.getElementById('bus-grid');
  if (!container) return;

  try {
    let institutionId = null;
    try {
      const stored = sessionStorage.getItem('current_institution') || localStorage.getItem('wimb_institution');
      if (stored) {
        if (!sessionStorage.getItem('current_institution')) {
          sessionStorage.setItem('current_institution', stored);
        }
        const inst = JSON.parse(stored);
        if (inst && inst.id) institutionId = inst.id;
      }
      if (!institutionId) {
        const userSes = JSON.parse(localStorage.getItem('userSession') || 'null');
        if (userSes && userSes.institution_id) institutionId = userSes.institution_id;
      }
    } catch (e) { }

    const queryUrl = institutionId
      ? `${BACKEND_URL}/api/public/buses?institution_id=${encodeURIComponent(institutionId)}`
      : `${BACKEND_URL}/api/public/buses`;

    const res = await fetch(queryUrl);
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        if (data.serverTime) {
          serverClockOffsetMs = Date.now() - new Date(data.serverTime).getTime();
        }
        busesData = data.buses || [];
        driverSessions = data.sessions || [];
        activeTripsData = data.activeTrips || [];
        busLocationsData = data.locations || [];
      }
    } else if (res.status === 400 && !institutionId) {
      window.location.replace('index.html');
      return;
    }
  } catch (err) {
    console.error("Failed to load dashboard from backend", err);
  }

  renderBusCards();
}

function renderBusCards() {
  const container = document.getElementById('bus-grid');
  if (!container) return;
  container.innerHTML = '';

  if (busesData.length === 0) {
    container.innerHTML = '<div style="text-align:center; padding: 40px; color:#888;">No buses currently available.</div>';
    return;
  }

  busesData.forEach(bus => {
    const busNorm = normalizeBusId(bus.id);

    // Sort sessions by last_seen to get the most recent one
    const sessionsForBus = driverSessions
      .filter(s => normalizeBusId(s.bus_id) === busNorm)
      .sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen));
    const session = sessionsForBus.length > 0 ? sessionsForBus[0] : null;

    const activeTrip = activeTripsData.find(t => normalizeBusId(t.bus_id) === busNorm) || null;
    const hasActiveTrip = Boolean(activeTrip);
    const serverNowMs = Date.now() - serverClockOffsetMs;
    const lastSeenMs = session && session.last_seen ? new Date(session.last_seen).getTime() : 0;
    const ageMs = lastSeenMs ? Math.max(0, serverNowMs - lastSeenMs) : Infinity;
    const isSessionFresh = Boolean(session && session.is_online && lastSeenMs && ageMs <= 150000);

    const loc = busLocationsData.find(l => normalizeBusId(l.bus_id) === busNorm) || null;
    const locMs = loc && loc.updated_at ? new Date(loc.updated_at).getTime() : 0;
    const hasFreshLocation = Boolean(locMs && Math.max(0, serverNowMs - locMs) <= 150000);
    const tripStartedMs = activeTrip && activeTrip.started_at ? new Date(activeTrip.started_at).getTime() : 0;
    const tripStartedFresh = Boolean(tripStartedMs && Math.max(0, serverNowMs - tripStartedMs) <= 150000);

    // An active trip stays ONLINE until the driver explicitly ends it, logs out, or the server closes abandoned trips
    let isOnline = Boolean(hasActiveTrip);
    let lastSeenStr = isOnline ? (isSessionFresh || hasFreshLocation || tripStartedFresh ? 'Active Now' : 'Active Trip') : 'Never active';

    if (!isOnline && session && session.last_seen) {
      const mins = Math.round(ageMs / 60000);

      // If they are connected but just don't have an active trip, show standby state
      if (isSessionFresh) {
        lastSeenStr = 'Connected - Idle (No active trip)';
      } else {
        let formattedTime = '';
        const hours = Math.floor(mins / 60);
        const days = Math.floor(hours / 24);
        const months = Math.floor(days / 30);
        const years = Math.floor(days / 365);

        if (years > 0) formattedTime = `${years} year${years > 1 ? 's' : ''} ago`;
        else if (months > 0) formattedTime = `${months} month${months > 1 ? 's' : ''} ago`;
        else if (days > 0) formattedTime = `${days} day${days > 1 ? 's' : ''} ago`;
        else if (hours > 0) formattedTime = `${hours} hour${hours > 1 ? 's' : ''} ago`;
        else formattedTime = `${mins} min${mins !== 1 ? 's' : ''} ago`;

        lastSeenStr = `Last active: ${formattedTime}`;
      }
    }

    const card = document.createElement('div');
    card.className = `bus-card ${isOnline ? 'online' : 'offline'}`;
    // Using inline styles to override legacy card styles rapidly to match V3 requested premium UI without needing huge CSS edits
    card.style.padding = '0';
    card.style.overflow = 'hidden';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.textAlign = 'left';
    card.style.background = '#1a1a1a';
    card.style.color = '#ffffff';
    card.style.border = isOnline ? '1px solid rgba(16, 185, 129, 0.4)' : '1px solid #333333';
    if (isOnline) {
      card.style.boxShadow = '0 8px 32px rgba(16, 185, 129, 0.1)';
    }

    card.innerHTML = `
      <div class="bus-photo-container" style="height: 140px; position: relative; background: #2a2a2a; display:flex; align-items:center; justify-content:center; font-size:32px; color:#555;">
        <i class="fas fa-bus bus-icon"></i>
      </div>
      <div style="position: absolute; top: 10px; right: 10px; color: white; padding: 4px 10px; border-radius: 12px; font-size: 11px; font-weight:bold; box-shadow: 0 2px 10px rgba(0,0,0,0.5);" class="status-badge">
      </div>
      
      <div style="padding: 20px; flex-grow: 1; display:flex; flex-direction:column;">
        <h2 style="margin: 0; font-size: 20px; font-weight: 700;" class="bus-id-val"></h2>
        <p style="color: #aaa; font-size: 13px; font-weight: 500; margin: 4px 0 10px;"><i class="fas fa-route"></i> <span class="route-name-val"></span></p>
        
        <div style="display:flex; align-items:center; gap: 12px; margin-top: auto; padding-top: 15px; border-top: 1px solid rgba(255,255,255,0.1);">
          <div class="driver-photo-container" style="width: 40px; height: 40px; border-radius: 50%; background: #333; display:flex; align-items:center; justify-content:center; color:#888; flex-shrink: 0;">
            <i class="fas fa-user driver-icon"></i>
          </div>
          <div style="flex-grow: 1;">
            <p style="margin: 0; font-weight: 600; font-size: 14px;" class="driver-name-val"></p>
            <p style="margin: 0; font-size: 11px; color: #888;" class="last-seen-val"></p>
          </div>
          <div class="call-btn-container"></div>
        </div>
      </div>
      
      <button style="border-radius: 0; padding: 15px; font-size: 14px; display:flex; justify-content:center; align-items:center; gap: 8px; border:none; border-top: 1px solid rgba(255,255,255,0.05); transition: background 0.2s;" class="track-btn">
      </button>
    `;

    if (bus.bus_photo_url) {
      // Strip out single quotes or double quotes to prevent CSS injection via url()
      const safeUrl = bus.bus_photo_url.replace(/['"]/g, '');
      card.querySelector('.bus-photo-container').style.backgroundImage = `url('${encodeURI(safeUrl)}')`;
      card.querySelector('.bus-photo-container').style.backgroundPosition = 'center';
      card.querySelector('.bus-photo-container').style.backgroundSize = 'cover';
      card.querySelector('.bus-icon').style.display = 'none';
    }

    const badge = card.querySelector('.status-badge');
    badge.style.background = isOnline ? 'rgba(16,185,129,0.9)' : 'rgba(239,68,68,0.9)';
    badge.textContent = isOnline ? 'ONLINE' : 'OFFLINE';

    card.querySelector('.bus-id-val').textContent = bus.id;
    card.querySelector('.route-name-val').textContent = bus.route_name || 'No route assigned';

    if (bus.driver_photo_url) {
      const safeDriverUrl = bus.driver_photo_url.replace(/['"]/g, '');
      card.querySelector('.driver-photo-container').style.backgroundImage = `url('${encodeURI(safeDriverUrl)}')`;
      card.querySelector('.driver-photo-container').style.backgroundPosition = 'center';
      card.querySelector('.driver-photo-container').style.backgroundSize = 'cover';
      card.querySelector('.driver-icon').style.display = 'none';
    }

    card.querySelector('.driver-name-val').textContent = bus.driver_name || (session && session.driver_name) || 'No Driver';
    card.querySelector('.last-seen-val').textContent = lastSeenStr;

    if (bus.driver_phone) {
      const callBtn = document.createElement('a');
      callBtn.href = `tel:${bus.driver_phone.replace(/\s+/g, '')}`;
      callBtn.style.background = '#10b981';
      callBtn.style.color = 'white';
      callBtn.style.padding = '6px 12px';
      callBtn.style.borderRadius = '8px';
      callBtn.style.textDecoration = 'none';
      callBtn.style.fontSize = '12px';
      callBtn.style.fontWeight = '600';
      callBtn.style.display = 'flex';
      callBtn.style.alignItems = 'center';
      callBtn.style.gap = '6px';
      callBtn.innerHTML = '<i class="fas fa-phone"></i> Call Driver';
      card.querySelector('.call-btn-container').appendChild(callBtn);
    }

    const trackBtn = card.querySelector('.track-btn');
    trackBtn.style.background = isOnline ? '#10b981' : '#2a2a2a';
    trackBtn.style.color = isOnline ? '#ffffff' : '#888888';
    trackBtn.style.cursor = isOnline ? 'pointer' : 'default';
    if (!isOnline) trackBtn.classList.add('disabled');
    trackBtn.innerHTML = isOnline ? '<i class="fas fa-map-marker-alt"></i> Track Live Location' : '<i class="fas fa-bed"></i> Currently Offline';

    if (isOnline) {
      trackBtn.addEventListener('click', () => handleTrackClick(bus.id, isOnline));
      trackBtn.addEventListener('mouseover', () => trackBtn.style.background = '#059669');
      trackBtn.addEventListener('mouseout', () => trackBtn.style.background = '#10b981');
    }
    container.appendChild(card);
  });
}

function handleTrackClick(busId, isOnline) {
  if (!isOnline) return;
  const busParam = busId.replace(/\s+/g, ''); // 'Bus 4' -> 'Bus4'
  window.location.href = `student-console.html?bus=${busParam}`;
}

// Setup Realtime 
function subscribeToStudentSync() {
  if (!window.supabase) return;
  supabase.channel('student-dashboard-sync')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'buses' }, () => loadStudentDashboard())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_sessions' }, () => loadStudentDashboard())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'trips' }, () => loadStudentDashboard())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'current_bus_locations' }, () => loadStudentDashboard())
    .subscribe();
}

// Initial Call
document.addEventListener('DOMContentLoaded', () => {
  loadStudentDashboard();
  subscribeToStudentSync();

  // Smoothly refresh live online status every 15 seconds without jarring full-page reload
  setInterval(() => {
    if (document.visibilityState === 'visible') {
      loadStudentDashboard();
    }
  }, 15000);
});
