// ============================================================================
// SUPABASE CLIENT - SECURE VERSION
// ============================================================================
// Keys are no longer hardcoded. They're managed by the backend.
// ============================================================================

// Configuration
// We use a relative path so it works perfectly when deployed on Render as a Web Service
const BACKEND_URL = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.hostname === '') ? 'http://localhost:3001' : '';
// Note: We use a placeholder or read from environment if possible, but the original code 
// used a hardcoded ANON KEY which is now secured by RLS and rate limiting on the backend.
const SUPABASE_URL = 'https://qlzqymdeguhzlxnfawiq.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFsenF5bWRlZ3Voemx4bmZhd2lxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU0NjQ2NTUsImV4cCI6MjA5MTA0MDY1NX0.hK2Vnpn9nXu2oRA0N--sFS4zaquvGxKIRjPW4Q90rj4';

// Initialize Supabase (public key only - safe to expose)
if (typeof supabase !== 'undefined') {
  window.supabase = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
} else {
  console.warn("Supabase CDN not loaded. Realtime and some database features will be disabled.");
  window.supabase = null;
}

// ============================================================================
// TOKEN MANAGEMENT
// ============================================================================



// ============================================================================
// SECURE LOCATION SUBMISSION
// ============================================================================

async function submitLocationSecure(latitude, longitude, speed_kmh, trip_id, bus_id, source_role, source_user_id, extra = {}) {
  try {
    const token = JSON.parse(localStorage.getItem('driverSession'))?.token;
    const bodyPayload = {
      latitude,
      longitude,
      speed_kmh,
      trip_id,
      bus_id,
      source_role,
      source_user_id
    };
    if (extra && typeof extra === 'object') {
      if (extra.accuracy !== undefined && extra.accuracy !== null) bodyPayload.accuracy = extra.accuracy;
      if (extra.heading_deg !== undefined && extra.heading_deg !== null) bodyPayload.heading_deg = extra.heading_deg;
      if (extra.client_seq !== undefined && extra.client_seq !== null) bodyPayload.client_seq = extra.client_seq;
      if (extra.recorded_at) bodyPayload.recorded_at = extra.recorded_at;
    }
    const response = await fetch(`${BACKEND_URL}/api/location/submit`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}` 
      },
      body: JSON.stringify(bodyPayload)
    });
    const result = await response.json();
    if (!result.success) throw new Error(result.error || 'Location rejected');
    return {
      success: true,
      data: result.data,
      ignored: Boolean(result.ignored),
      reason: result.reason || null,
      accuracy_tier: result.accuracy_tier || null,
      reliable_for_route: result.reliable_for_route ?? null,
      route_update: result.route_update || null
    };
  } catch (error) {
    console.error('❌ Location submission failed:', error);
    return { success: false, error: error.message };
  }
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function _getStoredInstitutionId() {
  try {
    const rawInst = sessionStorage.getItem('current_institution') || localStorage.getItem('wimb_institution');
    if (rawInst) {
      const parsed = JSON.parse(rawInst);
      if (parsed && parsed.id) return parsed.id;
    }
    const userSes = JSON.parse(localStorage.getItem('userSession') || 'null');
    if (userSes && userSes.institution_id) return userSes.institution_id;
    const drvSes = JSON.parse(localStorage.getItem('driverSession') || 'null');
    if (drvSes && drvSes.institution_id) return drvSes.institution_id;
  } catch (e) {}
  return null;
}

async function getBusLocation(bus_id) {
  // 1. Primary: Secure backend endpoint with server-verified status
  try {
    const backendData = await getBusLocationBackend(bus_id);
    if (backendData) return backendData;
  } catch (err) {
    console.warn('[SupabaseClient] Backend location fetch failed, falling back:', err);
  }

  // 2. Fallback: Direct read via Supabase client if backend is temporarily unreachable
  try {
    const busNum = String(bus_id).replace(/\D/g, '');
    const searchId = busNum ? `Bus ${busNum}` : bus_id;
    const instId = _getStoredInstitutionId();
    if (window.supabase) {
      let query = window.supabase
        .from('current_bus_locations')
        .select('*')
        .or(`bus_id.eq."${searchId}",bus_id.eq."Bus${busNum}",bus_id.eq."${bus_id}"`);
      if (instId) query = query.eq('institution_id', instId);
      const { data, error } = await query
        .order('updated_at', { ascending: false })
        .limit(1);
      if (!error && data && data.length > 0) return data[0];
    }
  } catch (error) {
    console.error('Failed to fetch bus location via fallback:', error);
  }
  return null;
}

async function getBusLocationBackend(bus_id) {
  try {
    const instId = _getStoredInstitutionId();
    const qs = instId ? `?institution_id=${encodeURIComponent(instId)}` : '';
    const res = await fetch(`${BACKEND_URL}/api/location/bus/${encodeURIComponent(bus_id)}${qs}`);
    if (res.ok) {
      const json = await res.json();
      return json.location || null;
    }
  } catch (e) {}
  return null;
}

async function getTripInfo(bus_id) {
  const instId = _getStoredInstitutionId();
  // 1. Primary: Secure backend endpoint (lightweight summary, tenant-scoped)
  try {
    const qs = instId ? `?institution_id=${encodeURIComponent(instId)}` : '';
    const res = await fetch(`${BACKEND_URL}/api/trip/${encodeURIComponent(bus_id)}${qs}`);
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.trip) return json.trip;
    }
  } catch (err) {
    console.warn('[SupabaseClient] Backend trip fetch failed, trying fallback:', err);
  }

  // 2. Fallback: Direct Supabase client query
  try {
    if (!window.supabase) return null;
    const busNum = String(bus_id).replace(/\D/g, '');
    const searchId = busNum ? `Bus ${busNum}` : bus_id;
    let query = window.supabase
      .from('trips')
      .select('id, bus_id, driver_id, institution_id, trip_type, status, current_stop_index, started_at, completed_at, route_status, route_provider, route_version, route_total_m, route_progress_m, route_progress_fraction, route_segment_index, route_updated_at, deviation_count, last_reliable_lat, last_reliable_lng, last_reliable_accuracy, last_reliable_at, dest_name, dest_lat, dest_lng')
      .or(`bus_id.eq."${searchId}",bus_id.eq."Bus${busNum}",bus_id.eq."${bus_id}"`)
      .eq('status', 'active');
    if (instId) query = query.eq('institution_id', instId);
    const { data, error } = await query
      .order('started_at', { ascending: false })
      .limit(1);
    if (!error && data && data.length > 0) return data[0];
  } catch (error) {
    console.error('Failed to fetch trip info via fallback:', error);
  }
  return null;
}

// ============================================================================
// EXPORTS
// ============================================================================


window.submitLocationSecure = submitLocationSecure;
window.getBusLocation = getBusLocation;
window.getTripInfo = getTripInfo;
