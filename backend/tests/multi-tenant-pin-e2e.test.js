/**
 * WHERE IS MY BUS — Multi-Tenant Institutional PIN, Session Persistence & Background GPS E2E Test Suite
 * Covers Master Plan Phases 15, 16 & 17 (Workflows A, B, C, D, E + Security & Edge Cases)
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-wimb-e2e-2026';
process.env.INSTITUTION_CODE_HMAC_KEY = process.env.INSTITUTION_CODE_HMAC_KEY || 'test-hmac-secret-key-wimb-e2e-2026';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://mock-e2e.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'mock-service-role-key-e2e';
process.env.FRONTEND_URL = 'http://localhost:5500';
process.env.ENABLE_DEFAULT_SEED_AUTH = 'false';

const { app, setSupabaseClient, generateAccessCode, hashAccessCode } = require('../server');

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

function createE2ESupabaseHarness() {
  const db = {
    institutions: [],
    institution_access_codes: [],
    institution_pins: [],
    platform_admins: [],
    platform_audit_logs: [],
    admins: [],
    drivers: [],
    buses: [],
    trips: [],
    driver_sessions: [],
    current_bus_locations: [],
    admin_logs: [],
    driver_messages: [],
    sos_alerts: [],
    authorized_users: [],
    students: [],
    faculty: [],
    destinations: []
  };

  function makeQuery(table) {
    const state = {
      filters: [],
      inFilters: [],
      notFilters: [],
      orExpr: null,
      orderBy: null,
      limitVal: null,
      singleMode: null,
      action: 'select',
      payload: null,
      upsertOpts: null
    };

    const builder = {
      select() { return builder; },
      eq(col, val) { state.filters.push({ col, val }); return builder; },
      in(col, vals) { state.inFilters.push({ col, vals: Array.isArray(vals) ? vals : [] }); return builder; },
      not(col, op, val) { state.notFilters.push({ col, op, val }); return builder; },
      or(expr) { state.orExpr = expr; return builder; },
      is(col, val) { state.filters.push({ col, val }); return builder; },
      order(col, opts = {}) { state.orderBy = { col, ascending: opts.ascending !== false }; return builder; },
      limit(n) { state.limitVal = n; return builder; },
      single() { state.singleMode = 'single'; return builder; },
      maybeSingle() { state.singleMode = 'maybeSingle'; return builder; },
      insert(rows) {
        state.action = 'insert';
        state.payload = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      update(patch) {
        state.action = 'update';
        state.payload = patch;
        return builder;
      },
      upsert(rows, opts = {}) {
        state.action = 'upsert';
        state.payload = Array.isArray(rows) ? rows : [rows];
        state.upsertOpts = opts;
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
        if (row[f.col] !== f.val) return false;
      }
      for (const f of state.inFilters) {
        if (!f.vals.includes(row[f.col])) return false;
      }
      for (const f of state.notFilters) {
        if (f.op === 'eq' && row[f.col] === f.val) return false;
        if (f.op === 'is' && row[f.col] === f.val) return false;
      }
      if (state.orExpr) {
        const clauses = state.orExpr.split(',').map(c => c.trim());
        const anyMatch = clauses.some(c => {
          const m = c.match(/^([^.]+)\.eq\.(.+)$/);
          if (!m) return false;
          const cleanVal = m[2].replace(/^"(.*)"$/, '$1');
          return String(row[m[1]] ?? '') === cleanVal;
        });
        if (!anyMatch) return false;
      }
      return true;
    }

    function execute() {
      if (!db[table]) db[table] = [];
      const rows = db[table];

      if (state.action === 'insert') {
        const inserted = [];
        for (const r of state.payload) {
          // Enforce composite / unique constraints like real PostgreSQL
          if (table === 'institution_pins') {
            if (rows.some(existing => existing.pin_lookup_hash === r.pin_lookup_hash)) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint institution_pins_pin_lookup_hash_key' } };
            }
            if (r.status === 'active' && rows.some(existing => existing.institution_id === r.institution_id && existing.status === 'active')) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint idx_one_active_pin_per_institution' } };
            }
          }
          if (table === 'admins' && rows.some(existing => existing.institution_id === r.institution_id && existing.username === r.username)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint admins_institution_username_unique' } };
          }
          if (table === 'drivers' && rows.some(existing => existing.institution_id === r.institution_id && existing.username === r.username)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint drivers_institution_username_unique' } };
          }

          const row = {
            id: r.id || crypto.randomUUID(),
            created_at: r.created_at || new Date().toISOString(),
            ...r
          };
          rows.push(row);
          inserted.push(row);
        }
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
            updated.push(rows[i]);
          }
        }
        if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
          return { data: updated[0] || null, error: null };
        }
        return { data: updated, error: null };
      }

      if (state.action === 'upsert') {
        const keyCol = (state.upsertOpts && state.upsertOpts.onConflict) || 'id';
        const results = [];
        for (const r of state.payload) {
          const idx = rows.findIndex(existing => existing[keyCol] !== undefined && existing[keyCol] === r[keyCol]);
          if (idx !== -1) {
            rows[idx] = { ...rows[idx], ...r };
            results.push(rows[idx]);
          } else {
            const newRow = { id: r.id || crypto.randomUUID(), ...r };
            rows.push(newRow);
            results.push(newRow);
          }
        }
        return { data: results, error: null };
      }

      if (state.action === 'delete') {
        const kept = [];
        const deleted = [];
        for (const row of rows) {
          if (matches(row)) deleted.push(row);
          else kept.push(row);
        }
        db[table] = kept;
        return { data: deleted, error: null };
      }

      let filtered = rows.filter(matches);
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        filtered = [...filtered].sort((a, b) => {
          const va = a[col] || '';
          const vb = b[col] || '';
          return ascending ? (va > vb ? 1 : va < vb ? -1 : 0) : (va < vb ? 1 : va > vb ? -1 : 0);
        });
      }
      if (typeof state.limitVal === 'number') {
        filtered = filtered.slice(0, state.limitVal);
      }

      if (state.singleMode === 'single') {
        if (filtered.length === 0) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
        return { data: filtered[0], error: null };
      }
      if (state.singleMode === 'maybeSingle') {
        return { data: filtered[0] || null, error: null };
      }
      return { data: filtered, error: null };
    }

    return builder;
  }

  return { db, client: { from: (t) => makeQuery(t) } };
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
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: data ? JSON.parse(data) : null });
        } catch (e) {
          resolve({ status: res.statusCode, json: data });
        }
      });
    });

    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

(async function runAll() {
  const { db, client } = createE2ESupabaseHarness();
  setSupabaseClient(client);

  const INST_A_ID = '11111111-1111-4111-8111-111111111111';
  const INST_B_ID = '22222222-2222-4222-8222-222222222222';
  const CODE_A = generateAccessCode('PCE-001');
  const CODE_B = generateAccessCode('MIT-002');
  const SUPER_PASS = 'WimbSuper#2026Strong!';
  const COMMON_PASS = 'SharedPass#2026';

  db.institutions.push(
    { id: INST_A_ID, institution_name: 'Providence College of Engineering', institution_type: 'College', institution_code: 'PCE-001', status: 'active' },
    { id: INST_B_ID, institution_name: 'Model Institute of Technology', institution_type: 'College', institution_code: 'MIT-002', status: 'active' }
  );
  db.institution_access_codes.push(
    { id: crypto.randomUUID(), institution_id: INST_A_ID, code_hash: hashAccessCode(CODE_A), status: 'active' },
    { id: crypto.randomUUID(), institution_id: INST_B_ID, code_hash: hashAccessCode(CODE_B), status: 'active' }
  );
  db.buses.push(
    { id: 'Bus-A1', name: 'Providence Bus 1', route_info: 'Chengannur', institution_id: INST_A_ID, stops: [] },
    { id: 'Bus-B1', name: 'Model Bus 1', route_info: 'Kochi', institution_id: INST_B_ID, stops: [] }
  );
  db.platform_admins.push({
    id: crypto.randomUUID(),
    username: 'superdev',
    email: 'superdev@whereismybus.internal',
    password_hash: await bcrypt.hash(SUPER_PASS, 10),
    role: 'super_admin',
    status: 'active',
    mfa_enabled: false
  });

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const serverUrl = `http://127.0.0.1:${server.address().port}`;

  let superToken = null;
  let instATokenFromPin = null;
  let instBTokenFromPin = null;
  let adminAToken = null;
  let adminBToken = null;
  let driverAToken = null;
  let driverBToken = null;
  let activeTripAId = null;

  console.log('\n================================================================');
  console.log('  WIMB MULTI-TENANT PIN, ISOLATION & BACKGROUND GPS E2E TESTS   ');
  console.log('================================================================\n');

  try {
    console.log('--- WORKFLOW A: INSTITUTION CODE IDENTIFICATION ---');
    await runTest('A.1: Resolves WIMB access codes for Institution A and Institution B with context tokens', async () => {
      const rA = await requestJson(serverUrl, 'POST', '/api/institutions/resolve-code', { code: CODE_A });
      assert.strictEqual(rA.status, 200);
      assert.strictEqual(rA.json.ok, true);
      assert.strictEqual(rA.json.institution.id, INST_A_ID);
      assert.strictEqual(rA.json.institution.name, 'Providence College of Engineering');
      assert.ok(rA.json.institutionToken);

      const rB = await requestJson(serverUrl, 'POST', '/api/institutions/resolve-code', { code: CODE_B });
      assert.strictEqual(rB.status, 200);
      assert.strictEqual(rB.json.institution.id, INST_B_ID);
      assert.strictEqual(rB.json.institution.name, 'Model Institute of Technology');
    });

    await runTest('A.2: Rejects invalid or nonexistent WIMB access code with 401', async () => {
      const r = await requestJson(serverUrl, 'POST', '/api/institutions/resolve-code', { code: 'WIMB-FAKE-0000-0000-0000' });
      assert.strictEqual(r.status, 401);
      assert.strictEqual(r.json.ok, false);
    });

    console.log('\n--- WORKFLOW D & PIN SYSTEM: SUPER ADMIN & 8-10 DIGIT UNIQUENESS ---');
    await runTest('D.1: Super Admin authenticates via dedicated /api/platform/login route', async () => {
      const r = await requestJson(serverUrl, 'POST', '/api/platform/login', { username: 'superdev', password: SUPER_PASS });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.success, true);
      assert.strictEqual(r.json.user.role, 'super_admin');
      superToken = r.json.token;
    });

    await runTest('PIN.1: Rejects Institutional PINs shorter than 8 digits, longer than 10 digits, or non-numeric', async () => {
      const auth = { Authorization: `Bearer ${superToken}` };
      const rShort = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_A_ID}/pin`, { pin: '1234567' }, auth);
      assert.strictEqual(rShort.status, 400);

      const rLong = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_A_ID}/pin`, { pin: '12345678901' }, auth);
      assert.strictEqual(rLong.status, 400);

      const rAlpha = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_A_ID}/pin`, { pin: '1234abcd' }, auth);
      assert.strictEqual(rAlpha.status, 400);
    });

    await runTest('PIN.5: SQL-seeded system_bootstrap PIN (84729103) auto-rekeys and verifies under custom HMAC key', async () => {
      db.institution_pins.push({
        id: crypto.randomUUID(),
        institution_id: INST_A_ID,
        pin_lookup_hash: '7c0ed599cb9d0452f9e0315daf000fced7a526a89a10cbdce7a7df17cbfc836d',
        pin_bcrypt_hash: '$2b$10$fedJB.xmlymNbmFO4Bcv0e8dvHCQpiYUcsWrKdLDF3uyC.bwva.pG',
        status: 'active',
        updated_by: 'system_bootstrap'
      });
      const rSeed = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '84729103' });
      assert.strictEqual(rSeed.status, 200);
      assert.strictEqual(rSeed.json.institution.id, INST_A_ID);
      assert.strictEqual(db.institution_pins[0].updated_by, 'system_rekeyed');
    });

    await runTest('PIN.2: Sets unique 8-digit & 10-digit PINs and rejects duplicate PIN across institutions (409)', async () => {
      const auth = { Authorization: `Bearer ${superToken}` };
      const rSetA = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_A_ID}/pin`, { pin: '88442211' }, auth);
      assert.strictEqual(rSetA.status, 200);

      const rDupB = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_B_ID}/pin`, { pin: '88442211' }, auth);
      assert.strictEqual(rDupB.status, 409);

      const rSetB = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_B_ID}/pin`, { pin: '9988776655' }, auth);
      assert.strictEqual(rSetB.status, 200);
    });

    await runTest('PIN.3: Verifying Institutional PIN identifies institution name without leaking hashes', async () => {
      const rVerA = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '88442211' });
      assert.strictEqual(rVerA.status, 200);
      assert.strictEqual(rVerA.json.institution.id, INST_A_ID);
      assert.strictEqual(rVerA.json.institution.name, 'Providence College of Engineering');
      assert.ok(rVerA.json.institutionToken);
      assert.strictEqual(JSON.stringify(rVerA.json).includes('pin_bcrypt_hash'), false);
      instATokenFromPin = rVerA.json.institutionToken;

      const rVerB = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '9988776655' });
      assert.strictEqual(rVerB.status, 200);
      assert.strictEqual(rVerB.json.institution.id, INST_B_ID);
      instBTokenFromPin = rVerB.json.institutionToken;

      const rBad = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '11112222' });
      assert.strictEqual(rBad.status, 401);

      const rMismatch = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '88442211', institution_id: INST_B_ID });
      assert.strictEqual(rMismatch.status, 401);
    });

    console.log('\n--- WORKFLOW B & E: MULTI-INSTITUTION ADMINS & DRIVERS (IDENTICAL USERNAMES) ---');
    await runTest('E.1: Creates duplicate username admin01 and driver01 with same password in Inst A and Inst B', async () => {
      const auth = { Authorization: `Bearer ${superToken}` };
      const a1 = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_A_ID}/admins`, { username: 'admin01', password: COMMON_PASS }, auth);
      const a2 = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_B_ID}/admins`, { username: 'admin01', password: COMMON_PASS }, auth);
      assert.strictEqual(a1.status, 200);
      assert.strictEqual(a2.status, 200);

      const d1 = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_A_ID}/drivers`, { username: 'driver01', password: COMMON_PASS, assigned_bus: 'Bus-A1' }, auth);
      const d2 = await requestJson(serverUrl, 'POST', `/api/platform/institutions/${INST_B_ID}/drivers`, { username: 'driver01', password: COMMON_PASS, assigned_bus: 'Bus-B1' }, auth);
      assert.strictEqual(d1.status, 200);
      assert.strictEqual(d2.status, 200);
    });

    await runTest('B.1 & E.2: Duplicate usernames reject ambiguous login without institution context & isolate with context token', async () => {
      const rAmb = await requestJson(serverUrl, 'POST', '/api/auth/login-admin', { username: 'admin01', password: COMMON_PASS });
      assert.strictEqual(rAmb.status, 400);

      const rTamper = await requestJson(serverUrl, 'POST', '/api/auth/login-admin', {
        username: 'admin01', password: COMMON_PASS, institution_id: INST_B_ID, institution_token: instATokenFromPin
      });
      assert.strictEqual(rTamper.status, 403);

      const rAdminA = await requestJson(serverUrl, 'POST', '/api/auth/login-admin', {
        username: 'admin01', password: COMMON_PASS, institution_id: INST_A_ID, institution_token: instATokenFromPin
      });
      assert.strictEqual(rAdminA.status, 200);
      assert.strictEqual(rAdminA.json.institution_id, INST_A_ID);
      adminAToken = rAdminA.json.token;

      const rAdminB = await requestJson(serverUrl, 'POST', '/api/auth/login-admin', {
        username: 'admin01', password: COMMON_PASS, institution_id: INST_B_ID, institution_token: instBTokenFromPin
      });
      assert.strictEqual(rAdminB.status, 200);
      assert.strictEqual(rAdminB.json.institution_id, INST_B_ID);
      adminBToken = rAdminB.json.token;

      const rDriverA = await requestJson(serverUrl, 'POST', '/api/auth/login-driver', {
        username: 'driver01', password: COMMON_PASS, institution_id: INST_A_ID, institution_token: instATokenFromPin
      });
      assert.strictEqual(rDriverA.status, 200);
      assert.strictEqual(rDriverA.json.institution_id, INST_A_ID);
      assert.strictEqual(rDriverA.json.driver.assignedBus, 'Bus-A1');
      driverAToken = rDriverA.json.token;

      const rDriverB = await requestJson(serverUrl, 'POST', '/api/auth/login-driver', {
        username: 'driver01', password: COMMON_PASS, institution_id: INST_B_ID, institution_token: instBTokenFromPin
      });
      assert.strictEqual(rDriverB.status, 200);
      assert.strictEqual(rDriverB.json.institution_id, INST_B_ID);
      assert.strictEqual(rDriverB.json.driver.assignedBus, 'Bus-B1');
      driverBToken = rDriverB.json.token;
    });

    console.log('\n--- ROLE SEPARATION, PIN INDEPENDENCE & CROSS-INSTITUTION BOUNDARIES ---');
    await runTest('SEC.1: Institutional Admin updates own PIN, blocked from other institution PIN & Super Admin routes', async () => {
      const adminAuthA = { Authorization: `Bearer ${adminAToken}` };
      // Cannot change Inst B PIN
      const rCrossPin = await requestJson(serverUrl, 'POST', '/api/institution/pin', { pin: '77778888', institution_id: INST_B_ID }, adminAuthA);
      assert.strictEqual(rCrossPin.status, 403);

      // Cannot hit Super Admin routes
      const rPlatform = await requestJson(serverUrl, 'GET', '/api/platform/institutions', null, adminAuthA);
      assert.strictEqual(rPlatform.status, 403);

      // Can update OWN Institutional PIN cleanly
      const rOwnPin = await requestJson(serverUrl, 'POST', '/api/institution/pin', { pin: '556677889' }, adminAuthA);
      assert.strictEqual(rOwnPin.status, 200);

      // Old PIN 88442211 now fails, new 9-digit PIN 556677889 identifies Inst A
      const rOldCheck = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '88442211' });
      assert.strictEqual(rOldCheck.status, 401);
      const rNewCheck = await requestJson(serverUrl, 'POST', '/api/institutions/verify-pin', { pin: '556677889' });
      assert.strictEqual(rNewCheck.status, 200);
      assert.strictEqual(rNewCheck.json.institution.id, INST_A_ID);
      instATokenFromPin = rNewCheck.json.institutionToken;
    });

    await runTest('SEC.2: Driver cannot access Admin/Institution PIN routes & Admin A sees only Inst A buses/data', async () => {
      const driverAuthA = { Authorization: `Bearer ${driverAToken}` };
      const rDriverToAdmin = await requestJson(serverUrl, 'GET', '/api/admin/dashboard-data', null, driverAuthA);
      assert.strictEqual(rDriverToAdmin.status, 403);

      const rDriverCreateBus = await requestJson(serverUrl, 'POST', '/api/admin/buses', { id: 'Bus-Hack', name: 'X' }, driverAuthA);
      assert.strictEqual(rDriverCreateBus.status, 403);

      const rDriverToPin = await requestJson(serverUrl, 'POST', '/api/institution/pin', { pin: '12345678' }, driverAuthA);
      assert.strictEqual(rDriverToPin.status, 403);

      const adminAuthA = { Authorization: `Bearer ${adminAToken}` };
      // Simulate a stale driver_sessions row (>10m old) that still had is_online: true in DB
      const staleSessionId = crypto.randomUUID();
      db.driver_sessions.push({
        id: staleSessionId,
        bus_id: 'Bus-Stale',
        institution_id: INST_A_ID,
        is_online: true,
        last_seen: new Date(Date.now() - 10 * 60 * 1000).toISOString()
      });
      try {
        const rDashA = await requestJson(serverUrl, 'GET', '/api/admin/dashboard-data', null, adminAuthA);
        assert.strictEqual(rDashA.status, 200);
        assert.strictEqual(rDashA.json.buses.length, 1);
        assert.strictEqual(rDashA.json.buses[0].id, 'Bus-A1');
        assert.ok(Array.isArray(rDashA.json.activeTrips), 'dashboard-data should return activeTrips');
        assert.strictEqual(rDashA.json.activeTrips.length, 0, 'idle bus must not report active trips');
        const staleSes = rDashA.json.sessions.find(s => s.id === staleSessionId);
        assert.ok(staleSes && staleSes.is_online === false, 'stale driver session must be normalized to offline');
      } finally {
        db.driver_sessions = db.driver_sessions.filter(s => s.id !== staleSessionId);
      }
    });

    await runTest('PROF.1: Institutional Admin views & updates own collected contact/PRC phone details with strict tenant isolation', async () => {
      const adminAuthA = { Authorization: `Bearer ${adminAToken}` };
      const adminAuthB = { Authorization: `Bearer ${adminBToken}` };
      const driverAuthA = { Authorization: `Bearer ${driverAToken}` };

      // Driver must be rejected (403)
      const rDrvUpd = await requestJson(serverUrl, 'PATCH', '/api/institution/profile', { contact_phone: '+91 9000000000' }, driverAuthA);
      assert.strictEqual(rDrvUpd.status, 403);

      // Admin A updates Inst A contact details
      const rUpd = await requestJson(serverUrl, 'PATCH', '/api/institution/profile', {
        contact_person: 'Transport Coordinator',
        contact_phone: '+91 479 245 1084',
        contact_email: 'office@providence.edu.in',
        address: 'Angadical South, Chengannur',
        district: 'Alappuzha',
        state: 'Kerala'
      }, adminAuthA);
      assert.strictEqual(rUpd.status, 200);
      assert.strictEqual(rUpd.json.institution.contact_phone, '+91 479 245 1084');
      assert.strictEqual(rUpd.json.institution.contact_person, 'Transport Coordinator');

      // Status endpoint returns all collected profile fields for Inst A and keeps Inst B isolated
      const rStatusA = await requestJson(serverUrl, 'GET', '/api/institution/access-code/status', null, adminAuthA);
      assert.strictEqual(rStatusA.status, 200);
      assert.strictEqual(rStatusA.json.institution.contact_phone, '+91 479 245 1084');
      assert.strictEqual(rStatusA.json.institution.address, 'Angadical South, Chengannur');

      const rStatusB = await requestJson(serverUrl, 'GET', '/api/institution/access-code/status', null, adminAuthB);
      assert.strictEqual(rStatusB.status, 200);
      assert.strictEqual(rStatusB.json.institution.id, INST_B_ID);
      assert.notStrictEqual(rStatusB.json.institution.contact_phone, '+91 479 245 1084');
    });

    await runTest('DEST.1: Destinations are strictly isolated per institution and never fall back to College A (id=1)', async () => {
      const adminAuthA = { Authorization: `Bearer ${adminAToken}` };
      const adminAuthB = { Authorization: `Bearer ${adminBToken}` };

      // Seed Institution A (Providence) default destination row id=1
      db.destinations.push({
        id: 1,
        institution_id: INST_A_ID,
        name: 'Providence College Campus',
        latitude: 9.297,
        longitude: 76.612,
        updated_at: new Date().toISOString(),
        updated_by: 'admin01'
      });

      // Institution B must NOT receive Institution A's destination
      const rDestB0 = await requestJson(serverUrl, 'GET', '/api/admin/destination', null, adminAuthB);
      assert.strictEqual(rDestB0.status, 200);
      assert.strictEqual(rDestB0.json.destination, null, 'New institution B must not inherit Institution A destination');

      // Save Institution B's own destination and confirm A remains untouched
      const rSaveB = await requestJson(serverUrl, 'POST', '/api/admin/destination', {
        name: 'Model Institute Gate',
        latitude: 10.123,
        longitude: 76.456
      }, adminAuthB);
      assert.strictEqual(rSaveB.status, 200);
      assert.strictEqual(rSaveB.json.destination.name, 'Model Institute Gate');

      const rDestA = await requestJson(serverUrl, 'GET', '/api/admin/destination', null, adminAuthA);
      assert.strictEqual(rDestA.status, 200);
      assert.strictEqual(rDestA.json.destination.name, 'Providence College Campus');
    });

    console.log('\n--- WORKFLOW C: DRIVER TRIP, ACTIVE RECOVERY & SESSION INVALIDATION ---');
    await runTest('C.1: Driver A starts trip on Bus-A1, recovers active trip, blocked from Inst B Bus-B1', async () => {
      const driverAuthA = { Authorization: `Bearer ${driverAToken}` };
      const adminAuthA = { Authorization: `Bearer ${adminAToken}` };
      const rCrossTrip = await requestJson(serverUrl, 'POST', '/api/trip/start', { bus_id: 'Bus-B1', trip_type: 'morning' }, driverAuthA);
      assert.strictEqual(rCrossTrip.status, 403);

      // Simulate missing/expired driver session before starting trip
      db.driver_sessions = db.driver_sessions.filter(s => s.bus_id !== 'Bus-A1');

      const rStart = await requestJson(serverUrl, 'POST', '/api/trip/start', { bus_id: 'Bus-A1', trip_type: 'morning' }, driverAuthA);
      assert.strictEqual(rStart.status, 200);
      assert.ok(rStart.json.trip && rStart.json.trip.id);
      activeTripAId = rStart.json.trip.id;

      // Both Admin dashboard & Student public buses must immediately see Bus-A1 online & active
      const rDash = await requestJson(serverUrl, 'GET', '/api/admin/dashboard-data', null, adminAuthA);
      assert.strictEqual(rDash.status, 200);
      assert.ok(rDash.json.activeTrips.some(t => t.bus_id === 'Bus-A1'), 'Admin must see active trip for Bus-A1');
      assert.ok(rDash.json.sessions.some(s => s.bus_id === 'Bus-A1' && s.is_online === true), 'Admin must see Bus-A1 online');

      const rPub = await requestJson(serverUrl, 'GET', `/api/public/buses?institution_id=${INST_A_ID}`);
      assert.strictEqual(rPub.status, 200);
      assert.ok(rPub.json.activeTrips.some(t => t.bus_id === 'Bus-A1'), 'Student public buses must see active trip for Bus-A1');
      assert.ok(rPub.json.sessions.some(s => s.bus_id === 'Bus-A1' && s.is_online === true), 'Student public buses must see Bus-A1 online');

      const rActive = await requestJson(serverUrl, 'GET', '/api/trip/active/me', null, driverAuthA);
      assert.strictEqual(rActive.status, 200);
      assert.strictEqual(rActive.json.trip.id, activeTripAId);
      assert.strictEqual(rActive.json.trip.bus_id, 'Bus-A1');

      const rLocCross = await requestJson(serverUrl, 'POST', '/api/location/submit', {
        bus_id: 'Bus-B1', trip_id: activeTripAId, latitude: 9.299, longitude: 76.615, speed: 30
      }, driverAuthA);
      assert.strictEqual(rLocCross.status, 403);
    });

    await runTest('PIN.4 & SESS.1: Updating Driver PIN revokes prior Driver token via token_version while keeping Admin session valid', async () => {
      const adminAuthA = { Authorization: `Bearer ${adminAToken}` };
      const rUpdDrv = await requestJson(serverUrl, 'POST', '/api/institution/drivers/pin', {
        username: 'driver01', password: 'NewDriverPin#2026'
      }, adminAuthA);
      assert.strictEqual(rUpdDrv.status, 200);

      // Old driver JWT (token_version: 1) must be rejected now
      const rOldVerify = await requestJson(serverUrl, 'GET', '/api/auth/verify', null, { Authorization: `Bearer ${driverAToken}` });
      assert.strictEqual(rOldVerify.status, 401);

      const rOldActive = await requestJson(serverUrl, 'GET', '/api/trip/active/me', null, { Authorization: `Bearer ${driverAToken}` });
      assert.strictEqual(rOldActive.status, 401);

      // Admin A session MUST still work (Driver PIN != Admin PIN)
      const rAdminStillValid = await requestJson(serverUrl, 'GET', '/api/auth/verify', null, adminAuthA);
      assert.strictEqual(rAdminStillValid.status, 200);
      assert.strictEqual(rAdminStillValid.json.user.institution_id, INST_A_ID);

      // Driver B in Institution B must NOT be affected by Inst A Driver PIN update!
      const rDriverBStillValid = await requestJson(serverUrl, 'GET', '/api/auth/verify', null, { Authorization: `Bearer ${driverBToken}` });
      assert.strictEqual(rDriverBStillValid.status, 200);

      // Driver A logs back in with new PIN and ends active trip cleanly
      const rNewLogin = await requestJson(serverUrl, 'POST', '/api/auth/login-driver', {
        username: 'driver01', password: 'NewDriverPin#2026', institution_id: INST_A_ID, institution_token: instATokenFromPin
      });
      assert.strictEqual(rNewLogin.status, 200);
      driverAToken = rNewLogin.json.token;

      const rEnd = await requestJson(serverUrl, 'POST', '/api/trip/end', { trip_id: activeTripAId, bus_id: 'Bus-A1' }, { Authorization: `Bearer ${driverAToken}` });
      assert.strictEqual(rEnd.status, 200);
    });

    console.log('\n--- FRONTEND, SW & SQL MIGRATION STATIC CONTRACT VERIFICATION ---');
    await runTest('FE.1: index.html has Code/PIN UI controls and zero Super Admin link', async () => {
      const rootDir = path.join(__dirname, '..', '..');
      const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
      assert.strictEqual(indexHtml.includes('super-admin-login.html'), false, 'Super Admin link must be removed from common page');
      assert.ok(indexHtml.includes('verify-pin'), 'index.html should verify Institutional PIN via backend');
      assert.ok(indexHtml.includes('wimb_institution'), 'index.html should persist institution context');
    });

    await runTest('FE.2: driver-login.html & admin-login.html enforce Institutional PIN step & session persistence', async () => {
      const rootDir = path.join(__dirname, '..', '..');
      const driverLogin = fs.readFileSync(path.join(rootDir, 'driver-login.html'), 'utf8');
      const adminLogin = fs.readFileSync(path.join(rootDir, 'admin-login.html'), 'utf8');
      assert.ok(driverLogin.includes('/api/institutions/verify-pin'));
      assert.ok(driverLogin.includes('wimb_driver_institution'));
      assert.ok(adminLogin.includes('/api/institutions/verify-pin'));
      assert.ok(adminLogin.includes('wimb_admin_institution'));
    });

    await runTest('FE.3 & BG.1: js/trip.js + sw.js implement background resilience without unregistering SW or ending trips on hide', async () => {
      const rootDir = path.join(__dirname, '..', '..');
      const tripJs = fs.readFileSync(path.join(rootDir, 'js', 'trip.js'), 'utf8');
      const swJs = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
      assert.ok(tripJs.includes('/api/trip/active/me'), 'recoverActiveTrip must call backend API');
      assert.ok(tripJs.includes('wimb_pending_gps'), 'trip.js must queue offline updates');
      assert.ok(tripJs.includes('navigator.geolocation.clearWatch(watchId)'), 'startDriverGPS/endTrip must prevent duplicate loops');
      assert.strictEqual(swJs.includes('self.registration.unregister()'), false, 'sw.js must not unregister active PWA worker');
      assert.ok(swJs.includes('KEEP_ALIVE'), 'sw.js should handle keep-alive pings');
    });

    await runTest('DB.1: Migration 20261105_04 defines institution_pins, composite keys & token_version', async () => {
      const rootDir = path.join(__dirname, '..', '..');
      const mig04 = fs.readFileSync(path.join(rootDir, 'supabase', 'migrations', '20261105_04_institutional_pins_and_composite_keys.sql'), 'utf8');
      assert.ok(mig04.includes('CREATE TABLE IF NOT EXISTS public.institution_pins'));
      assert.ok(mig04.includes('drivers_institution_username_unique'));
      assert.ok(mig04.includes('admins_institution_username_unique'));
      assert.ok(mig04.includes('token_version'));
    });

    await runTest('SEC.3: Student trip-info blocks cross-institution trip access (403) & bus-status filters by institution_id', async () => {
      const studentBToken = jwt.sign(
        { user_id: 'stu-b1', email: 'b1@model.edu.in', role: 'student', institution_id: INST_B_ID },
        process.env.JWT_SECRET,
        { expiresIn: '1h' }
      );
      const rCrossTripInfo = await requestJson(
        serverUrl, 'GET', `/api/trip/${activeTripAId}/info`, null, { Authorization: `Bearer ${studentBToken}` }
      );
      assert.strictEqual(rCrossTripInfo.status, 403);

      const studentAToken = jwt.sign(
        { user_id: 'stu-a1', email: 'a1@providence.edu.in', role: 'student', institution_id: INST_A_ID },
        process.env.JWT_SECRET,
        { expiresIn: '1h' }
      );
      const rOwnTripInfo = await requestJson(
        serverUrl, 'GET', `/api/trip/${activeTripAId}/info`, null, { Authorization: `Bearer ${studentAToken}` }
      );
      assert.strictEqual(rOwnTripInfo.status, 200);
    });

    await runTest('DB.2 & DB.3: SQL migrations & RUN_IN_SUPABASE.sql fix dummy contacts, syntax errors & legacy permissive RLS', async () => {
      const rootDir = path.join(__dirname, '..', '..');
      const runAllSql = fs.readFileSync(path.join(rootDir, 'supabase', 'RUN_IN_SUPABASE.sql'), 'utf8');
      const mig01 = fs.readFileSync(path.join(rootDir, 'supabase', 'migrations', '20261105_01_multi_institution_schema.sql'), 'utf8');
      const mig02 = fs.readFileSync(path.join(rootDir, 'supabase', 'migrations', '20261105_02_migrate_existing_data.sql'), 'utf8');
      const mig03 = fs.readFileSync(path.join(rootDir, 'supabase', 'migrations', '20261105_03_rls_policies.sql'), 'utf8');
      const mig04 = fs.readFileSync(path.join(rootDir, 'supabase', 'migrations', '20261105_04_institutional_pins_and_composite_keys.sql'), 'utf8');
      assert.strictEqual(runAllSql.includes("'transport@providence.edu.in',"), false, 'Placeholder dummy contact insert removed');
      assert.ok(mig03.includes('CREATE POLICY sos_alerts_tenant_access ON public.sos_alerts'));
      assert.ok(mig04.includes('pg_policies'), '04 migration drops legacy permissive USING(true) policies');
      assert.ok(runAllSql.includes('pg_policies'), 'RUN_IN_SUPABASE drops legacy permissive USING(true) policies');
      for (const sqlText of [runAllSql, mig01, mig02, mig03, mig04]) {
        const noComments = sqlText.split(/\r?\n/).filter(line => !line.trimStart().startsWith('--')).join('\n');
        const delimiterCount = (noComments.match(/\$\$/g) || []).length;
        assert.strictEqual(delimiterCount % 2, 0, 'Unbalanced $$ dollar-quotes in SQL');
        assert.strictEqual(/(?:^|\s)(?:DO\s+\$(?!\$)|END\s+\$;)/m.test(noComments), false, 'Malformed single-$ DO/END delimiter in SQL');
      }
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  console.log('\n================================================================');
  console.log(`TOTAL E2E TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
})();
