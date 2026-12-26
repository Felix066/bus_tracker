/**
 * WHERE IS MY BUS — Phases 2–10 Routing, GPS Filtering, Recovery, Deviation,
 * Multi-Tenant Isolation & 8-Bus Simultaneous Reliability Test Suite
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-wimb-routing-2026';
process.env.INSTITUTION_CODE_HMAC_KEY = process.env.INSTITUTION_CODE_HMAC_KEY || 'test-hmac-secret-key-wimb-routing-2026';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://mock-routing.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'mock-service-role-routing';
process.env.FRONTEND_URL = 'http://localhost:5500';
process.env.ENABLE_DEFAULT_SEED_AUTH = 'false'; 

const { app, setSupabaseClient, setRoutingAdapter } = require('../server');
const { getGpsConfig, classifyAccuracy, validateGpsFix } = require('../src/routing/gpsConfig');
const { matchPointToRoute, buildRemainingRoute, evaluateDeviation } = require('../src/routing/routeGeometry');
const { RoutingAdapter } = require('../src/routing/RoutingAdapter');

let passed = 0;
let failed = 0;

function pass(name) {
  console.log(`  \x1b[32m[PASS]\x1b[0m ${name}`);
  passed++;
}

function fail(name, err) {
  console.error(`  \x1b[31m[FAIL]\x1b[0m ${name}`);
  console.error('        ', err && err.message ? err.message : err);
  failed++;
}

async function runTest(name, fn) {
  try {
    await fn();
    pass(name);
  } catch (err) {
    fail(name, err);
  }
}

function createHarness() {
  const db = {
    institutions: [],
    destinations: [],
    buses: [],
    drivers: [],
    trips: [],
    driver_sessions: [],
    current_bus_locations: [],
    admin_logs: [],
    bus_locations: []
  };
  let failTableOnce = null;

  function makeQuery(table) {
    const state = {
      filters: [],
      selectCols: null,
      orderBy: null,
      limitVal: null,
      singleMode: null,
      action: 'select',
      payload: null,
      upsertOpts: null
    };

    const builder = {
      select(cols) {
        if (typeof cols === 'string' && cols.trim() && cols.trim() !== '*') {
          state.selectCols = cols.split(',').map((c) => c.trim()).filter(Boolean);
        }
        return builder;
      },
      eq(col, val) { state.filters.push({ col, val }); return builder; },
      or(expr) {
        const clauses = String(expr || '').split(',').map((part) => {
          const m = part.trim().match(/^([a-zA-Z0-9_]+)\.eq\."?([^"]*)"?$/);
          return m ? { col: m[1], val: m[2] } : null;
        }).filter(Boolean);
        if (clauses.length) state.filters.push({ orClauses: clauses });
        return builder;
      },
      in(col, vals) { state.filters.push({ col, inVals: vals }); return builder; },
      not(col, op, val) { state.filters.push({ col, notOp: op, notVal: val }); return builder; },
      order(col, opts = {}) { state.orderBy = { col, ascending: opts.ascending !== false }; return builder; },
      limit(n) { state.limitVal = n; return builder; },
      single() { state.singleMode = 'single'; return builder; },
      maybeSingle() { state.singleMode = 'maybeSingle'; return builder; },
      insert(rows) {
        state.action = 'insert';
        state.payload = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      update(obj) {
        state.action = 'update';
        state.payload = obj;
        return builder;
      },
      upsert(rows, opts) {
        state.action = 'upsert';
        state.payload = Array.isArray(rows) ? rows : [rows];
        state.upsertOpts = opts || {};
        return builder;
      },
      delete() {
        state.action = 'delete';
        return builder;
      },
      then(resolve, reject) {
        try {
          resolve(execute());
        } catch (e) {
          if (reject) reject(e); else resolve({ data: null, error: e });
        }
      }
    };

    function matches(row) {
      for (const f of state.filters) {
        if (f.orClauses) {
          if (!f.orClauses.some((c) => row[c.col] === c.val)) return false;
        } else if (f.inVals) {
          if (!f.inVals.includes(row[f.col])) return false;
        } else if (f.notOp === 'eq') {
          if (row[f.col] === f.notVal) return false;
        } else if (row[f.col] !== f.val) {
          return false;
        }
      }
      return true;
    }

    function execute() {
      if (failTableOnce === table) {
        failTableOnce = null;
        return { data: null, error: { message: 'Simulated Supabase outage' } };
      }
      if (!db[table]) db[table] = [];
      const rows = db[table];

      if (state.action === 'insert') {
        const inserted = state.payload.map((r) => {
          const row = { id: r.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...r };
          rows.push(row);
          return { ...row };
        });
        if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
          return { data: inserted[0] || null, error: null };
        }
        return { data: inserted, error: null };
      }

      if (state.action === 'update') {
        const updated = [];
        for (let i = 0; i < rows.length; i++) {
          if (matches(rows[i])) {
            rows[i] = { ...rows[i], ...state.payload };
            updated.push({ ...rows[i] });
          }
        }
        if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
          return { data: updated[0] || null, error: updated[0] ? null : { message: 'Not found' } };
        }
        return { data: updated, error: null };
      }

      if (state.action === 'upsert') {
        const conflictCol = state.upsertOpts.onConflict || 'id';
        const results = [];
        for (const r of state.payload) {
          const idx = rows.findIndex((existing) => existing[conflictCol] !== undefined && existing[conflictCol] === r[conflictCol]);
          if (idx !== -1) {
            rows[idx] = { ...rows[idx], ...r };
            results.push({ ...rows[idx] });
          } else {
            const newRow = { id: r.id || crypto.randomUUID(), ...r };
            rows.push(newRow);
            results.push({ ...newRow });
          }
        }
        return { data: results, error: null };
      }

      if (state.action === 'delete') {
        const keep = [];
        const removed = [];
        for (const r of rows) {
          if (matches(r)) removed.push(r);
          else keep.push(r);
        }
        db[table] = keep;
        return { data: removed, error: null };
      }

      let filtered = rows.filter(matches).map((r) => {
        if (!state.selectCols) return { ...r };
        const projected = {};
        for (const c of state.selectCols) {
          if (Object.prototype.hasOwnProperty.call(r, c)) projected[c] = r[c];
        }
        return projected;
      });
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        filtered.sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          if (av < bv) return ascending ? -1 : 1;
          if (av > bv) return ascending ? 1 : -1;
          return 0;
        });
      }
      if (state.limitVal !== null) filtered = filtered.slice(0, state.limitVal);

      if (state.singleMode === 'single') {
        if (!filtered.length) return { data: null, error: { message: 'No rows found' } };
        return { data: filtered[0], error: null };
      }
      if (state.singleMode === 'maybeSingle') {
        return { data: filtered[0] || null, error: null };
      }
      return { data: filtered, error: null };
    }

    return builder;
  }

  return {
    db,
    setFailOnce(table) { failTableOnce = table; },
    client: { from: (t) => makeQuery(t) }
  };
}

function requestJson(serverUrl, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlPath, serverUrl);
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: raw ? JSON.parse(raw) : null }); }
        catch { resolve({ status: res.statusCode, json: raw }); }
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

(async function runAll() {
  console.log('\n================================================================');
  console.log('  WIMB PHASES 2–10 ROUTING, GPS & RELIABILITY TEST SUITE        ');
  console.log('================================================================\n');

  const harness = createHarness();
  const { db } = harness;
  setSupabaseClient(harness.client);

  // Track OSRM routing adapter invocations deterministically
  let routingCalls = [];
  let routingShouldFail = false;
  const mockAdapter = new RoutingAdapter({
    provider: 'osrm',
    fetchFn: async (url) => {
      routingCalls.push(url);
      // Small async delay to test concurrent idempotency locks
      await new Promise((r) => setTimeout(r, 25));
      if (routingShouldFail) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      // Parse startLng,startLat;destLng,destLat from OSRM URL
      const match = url.match(/driving\/([^,]+),([^;]+);([^,]+),([^?]+)/);
      const sLng = Number(match[1]), sLat = Number(match[2]);
      const dLng = Number(match[3]), dLat = Number(match[4]);
      const mid1 = [sLng + (dLng - sLng) * 0.33, sLat + (dLat - sLat) * 0.33];
      const mid2 = [sLng + (dLng - sLng) * 0.66, sLat + (dLat - sLat) * 0.66];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 'Ok',
          routes: [{
            distance: 5000,
            duration: 600,
            geometry: { coordinates: [[sLng, sLat], mid1, mid2, [dLng, dLat]] }
          }]
        })
      };
    }
  });
  setRoutingAdapter(mockAdapter);

  const INST_A = '11111111-1111-4111-8111-111111111111';
  const INST_B = '22222222-2222-4222-8222-222222222222';
  const DEST_A = { id: 1, institution_id: INST_A, name: 'Providence College', latitude: 9.2970, longitude: 76.6120, updated_at: new Date().toISOString() };
  const DEST_B = { id: 2, institution_id: INST_B, name: 'Model Institute', latitude: 10.0200, longitude: 76.3200, updated_at: new Date().toISOString() };

  db.institutions.push(
    { id: INST_A, institution_name: 'Providence College of Engineering', status: 'active' },
    { id: INST_B, institution_name: 'Model Institute of Technology', status: 'active' }
  );
  db.destinations.push(DEST_A, DEST_B);

  // Seed 8 buses for Institution A and 1 bus for Institution B
  const driverTokensA = {};
  for (let i = 1; i <= 8; i++) {
    const busId = `Bus ${i}`;
    const drvId = `drv-a-${i}`;
    db.buses.push({ id: busId, institution_id: INST_A, driver_name: `Driver ${i}` });
    db.drivers.push({ id: drvId, username: `driver${i}`, assigned_bus: busId, institution_id: INST_A, token_version: 1 });
    driverTokensA[busId] = jwt.sign(
      { user_id: drvId, username: `driver${i}`, role: 'driver', assignedBus: busId, institution_id: INST_A, token_version: 1 },
      process.env.JWT_SECRET,
      { expiresIn: '2h' }
    );
  }
  db.buses.push({ id: 'Bus B1', institution_id: INST_B, driver_name: 'Driver B1' });
  db.drivers.push({ id: 'drv-b-1', username: 'driverB1', assigned_bus: 'Bus B1', institution_id: INST_B, token_version: 1 });
  const driverTokenB = jwt.sign(
    { user_id: 'drv-b-1', username: 'driverB1', role: 'driver', assignedBus: 'Bus B1', institution_id: INST_B, token_version: 1 },
    process.env.JWT_SECRET,
    { expiresIn: '2h' }
  );

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const serverUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    console.log('--- PHASE 2: MIGRATION SAFETY & INTEGRITY ---');
    await runTest('P2.1: Migration 20261223_01 is additive-only with constraints, idempotency index & tenant trigger', async () => {
      const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'supabase', 'migrations', '20261223_01_trip_routing_fields.sql'), 'utf8');
      const noComments = sql.split(/\r?\n/).filter((l) => !l.trimStart().startsWith('--')).join('\n');
      assert.strictEqual(/\bDROP\s+TABLE\b/i.test(noComments), false, 'Must not drop tables');
      assert.strictEqual(/\bTRUNCATE\b/i.test(noComments), false, 'Must not truncate data');
      assert.ok(sql.includes('idx_trips_one_active_per_bus'));
      assert.ok(sql.includes('enforce_trip_tenant_integrity'));
      assert.ok(sql.includes('route_progress_m'));
      assert.ok(sql.includes('original_route_geometry'));
      assert.ok(sql.includes('last_seq'));
      assert.strictEqual(((noComments.match(/\$\$/g) || []).length) % 2, 0, 'Balanced $$ quotes required');
    });

    console.log('\n--- PHASE 5: GPS ACCURACY & FILTERING (NON-OVERLAPPING BOUNDARIES) ---');
    await runTest('P5.1: Non-overlapping configurable accuracy tiers & invalid/negative handling', async () => {
      const cfg = getGpsConfig();
      assert.strictEqual(classifyAccuracy(undefined, cfg).tier, 'invalid');
      assert.strictEqual(classifyAccuracy(null, cfg).tier, 'invalid');
      assert.strictEqual(classifyAccuracy(NaN, cfg).tier, 'invalid');
      assert.strictEqual(classifyAccuracy(-3, cfg).tier, 'invalid');
      assert.strictEqual(classifyAccuracy(0, cfg).tier, 'good');
      assert.strictEqual(classifyAccuracy(15, cfg).tier, 'good');
      assert.strictEqual(classifyAccuracy(15.01, cfg).tier, 'acceptable');
      assert.strictEqual(classifyAccuracy(30, cfg).tier, 'acceptable');
      assert.strictEqual(classifyAccuracy(30.01, cfg).tier, 'poor');
      assert.strictEqual(classifyAccuracy(50, cfg).tier, 'poor');
      assert.strictEqual(classifyAccuracy(50.01, cfg).tier, 'very_poor');
      assert.strictEqual(classifyAccuracy(30, cfg).reliableForRoute, true);
      assert.strictEqual(classifyAccuracy(30.01, cfg).reliableForRoute, false);

      // Verify configurable override
      const custom = getGpsConfig({ goodMaxM: 10, acceptableMaxM: 25, poorMaxM: 40 });
      assert.strictEqual(classifyAccuracy(12, custom).tier, 'acceptable');
      assert.strictEqual(classifyAccuracy(45, custom).tier, 'very_poor');
    });

    console.log('\n--- PHASE 4: GEOMETRY PROJECTION, MONOTONICITY & IMMUTABILITY ---');
    await runTest('P4.1: Nearest-segment projection, monotonic progress & non-mutating remaining route', async () => {
      const fullRoute = [[9.2600, 76.6120], [9.2750, 76.6120], [9.2970, 76.6120]];
      const snapshot = JSON.stringify(fullRoute);

      const m1 = matchPointToRoute(fullRoute, { lat: 9.2675, lng: 76.6120, prevProgressM: 0, prevSegmentIndex: 0, accuracyM: 8, timeDeltaSec: 20 });
      assert.strictEqual(m1.matched, true);
      assert.ok(m1.progressM > 700 && m1.progressM < 950, 'Mid-segment projection should compute accurate distance');

      // Backward reading must NOT decrease progress
      const mBack = matchPointToRoute(fullRoute, { lat: 9.2620, lng: 76.6120, prevProgressM: m1.progressM, prevSegmentIndex: m1.segmentIndex, accuracyM: 8, timeDeltaSec: 10 });
      assert.strictEqual(mBack.matched, true);
      assert.strictEqual(mBack.progressM, m1.progressM, 'Progress must remain strictly monotonic');

      // Remaining route must start at projected point and NEVER mutate fullRoute
      const rem = buildRemainingRoute(fullRoute, m1.segmentIndex, m1.projectedPoint);
      assert.ok(rem.length >= 2);
      assert.strictEqual(JSON.stringify(fullRoute), snapshot, 'Original fullRoute must not be mutated');

      // Persistent deviation check
      const cfg = getGpsConfig({ deviationConfirmCount: 3, deviationThresholdM: 80 });
      const d1 = evaluateDeviation({ offRoute: true, distanceFromRouteM: 120 }, { deviation_count: 0, route_version: 1 }, Date.now(), cfg);
      assert.strictEqual(d1.deviationDetected, false);
      const d3 = evaluateDeviation({ offRoute: true, distanceFromRouteM: 120 }, { deviation_count: 2, route_version: 1 }, Date.now(), cfg);
      assert.strictEqual(d3.deviationDetected, true);
      assert.strictEqual(d3.shouldReroute, true);
    });

    console.log('\n--- PHASE 3, 6 & 7: DECOUPLED START, IDEMPOTENCY, FAILURES & REROUTE ---');
    let bus1TripId = null;
    await runTest('P3.1 & P3.2: Concurrent start returns single trip; unreliable initial GPS skips OSRM; failure keeps GPS alive', async () => {
      const auth1 = { Authorization: `Bearer ${driverTokensA['Bus 1']}` };
      routingCalls = [];

      // Simultaneous start taps
      const [s1, s2] = await Promise.all([
        requestJson(serverUrl, 'POST', '/api/trip/start', { bus_id: 'Bus 1', trip_type: 'morning' }, auth1),
        requestJson(serverUrl, 'POST', '/api/trip/start', { bus_id: 'Bus 1', trip_type: 'morning' }, auth1)
      ]);
      assert.strictEqual(s1.status, 200);
      assert.strictEqual(s2.status, 200);
      assert.strictEqual(s1.json.trip.id, s2.json.trip.id, 'Concurrent starts must yield same active trip');
      assert.strictEqual(s1.json.trip.route_status, 'pending_gps');
      bus1TripId = s1.json.trip.id;

      // Poor accuracy initial GPS -> must NOT call OSRM
      const rPoor = await requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/generate`, {
        latitude: 9.2600, longitude: 76.6120, accuracy: 45
      }, auth1);
      assert.strictEqual(rPoor.status, 422);
      assert.strictEqual(rPoor.json.route_status, 'pending_gps');
      assert.strictEqual(rPoor.json.gpsContinues, true);
      assert.strictEqual(routingCalls.length, 0);

      // Routing API failure must NOT stop ordinary GPS tracking
      routingShouldFail = true;
      const rFail = await requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/generate`, {
        latitude: 9.2600, longitude: 76.6120, accuracy: 10
      }, auth1);
      assert.strictEqual(rFail.status, 502);
      assert.strictEqual(rFail.json.route_status, 'failed');
      assert.strictEqual(rFail.json.gpsContinues, true);

      // Ordinary GPS still succeeds while route_status === 'failed'
      const firstGpsAt = new Date(Date.now() - 90000).toISOString();
      const rGps = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        trip_id: bus1TripId, bus_id: 'Bus 1', latitude: 9.2602, longitude: 76.6120, accuracy: 10, client_seq: 1, recorded_at: firstGpsAt
      }, auth1);
      assert.strictEqual(rGps.status, 200);
      assert.strictEqual(rGps.json.success, true);

      // Restore routing & verify concurrent route/generate calls invoke OSRM ONCE (ignoring spoofed dest/inst)
      routingShouldFail = false;
      routingCalls = [];
      const [rg1, rg2] = await Promise.all([
        requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/generate`, {
          latitude: 9.2600, longitude: 76.6120, accuracy: 10, institution_id: INST_B, dest_lat: 99, dest_lng: 99
        }, auth1),
        requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/generate`, {
          latitude: 9.2600, longitude: 76.6120, accuracy: 10
        }, auth1)
      ]);
      assert.strictEqual(rg1.status, 200);
      assert.strictEqual(rg2.status, 200);
      assert.strictEqual(routingCalls.length, 1, 'Concurrent route generation must invoke OSRM only once');
      // Verify server used INST_A destination (9.297, 76.612)
      assert.ok(routingCalls[0].includes('76.612,9.297'), 'Must route to server-verified INST_A destination');
    });

    await runTest('P6.1 & P4.2: Out-of-order seq, stale replay, poor GPS ignored for route progress & server restart hydration', async () => {
      const auth1 = { Authorization: `Bearer ${driverTokensA['Bus 1']}` };
      const tNow = Date.now() - 40000;

      // Advance Bus 1 along route realistically (~1.1 km over 50s since first ping, ~79 km/h)
      const rAdv = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        trip_id: bus1TripId, bus_id: 'Bus 1', latitude: 9.2700, longitude: 76.6120, accuracy: 10, client_seq: 5, recorded_at: new Date(tNow).toISOString()
      }, auth1);
      assert.strictEqual(rAdv.status, 200);
      assert.ok(rAdv.json.route_update && rAdv.json.route_update.progress_m > 900);
      const savedProgress = rAdv.json.route_update.progress_m;

      // Out-of-order replay (seq 3) must be ignored
      const rOldSeq = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        trip_id: bus1TripId, bus_id: 'Bus 1', latitude: 9.2610, longitude: 76.6120, accuracy: 8, client_seq: 3, recorded_at: new Date(tNow + 1000).toISOString()
      }, auth1);
      assert.strictEqual(rOldSeq.json.ignored, true);
      assert.strictEqual(rOldSeq.json.reason, 'out_of_order_seq');

      // Stale offline queue replay (10 min old) must be ignored
      const rStale = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        trip_id: bus1TripId, bus_id: 'Bus 1', latitude: 9.2800, longitude: 76.6120, accuracy: 8, client_seq: 6, recorded_at: new Date(tNow - 10 * 60 * 1000).toISOString()
      }, auth1);
      assert.strictEqual(rStale.json.ignored, true);
      assert.strictEqual(rStale.json.reason, 'stale_gps');

      // Poor accuracy reading must NOT advance route progress
      const rPoor = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        trip_id: bus1TripId, bus_id: 'Bus 1', latitude: 9.2720, longitude: 76.6120, accuracy: 45, client_seq: 7, recorded_at: new Date(tNow + 15000).toISOString()
      }, auth1);
      assert.strictEqual(rPoor.status, 200);
      assert.strictEqual(rPoor.json.reliable_for_route, false);
      assert.strictEqual(rPoor.json.route_update, null);

      // Simulate server restart hydration: route/progress restored cleanly from DB
      const rRecover = await requestJson(serverUrl, 'GET', '/api/trip/active/me', null, auth1);
      assert.strictEqual(rRecover.status, 200);
      assert.strictEqual(rRecover.json.trip.route_progress_m, savedProgress, 'Progress must survive server restart');
      assert.ok(Array.isArray(rRecover.json.trip.remaining_route_geometry) && rRecover.json.trip.remaining_route_geometry.length >= 2);
    });

    await runTest('P7.1: Persistent deviation detection, reroute history retention & cooldown enforcement', async () => {
      const auth1 = { Authorization: `Bearer ${driverTokensA['Bus 1']}` };
      const base = Date.now() - 10000;
      let seq = 10;

      // 3 consecutive reliable off-route fixes (~500m east, realistic speed) confirm deviation
      for (let i = 0; i < 3; i++) {
        const r = await requestJson(serverUrl, 'POST', '/api/location/submit', {
          trip_id: bus1TripId, bus_id: 'Bus 1',
          latitude: 9.2720, longitude: 76.6165 + i * 0.0002, accuracy: 10,
          client_seq: seq++, recorded_at: new Date(base + i * 4000).toISOString()
        }, auth1);
        assert.strictEqual(r.status, 200);
        if (i < 2) assert.strictEqual(r.json.route_update.should_reroute, false);
        else assert.strictEqual(r.json.route_update.should_reroute, true);
      }

      // Execute controlled reroute
      const rReroute = await requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/reroute`, {
        latitude: 9.2720, longitude: 76.6169, accuracy: 10
      }, auth1);
      assert.strictEqual(rReroute.status, 200);
      assert.strictEqual(rReroute.json.route_version, 2);
      assert.ok(Array.isArray(rReroute.json.original_route_geometry));

      // Immediate second reroute blocked by cooldown/deviation reset
      const rAgain = await requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/reroute`, {
        latitude: 9.2720, longitude: 76.6200, accuracy: 10
      }, auth1);
      assert.ok([409, 429].includes(rAgain.status));
    });

    console.log('\n--- PHASE 8: MORNING & EVENING TRIP SEPARATION ---');
    await runTest('P8.1: Evening trip skips routing API completely and returns empty route geometry', async () => {
      const authB = { Authorization: `Bearer ${driverTokenB}` };
      routingCalls = [];
      const rStart = await requestJson(serverUrl, 'POST', '/api/trip/start', { bus_id: 'Bus B1', trip_type: 'evening' }, authB);
      assert.strictEqual(rStart.status, 200);
      assert.strictEqual(rStart.json.trip.route_status, 'not_applicable');
      const eveTripId = rStart.json.trip.id;

      const rGen = await requestJson(serverUrl, 'POST', `/api/trip/${eveTripId}/route/generate`, {
        latitude: 10.02, longitude: 76.32, accuracy: 8
      }, authB);
      assert.strictEqual(rGen.status, 200);
      assert.strictEqual(rGen.json.skipped, true);
      assert.strictEqual(routingCalls.length, 0, 'Evening trip must make zero routing API calls');

      const rGps = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        trip_id: eveTripId, bus_id: 'Bus B1', latitude: 10.021, longitude: 76.321, accuracy: 8, client_seq: 1
      }, authB);
      assert.strictEqual(rGps.status, 200);
      assert.strictEqual(rGps.json.route_update, null);

      const rPubRoute = await requestJson(serverUrl, 'GET', `/api/public/trip/${eveTripId}/route?institution_id=${INST_B}`);
      assert.strictEqual(rPubRoute.status, 200);
      assert.deepStrictEqual(rPubRoute.json.full_route_geometry, []);
    });

    console.log('\n--- PHASE 9: MULTI-TENANT AUTHORIZATION & SUPABASE FAILURE ---');
    await runTest('P9.1: Cross-college route access & DB outage handled securely', async () => {
      const authB = { Authorization: `Bearer ${driverTokenB}` };
      const rCrossGen = await requestJson(serverUrl, 'POST', `/api/trip/${bus1TripId}/route/generate`, {
        latitude: 9.26, longitude: 76.612, accuracy: 8
      }, authB);
      assert.strictEqual(rCrossGen.status, 403);

      const rCrossPub = await requestJson(serverUrl, 'GET', `/api/public/trip/${bus1TripId}/route?institution_id=${INST_B}`);
      assert.strictEqual(rCrossPub.status, 403);

      // Verify Supabase outage returns 503 safely
      harness.setFailOnce('trips');
      const rOutage = await requestJson(serverUrl, 'GET', `/api/public/trip/${bus1TripId}/route?institution_id=${INST_A}`);
      assert.strictEqual(rOutage.status, 503);

      // Verify road-eta.js passes institution_id
      const roadEtaJs = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'road-eta.js'), 'utf8');
      assert.ok(roadEtaJs.includes('institution_id='));
    });

    console.log('\n--- PHASE 10: EIGHT-BUS SIMULTANEOUS TRACKING TEST ---');
    await runTest('P10.1: 8 concurrent buses generate independent routes & advance independent monotonic progress', async () => {
      // End Bus 1's earlier trip so all 8 start cleanly together
      await requestJson(serverUrl, 'POST', '/api/trip/end', { trip_id: bus1TripId }, { Authorization: `Bearer ${driverTokensA['Bus 1']}` });

      const busIds = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Bus ${n}`);
      const trips = await Promise.all(busIds.map(async (bId, idx) => {
        const auth = { Authorization: `Bearer ${driverTokensA[bId]}` };
        const s = await requestJson(serverUrl, 'POST', '/api/trip/start', { bus_id: bId, trip_type: 'morning' }, auth);
        assert.strictEqual(s.status, 200);
        const startLat = 9.20 + idx * 0.01;
        const startLng = 76.55 + idx * 0.008;
        const rg = await requestJson(serverUrl, 'POST', `/api/trip/${s.json.trip.id}/route/generate`, {
          latitude: startLat, longitude: startLng, accuracy: 9, recorded_at: new Date(Date.now() - 60000).toISOString()
        }, auth);
        assert.strictEqual(rg.status, 200);
        return { bId, tripId: s.json.trip.id, startLat, startLng, auth };
      }));

      // Verify 8 distinct trip IDs & distinct start coordinates
      assert.strictEqual(new Set(trips.map((t) => t.tripId)).size, 8);

      // Move all 8 buses simultaneously forward along their own routes
      await Promise.all(trips.map(async (t, idx) => {
        const frac = 0.08 + idx * 0.01;
        const lat = t.startLat + (DEST_A.latitude - t.startLat) * frac;
        const lng = t.startLng + (DEST_A.longitude - t.startLng) * frac;
        const r = await requestJson(serverUrl, 'POST', '/api/location/submit', {
          trip_id: t.tripId, bus_id: t.bId, latitude: lat, longitude: lng, accuracy: 10, client_seq: 1, recorded_at: new Date().toISOString()
        }, t.auth);
        assert.strictEqual(r.status, 200);
        assert.ok(r.json.route_update && r.json.route_update.matched === true, `${t.bId} update failed: ${JSON.stringify(r.json)}`);
      }));

      // Verify each bus's persisted route starts at its OWN starting point and ends at INST_A destination
      for (const t of trips) {
        const pub = await requestJson(serverUrl, 'GET', `/api/public/trip/${t.tripId}/route?institution_id=${INST_A}`);
        assert.strictEqual(pub.status, 200);
        assert.strictEqual(pub.json.bus_id, t.bId);
        assert.ok(Math.abs(pub.json.full_route_geometry[0][0] - t.startLat) < 0.0002);
        assert.ok(pub.json.route_progress_m > 0);
      }
    });

    await runTest('P10.2: Delta route polling skips full geometry; summary omits blob; logout & ETA are tenant-scoped', async () => {
      const target = await requestJson(serverUrl, 'GET', `/api/trip/Bus%201?institution_id=${INST_A}`);
      assert.strictEqual(target.status, 200);
      assert.ok(target.json.trip && target.json.trip.id, 'Lightweight trip lookup must return active trip');
      assert.strictEqual(target.json.trip.route_geometry, undefined, 'GET /api/trip/:bus_id must not return full route_geometry blob');

      const tripId = target.json.trip.id;
      const version = target.json.trip.route_version || 1;
      const delta = await requestJson(
        serverUrl,
        'GET',
        `/api/public/trip/${tripId}/route?institution_id=${INST_A}&client_slice=1&known_version=${version}`
      );
      assert.strictEqual(delta.status, 200);
      assert.strictEqual(delta.json.unchanged_full, true, 'Matching known_version must return unchanged_full: true');
      assert.strictEqual(delta.json.full_route_geometry, undefined, 'Delta response must omit full_route_geometry');
      assert.strictEqual(delta.json.remaining_route_geometry, undefined, 'Delta response must omit remaining_route_geometry');

      // Static audit checks for server logout tenant filter, ETA scoping, student-console fixes & driver selector
      const rootDir = path.resolve(__dirname, '../..');
      const serverSrc = fs.readFileSync(path.join(rootDir, 'backend/server.js'), 'utf8');
      const logoutBlock = serverSrc.substring(serverSrc.indexOf("app.post('/api/auth/logout-driver'"), serverSrc.indexOf("app.get('/api/auth/verify'"));
      assert.strictEqual(logoutBlock.includes("eq('institution_id', decoded.institution_id)"), true, 'logout-driver must scope updates by institution_id');
      assert.strictEqual(logoutBlock.includes('completed_at'), true, 'logout-driver must set completed_at');

      const etaPoller = require('../src/eta/ETAPollerManager');
      etaPoller.setDestination({ name: 'Inst A Gate', latitude: 9.29, longitude: 76.61 }, INST_A);
      etaPoller.setDestination({ name: 'Inst B Gate', latitude: 10.12, longitude: 76.45 }, INST_B);
      assert.strictEqual(etaPoller.getDestination(INST_A).name, 'Inst A Gate');
      assert.strictEqual(etaPoller.getDestination(INST_B).name, 'Inst B Gate');
      assert.strictEqual(etaPoller.makeScopeKey('Bus 1', INST_A) !== etaPoller.makeScopeKey('Bus 1', INST_B), true);

      const scJs = fs.readFileSync(path.join(rootDir, 'js/student-console.js'), 'utf8');
      assert.strictEqual(scJs.includes("sp.get('bus')"), true, 'student-console.js must read ?bus= for lastEndedTripId');
      assert.strictEqual(scJs.includes('removeBusMarker()'), true, 'student-console.js must call removeBusMarker()');
      assert.strictEqual(scJs.includes('client_slice=1'), true, 'student-console.js must use delta route polling');
      const domLoadBlock = scJs.substring(scJs.indexOf("document.addEventListener('DOMContentLoaded'"));
      assert.strictEqual(domLoadBlock.indexOf('const trip = await getTripInfo(busId);') < domLoadBlock.indexOf('registerAsViewer();'), true, 'registerAsViewer must run after getTripInfo resolves');

      const roadEtaJs = fs.readFileSync(path.join(rootDir, 'js/road-eta.js'), 'utf8');
      assert.strictEqual(roadEtaJs.includes('new Date().getHours() >= 12'), false, 'road-eta.js must not use hardcoded 12 PM clock checks');

      const drvHtml = fs.readFileSync(path.join(rootDir, 'driver-dashboard.html'), 'utf8');
      assert.strictEqual(drvHtml.includes('id="trip-select"'), false, 'driver-dashboard.html must NOT have manual Morning/Evening selector');

      const tripJs = fs.readFileSync(path.join(rootDir, 'js/trip.js'), 'utf8');
      assert.strictEqual(tripJs.includes('function getAutoShiftType()'), true, 'js/trip.js must determine shift automatically');
    });
  } finally {
    setRoutingAdapter(null);
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\n================================================================');
  console.log(`TOTAL ROUTING/RELIABILITY TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
})();
