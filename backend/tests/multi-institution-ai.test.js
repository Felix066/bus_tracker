// backend/tests/multi-institution-ai.test.js
// End-to-end multi-institution isolation, export (CSV/XLSX/ZIP), safe GPS deletion,
// institution-specific AI training/fallback/predictions, and central platform admin tests.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-multi-inst-ai-jwt-secret-key-min-32-chars!!';
process.env.NODE_ENV = 'test';

const { app, setSupabaseClient } = require('../server');
const { parseZipBuffer, decryptBufferAes256Gcm } = require('../src/platform/exportUtils');

let passed = 0;
let failed = 0;

function pass(name) {
  console.log(`  [PASS] ${name}`);
  passed++;
}
function fail(name, err) {
  console.error(`  [FAIL] ${name}`);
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

function createMockSupabase() {
  const db = {
    institutions: [],
    admins: [],
    drivers: [],
    buses: [],
    routes: [],
    route_stops: [],
    trips: [],
    gps_tracking_history: [],
    trip_analytics: [],
    stop_arrivals: [],
    ai_models: [],
    ai_predictions: [],
    data_export_logs: [],
    data_deletion_logs: [],
    institution_subscriptions: [],
    platform_admins: [],
    platform_audit_logs: [],
    admin_logs: []
  };

  function makeQuery(table) {
    const state = {
      filters: [],
      orderBy: null,
      limitVal: null,
      singleMode: null,
      action: 'select',
      payload: null,
      upsertOpts: null
    };

    const builder = {
      select() { return builder; },
      eq(col, val) { state.filters.push({ op: 'eq', col, val }); return builder; },
      gte(col, val) { state.filters.push({ op: 'gte', col, val }); return builder; },
      lte(col, val) { state.filters.push({ op: 'lte', col, val }); return builder; },
      in(col, vals) { state.filters.push({ op: 'in', col, vals }); return builder; },
      order(col, opts = {}) { state.orderBy = { col, ascending: opts.ascending !== false }; return builder; },
      limit(n) { state.limitVal = n; return builder; },
      single() { state.singleMode = 'single'; return builder; },
      maybeSingle() { state.singleMode = 'maybeSingle'; return builder; },
      insert(rows) { state.action = 'insert'; state.payload = Array.isArray(rows) ? rows : [rows]; return builder; },
      update(obj) { state.action = 'update'; state.payload = obj; return builder; },
      upsert(rows, opts) { state.action = 'upsert'; state.payload = Array.isArray(rows) ? rows : [rows]; state.upsertOpts = opts || {}; return builder; },
      delete() { state.action = 'delete'; return builder; },
      then(resolve, reject) {
        try { resolve(execute()); } catch (e) { if (reject) reject(e); else resolve({ data: null, error: e }); }
      }
    };

    function matches(row) {
      for (const f of state.filters) {
        const rv = row[f.col];
        if (f.op === 'eq' && rv !== f.val) return false;
        if (f.op === 'in' && !f.vals.includes(rv)) return false;
        if (f.op === 'gte' && (!rv || new Date(rv).getTime() < new Date(f.val).getTime())) return false;
        if (f.op === 'lte' && (!rv || new Date(rv).getTime() > new Date(f.val).getTime())) return false;
      }
      return true;
    }

    function execute() {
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
          return { data: updated[0] || null, error: null };
        }
        return { data: updated, error: null };
      }

      if (state.action === 'upsert') {
        const keys = String(state.upsertOpts.onConflict || 'id').split(',').map((k) => k.trim());
        const out = [];
        for (const r of state.payload) {
          const idx = rows.findIndex((ex) => keys.every((k) => ex[k] !== undefined && ex[k] === r[k]));
          if (idx !== -1) {
            rows[idx] = { ...rows[idx], ...r };
            out.push({ ...rows[idx] });
          } else {
            const newRow = { id: r.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...r };
            rows.push(newRow);
            out.push({ ...newRow });
          }
        }
        if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
          return { data: out[0] || null, error: null };
        }
        return { data: out, error: null };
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

      let filtered = rows.filter(matches).map((r) => ({ ...r }));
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
        if (!filtered.length) return { data: null, error: { message: 'Not found' } };
        return { data: filtered[0], error: null };
      }
      if (state.singleMode === 'maybeSingle') return { data: filtered[0] || null, error: null };
      return { data: filtered, error: null };
    }

    return builder;
  }

  return {
    db,
    client: {
      from: (table) => makeQuery(table),
      rpc: async () => ({ data: null, error: { message: 'RPC not mocked; use safe fallback' } })
    }
  };
}

function requestRaw(baseUrl, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        if ((res.headers['content-type'] || '').includes('application/json')) {
          try { json = JSON.parse(buf.toString('utf8')); } catch (e) {}
        }
        resolve({ status: res.statusCode, headers: res.headers, buffer: buf, text: buf.toString('utf8'), json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  console.log('\n================================================================');
  console.log('  WIMB MULTI-INSTITUTION AI, EXPORT & ISOLATION TEST SUITE      ');
  console.log('================================================================\n');

  const { db, client } = createMockSupabase();
  setSupabaseClient(client);

  const INST_A = 'aaaa1111-1111-4111-8111-111111111111';
  const INST_B = 'bbbb2222-2222-4222-8222-222222222222';
  const ADMIN_A_ID = 'aaaa0001-0000-4000-8000-000000000001';
  const ADMIN_B_ID = 'bbbb0001-0000-4000-8000-000000000001';
  const SUPER_ID = 'ffff0001-0000-4000-8000-000000000001';

  db.institutions.push(
    { id: INST_A, institution_name: 'Providence College of Engineering', institution_code: 'PCE-001', status: 'active' },
    { id: INST_B, institution_name: 'College B Institute', institution_code: 'COLB-001', status: 'active' }
  );
  db.admins.push(
    { id: ADMIN_A_ID, username: 'adminA', institution_id: INST_A, token_version: 1, role_scope: 'admin' },
    { id: ADMIN_B_ID, username: 'adminB', institution_id: INST_B, token_version: 1, role_scope: 'admin' }
  );
  db.platform_admins.push(
    { id: SUPER_ID, username: 'superdev', role: 'super_admin', status: 'active' }
  );
  db.buses.push(
    { id: 'Bus-A1', institution_id: INST_A },
    { id: 'Bus-B1', institution_id: INST_B }
  );

  // Seed trips: A has 1 active + 2 completed (insufficient for AI); B has 25 completed (ready for AI)
  const TRIP_A_ACTIVE = 'ta-active-0000-4000-8000-000000000001';
  const TRIP_A_DONE1 = 'ta-done01-0000-4000-8000-000000000001';
  const TRIP_A_DONE2 = 'ta-done02-0000-4000-8000-000000000002';
  const now = Date.now();

  db.trips.push(
    { id: TRIP_A_ACTIVE, institution_id: INST_A, bus_id: 'Bus-A1', trip_type: 'morning', status: 'active', started_at: new Date(now - 600000).toISOString() },
    { id: TRIP_A_DONE1, institution_id: INST_A, bus_id: 'Bus-A1', trip_type: 'morning', status: 'completed', started_at: new Date(now - 86400000).toISOString(), completed_at: new Date(now - 84600000).toISOString() },
    { id: TRIP_A_DONE2, institution_id: INST_A, bus_id: 'Bus-A1', trip_type: 'evening', status: 'completed', started_at: new Date(now - 172800000).toISOString(), completed_at: new Date(now - 171000000).toISOString() }
  );
  db.trip_analytics.push(
    { id: 'ana-a1', institution_id: INST_A, trip_id: TRIP_A_DONE1, bus_id: 'Bus-A1', trip_type: 'morning', duration_seconds: 1800, distance_m: 12000, avg_speed_kmh: 24, anomaly_count: 1, deviation_count: 0, started_at: new Date(now - 86400000).toISOString() },
    { id: 'ana-a2', institution_id: INST_A, trip_id: TRIP_A_DONE2, bus_id: 'Bus-A1', trip_type: 'evening', duration_seconds: 1800, distance_m: 11500, avg_speed_kmh: 23, anomaly_count: 0, deviation_count: 1, started_at: new Date(now - 172800000).toISOString() }
  );
  db.gps_tracking_history.push(
    { id: 1, institution_id: INST_A, trip_id: TRIP_A_ACTIVE, bus_id: 'Bus-A1', latitude: 9.28, longitude: 76.61, speed_kmh: 20, accuracy_m: 6, is_reliable: true, recorded_at: new Date(now - 120000).toISOString() },
    { id: 2, institution_id: INST_A, trip_id: TRIP_A_DONE1, bus_id: 'Bus-A1', latitude: 9.25, longitude: 76.60, speed_kmh: 25, accuracy_m: 8, is_reliable: true, recorded_at: new Date(now - 85000000).toISOString() },
    { id: 3, institution_id: INST_A, trip_id: TRIP_A_DONE2, bus_id: 'Bus-A1', latitude: 9.26, longitude: 76.61, speed_kmh: 150, accuracy_m: 70, is_reliable: false, is_anomaly: true, recorded_at: new Date(now - 172000000).toISOString() },
    { id: 4, institution_id: INST_B, trip_id: 'tb-done01', bus_id: 'Bus-B1', latitude: 10.10, longitude: 76.40, speed_kmh: 35, accuracy_m: 5, is_reliable: true, recorded_at: new Date(now - 85000000).toISOString() }
  );
  db.stop_arrivals.push(
    { id: 'sa-a1', institution_id: INST_A, trip_id: TRIP_A_DONE1, stop_name: 'Main Gate A', stop_index: 0, arrived_at: new Date(now - 85000000).toISOString() },
    { id: 'sa-b1', institution_id: INST_B, trip_id: 'tb-done01', stop_name: 'Secret Gate B', stop_index: 0, arrived_at: new Date(now - 85000000).toISOString() }
  );

  for (let i = 1; i <= 25; i++) {
    const tId = `tb-done-${i}`;
    db.trips.push({ id: tId, institution_id: INST_B, bus_id: 'Bus-B1', trip_type: i % 2 === 0 ? 'evening' : 'morning', status: 'completed', started_at: new Date(now - i * 86400000).toISOString(), completed_at: new Date(now - i * 86400000 + 1800000).toISOString() });
    db.trip_analytics.push({ id: `ana-b-${i}`, institution_id: INST_B, trip_id: tId, bus_id: 'Bus-B1', trip_type: i % 2 === 0 ? 'evening' : 'morning', duration_seconds: 1500, distance_m: 15000, avg_speed_kmh: 36, anomaly_count: 0, deviation_count: 0, started_at: new Date(now - i * 86400000).toISOString() });
  }

  const tokenAdminA = jwt.sign({ user_id: ADMIN_A_ID, username: 'adminA', role: 'admin', institution_id: INST_A, token_version: 1 }, process.env.JWT_SECRET);
  const tokenAdminB = jwt.sign({ user_id: ADMIN_B_ID, username: 'adminB', role: 'admin', institution_id: INST_B, token_version: 1 }, process.env.JWT_SECRET);
  const tokenSuper = jwt.sign({ user_id: SUPER_ID, username: 'superdev', role: 'super_admin' }, process.env.JWT_SECRET);
  const authA = { Authorization: `Bearer ${tokenAdminA}` };
  const authB = { Authorization: `Bearer ${tokenAdminB}` };
  const authSuper = { Authorization: `Bearer ${tokenSuper}` };

  const server = app.listen(0);
  const serverUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await runTest('AI.1: Migration SQL is additive-only with institution_id, composite FK & Super Admin-only AI RLS', async () => {
      const sql = fs.readFileSync(path.resolve(__dirname, '../../supabase/migrations/20261226_01_multi_institution_ai_platform.sql'), 'utf8');
      for (const tbl of ['routes', 'route_stops', 'gps_tracking_history', 'trip_analytics', 'ai_models', 'ai_predictions', 'data_export_logs', 'data_deletion_logs', 'institution_subscriptions']) {
        assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `Missing table ${tbl}`);
      }
      const aiBlockMatch = sql.match(/v_ai_tables\s+TEXT\[\]\s*:=\s*ARRAY\[([\s\S]*?)\];/);
      assert.ok(aiBlockMatch, 'Missing v_ai_tables RLS declaration');
      for (const tbl of ['gps_tracking_history', 'trip_analytics', 'ai_models', 'ai_predictions', 'data_export_logs', 'data_deletion_logs']) {
        assert.ok(aiBlockMatch[1].includes(`'${tbl}'`), `Table ${tbl} missing from v_ai_tables`);
      }
      assert.ok(sql.includes("v_tbl || '_superadmin_only'"), 'Missing _superadmin_only policy template');
      assert.ok(sql.includes('USING (public.jwt_is_super_admin()) WITH CHECK (public.jwt_is_super_admin())'), 'Missing jwt_is_super_admin() RLS guard');
      assert.ok(sql.includes('FOREIGN KEY (institution_id, route_id) REFERENCES public.routes(institution_id, id)'));
      assert.ok(sql.includes('safe_archive_delete_institution_gps'));
      assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
    });

    let routeAId = null;
    await runTest('AI.2: Routes & Route Stops CRUD enforces strict cross-institution isolation', async () => {
      const rA = await requestRaw(serverUrl, 'POST', '/api/admin/routes', {
        route_name: 'North Campus A', bus_id: 'Bus-A1', route_code: 'RA1', institution_id: INST_B // spoofed!
      }, authA);
      assert.strictEqual(rA.status, 200);
      assert.strictEqual(rA.json.route.institution_id, INST_A, 'Must derive institution_id from JWT, never client body');
      routeAId = rA.json.route.id;

      const sA = await requestRaw(serverUrl, 'POST', `/api/admin/routes/${routeAId}/stops`, {
        stop_name: 'Stop Alpha', stop_order: 1, latitude: 9.29, longitude: 76.61
      }, authA);
      assert.strictEqual(sA.status, 200);

      // Admin B must be blocked from adding a stop to or deleting Institution A's route
      const crossStop = await requestRaw(serverUrl, 'POST', `/api/admin/routes/${routeAId}/stops`, {
        stop_name: 'Intruder Stop', stop_order: 2, latitude: 10.1, longitude: 76.4
      }, authB);
      assert.strictEqual(crossStop.status, 403);

      const crossDel = await requestRaw(serverUrl, 'DELETE', `/api/admin/routes/${routeAId}`, null, authB);
      assert.strictEqual(crossDel.status, 403);
    });

    await runTest('AI.3: College Admins are strictly blocked from ALL Data & AI endpoints (Super Admin only)', async () => {
      const blockedChecks = [
        ['GET', `/api/platform/institutions/${INST_A}/data/summary`],
        ['GET', `/api/platform/institutions/${INST_A}/data/export-zip`],
        ['POST', `/api/platform/institutions/${INST_A}/data/gps/delete`],
        ['POST', `/api/platform/institutions/${INST_A}/ai/train`],
        ['GET', `/api/platform/institutions/${INST_A}/ai/reports`]
      ];
      for (const [method, endpoint] of blockedChecks) {
        const res = await requestRaw(serverUrl, method, endpoint, method === 'POST' ? {} : null, authA);
        assert.ok([401, 403].includes(res.status), `College Admin must be blocked on ${method} ${endpoint}, got ${res.status}`);
      }

      // Old /api/admin/data/* & /api/admin/ai/* routes must no longer exist
      const oldExport = await requestRaw(serverUrl, 'GET', '/api/admin/data/export-zip', null, authA);
      const oldTrain = await requestRaw(serverUrl, 'POST', '/api/admin/ai/train', {}, authA);
      assert.strictEqual(oldExport.status, 404, 'Legacy College Admin export route must be removed');
      assert.strictEqual(oldTrain.status, 404, 'Legacy College Admin AI train route must be removed');
    });

    let exportLogIdA = null;
    let exportLogIdB = null;
    const exportPass = 'WimbMandatoryKey!2026';
    const authSuperEnc = { ...authSuper, 'X-Export-Passphrase': exportPass };
    await runTest('AI.4: Plaintext exports are blocked; encrypted CSV, XLSX & ZIP stay strictly single-institution', async () => {
      // Unencrypted or bypass attempt must be strictly rejected
      const noPassZip = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export-zip`, null, authSuper);
      assert.strictEqual(noPassZip.status, 400, 'Plaintext ZIP export must be rejected');
      const bypassZip = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export-zip?encrypted=0`, null, authSuper);
      assert.strictEqual(bypassZip.status, 400, 'Query param encrypted=0 must NOT bypass mandatory encryption');
      const noPassCsv = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export/trips?format=csv`, null, authSuper);
      assert.strictEqual(noPassCsv.status, 400, 'Plaintext CSV export must be rejected');

      const csvRes = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export/stop_arrivals?format=csv`, null, authSuperEnc);
      assert.strictEqual(csvRes.status, 200);
      assert.strictEqual(csvRes.headers['x-export-encrypted'], 'AES-256-GCM');
      assert.ok((csvRes.headers['content-disposition'] || '').includes('.csv.enc'));
      const csvPlain = decryptBufferAes256Gcm(csvRes.buffer, exportPass).toString('utf8');
      assert.ok(csvPlain.includes('Main Gate A'));
      assert.ok(!csvPlain.includes('Secret Gate B'), 'Must NEVER leak College B rows into College A CSV');

      const xlsxRes = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export/trips?format=xlsx`, null, authSuperEnc);
      assert.strictEqual(xlsxRes.status, 200);
      assert.strictEqual(xlsxRes.headers['x-export-encrypted'], 'AES-256-GCM');
      const xlsxFiles = parseZipBuffer(decryptBufferAes256Gcm(xlsxRes.buffer, exportPass));
      assert.ok(xlsxFiles['xl/worksheets/sheet1.xml'], 'XLSX must be a valid OOXML workbook');
      assert.ok(xlsxFiles['[Content_Types].xml']);

      const zipA = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export-zip`, null, authSuperEnc);
      assert.strictEqual(zipA.status, 200);
      assert.strictEqual(zipA.headers['x-export-encrypted'], 'AES-256-GCM');
      exportLogIdA = zipA.headers['x-export-log-id'];
      assert.ok(exportLogIdA, 'ZIP export must return X-Export-Log-Id');

      const entriesA = parseZipBuffer(decryptBufferAes256Gcm(zipA.buffer, exportPass));
      for (const fname of ['trips.csv', 'gps_tracking_history.csv', 'trip_analytics.csv', 'routes.csv', 'route_stops.csv', 'stop_arrivals.csv', 'dataset_manifest.json']) {
        assert.ok(entriesA[fname], `Missing ${fname} in AI ZIP`);
      }
      const manifestA = JSON.parse(entriesA['dataset_manifest.json'].toString('utf8'));
      assert.strictEqual(manifestA.institution_id, INST_A);
      assert.strictEqual(manifestA.institution_name, 'Providence College of Engineering');
      assert.strictEqual(manifestA.number_of_trips, 3);
      assert.strictEqual(manifestA.number_of_gps_records, 3);
      assert.ok(!entriesA['gps_tracking_history.csv'].toString('utf8').includes(INST_B), 'ZIP must contain zero College B GPS rows');

      const zipB = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_B}/data/export-zip`, null, authSuperEnc);
      assert.strictEqual(zipB.status, 200);
      exportLogIdB = zipB.headers['x-export-log-id'];
    });

    await runTest('AI.5: Ephemeral ECDH P-256 + AES-256-GCM auto-decrypts via browser Web Crypto API & blocks wrong key', async () => {
      const subtle = crypto.webcrypto.subtle;
      const clientKp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      const otherKp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      const spki = Buffer.from(await subtle.exportKey('spki', clientKp.publicKey)).toString('base64');

      // College Admin with a valid ECDH key must STILL be rejected
      const adminDenied = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export-zip`, null, {
        ...authA,
        'X-Client-Public-Key': spki
      });
      assert.ok([401, 403].includes(adminDenied.status));

      // Super Admin downloads with zero manual passphrase
      const e2eRes = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export-zip`, null, {
        ...authSuper,
        'X-Client-Public-Key': spki
      });
      assert.strictEqual(e2eRes.status, 200);
      assert.strictEqual(e2eRes.headers['x-export-encrypted'], 'ECDH-P256-AES-256-GCM');
      assert.ok(e2eRes.headers['x-server-public-key'], 'Must return ephemeral server public key');
      assert.strictEqual(e2eRes.buffer.slice(0, 8).toString('ascii'), 'WIMBE2E1');

      async function browserDecrypt(envelopeBuf, serverPubB64, privKey) {
        const salt = envelopeBuf.slice(8, 24);
        const iv = envelopeBuf.slice(24, 36);
        const ctWithTag = envelopeBuf.slice(36);
        const serverPub = await subtle.importKey('spki', Buffer.from(serverPubB64, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        const shared = await subtle.deriveBits({ name: 'ECDH', public: serverPub }, privKey, 256);
        const hkdfBase = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
        const aesKey = await subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt, info: Buffer.from('wimb-superadmin-export-e2e-v1', 'utf8') },
          hkdfBase,
          { name: 'AES-GCM', length: 256 },
          false,
          ['decrypt']
        );
        return Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ctWithTag));
      }

      // Wrong ephemeral private key must fail GCM tag verification
      let wrongKeyFailed = false;
      try {
        await browserDecrypt(e2eRes.buffer, e2eRes.headers['x-server-public-key'], otherKp.privateKey);
      } catch (e) {
        wrongKeyFailed = true;
      }
      assert.ok(wrongKeyFailed, 'Different ECDH private key must fail decryption');

      // Matching ephemeral private key auto-decrypts to a valid single-institution ZIP
      const plainZip = await browserDecrypt(e2eRes.buffer, e2eRes.headers['x-server-public-key'], clientKp.privateKey);
      const entries = parseZipBuffer(plainZip);
      const manifest = JSON.parse(entries['dataset_manifest.json'].toString('utf8'));
      assert.strictEqual(manifest.institution_id, INST_A);
      assert.strictEqual(manifest.encrypted, true);
      assert.strictEqual(manifest.encryption_alg, 'ECDH-P256-AES-256-GCM');
      assert.ok(!entries['gps_tracking_history.csv'].toString('utf8').includes(INST_B));

      // Also verify passphrase .enc backup mode still works via API
      const strongPass = 'WimbSuperStrong!2026';
      const encZip = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/data/export-zip`, null, {
        ...authSuper,
        'X-Export-Passphrase': strongPass
      });
      assert.strictEqual(encZip.status, 200);
      assert.strictEqual(encZip.headers['x-export-encrypted'], 'AES-256-GCM');
      assert.ok((encZip.headers['content-disposition'] || '').includes('.zip.enc'));
      assert.throws(() => decryptBufferAes256Gcm(encZip.buffer, 'WrongPassphrase!2026'));
      const passEntries = parseZipBuffer(decryptBufferAes256Gcm(encZip.buffer, strongPass));
      assert.strictEqual(JSON.parse(passEntries['dataset_manifest.json'].toString('utf8')).institution_id, INST_A);
    });

    await runTest('AI.6: Safe GPS deletion (Super Admin only) enforces own backup + confirmation & preserves summaries', async () => {
      // Missing confirmation text -> 400
      const noConfirm = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/data/gps/delete`, {
        export_log_id: exportLogIdA, confirm_text: 'wrong'
      }, authSuper);
      assert.strictEqual(noConfirm.status, 400);

      // Using College B's backup ID while deleting College A -> 403
      const crossBackup = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/data/gps/delete`, {
        export_log_id: exportLogIdB, confirm_text: 'DELETE GPS HISTORY'
      }, authSuper);
      assert.strictEqual(crossBackup.status, 403);

      // Valid backup-verified cleanup for College A
      const okDel = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/data/gps/delete`, {
        export_log_id: exportLogIdA, confirm_text: 'DELETE GPS HISTORY'
      }, authSuper);
      assert.strictEqual(okDel.status, 200);
      assert.strictEqual(okDel.json.deleted_gps_count, 2, 'Only 2 completed-trip GPS rows should be deleted');
      assert.strictEqual(okDel.json.preserved_trips_count, 3, 'All trip summaries must remain preserved');
      assert.strictEqual(okDel.json.preserved_analytics_count, 2, 'All trip analytics must remain preserved');
      assert.strictEqual(okDel.json.preserved_stop_arrivals_count, 1, 'All stop arrivals must remain preserved');

      // Active trip GPS & ALL College B GPS rows MUST still exist
      assert.ok(db.gps_tracking_history.some((g) => g.trip_id === TRIP_A_ACTIVE));
      assert.ok(db.gps_tracking_history.some((g) => g.institution_id === INST_B));
    });

    await runTest('AI.7: Institution AI training stays isolated (A uses fallback while B trains v1 model)', async () => {
      // Even though B has 25 trips, A only has 2 -> A MUST remain on conventional fallback
      const trainA = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/ai/train`, null, authSuper);
      assert.strictEqual(trainA.status, 200);
      assert.strictEqual(trainA.json.model.status, 'fallback_active');
      assert.strictEqual(trainA.json.model.training_samples, 2);
      assert.strictEqual(trainA.json.model.allow_global_sharing, false);

      const etaA = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/ai/predict/eta`, {
        bus_id: 'Bus-A1', distance_meters: 10000
      }, authSuper);
      assert.strictEqual(etaA.status, 200);
      assert.strictEqual(etaA.json.prediction.method, 'conventional_fallback');

      // B has 25 trips -> B trains its OWN isolated model
      const trainB = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_B}/ai/train`, null, authSuper);
      assert.strictEqual(trainB.status, 200);
      assert.strictEqual(trainB.json.model.status, 'ready');
      assert.strictEqual(trainB.json.model.training_samples, 25);
      assert.ok(trainB.json.model.model_identifier.includes('COLB001'));

      const etaB = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_B}/ai/predict/eta`, {
        bus_id: 'Bus-B1', distance_meters: 10000
      }, authSuper);
      assert.strictEqual(etaB.status, 200);
      assert.strictEqual(etaB.json.prediction.method, 'institution_model');

      // Delay, stop-arrivals & report work cleanly
      const delayA = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/ai/predict/delay`, {
        bus_id: 'Bus-A1', elapsed_minutes: 20, remaining_distance_meters: 12000, scheduled_duration_minutes: 40
      }, authSuper);
      assert.strictEqual(delayA.status, 200);
      assert.strictEqual(delayA.json.prediction.prediction_type, 'delay');

      const stopPredA = await requestRaw(serverUrl, 'POST', `/api/platform/institutions/${INST_A}/ai/predict/stop-arrivals`, {
        route_id: routeAId, current_lat: 9.28, current_lng: 76.60
      }, authSuper);
      assert.strictEqual(stopPredA.status, 200);
      assert.strictEqual(stopPredA.json.predictions.length, 1);

      const repA = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/ai/reports`, null, authSuper);
      assert.strictEqual(repA.status, 200);
      assert.strictEqual(repA.json.report.institution_id, INST_A);
      assert.strictEqual(repA.json.report.total_trips_analyzed, 2);
    });

    await runTest('AI.8: Central Platform Admin usage (no PII), subscriptions & system health work independently', async () => {
      // Institution admin must NOT access platform admin endpoints
      const forbidden = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_A}/usage`, null, authA);
      assert.ok([401, 403].includes(forbidden.status));

      const usage = await requestRaw(serverUrl, 'GET', `/api/platform/institutions/${INST_B}/usage`, null, authSuper);
      assert.strictEqual(usage.status, 200);
      assert.strictEqual(usage.json.usage.completed_trips, 25);
      assert.strictEqual(usage.json.students, undefined, 'Must not expose student PII');

      const sub = await requestRaw(serverUrl, 'PUT', `/api/platform/institutions/${INST_A}/subscription`, {
        plan_name: 'enterprise', status: 'active', max_buses: 50, ai_enabled: true, data_retention_days: 730
      }, authSuper);
      assert.strictEqual(sub.status, 200);
      assert.strictEqual(sub.json.subscription.plan_name, 'enterprise');
      assert.strictEqual(sub.json.subscription.max_buses, 50);

      const health = await requestRaw(serverUrl, 'GET', '/api/platform/system-health', null, authSuper);
      assert.strictEqual(health.status, 200);
      assert.strictEqual(health.json.status, 'healthy');
      assert.strictEqual(health.json.institutions_total, 2);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\n================================================================');
  console.log(`TOTAL MULTI-INSTITUTION AI TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
  process.exit(0);
})();
