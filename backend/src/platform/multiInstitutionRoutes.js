// backend/src/platform/multiInstitutionRoutes.js
// Modular Express routes for:
//   - Operational Routes & Route Stops CRUD (College Admin, institution-scoped)
//   - AI Training Data, CSV/Excel/ZIP Exports (optional AES-256-GCM encryption),
//     Safe Historical GPS Cleanup, AI Training, Predictions & Reports
//     ---> STRICTLY SUPER ADMIN ONLY (/api/platform/institutions/:id/...)
//   - Central Platform Admin Usage Stats, Subscriptions & System Health
//
// SECURITY INVARIANT:
//   - College Admins (role: 'admin') have NO access to AI datasets, exports,
//     training, predictions, or GPS cleanup endpoints.
//   - Every Super Admin dataset/AI operation targets ONE explicit :id UUID and
//     NEVER mixes records across institutions.
//   - Encrypted exports use AES-256-GCM with scrypt key derivation; passphrases
//     are read from X-Export-Passphrase header (never URL query strings) and
//     are never logged or stored.

const express = require('express');
const {
  DATASET_SCHEMA_VERSION,
  ENC_MIN_PASSPHRASE_LEN,
  sha256Hex,
  toCsv,
  toXlsxBuffer,
  createZipBuffer,
  buildDatasetManifest,
  encryptBufferAes256Gcm,
  encryptBufferEcdhP256
} = require('./exportUtils');
const {
  DEFAULT_MIN_TRAINING_SAMPLES,
  trainInstitutionEtaModel,
  predictEta,
  predictDelay,
  detectGpsAnomalies,
  predictStopArrivals,
  generateTransportReport
} = require('../ai/institutionAiService');

const DATASET_COLUMNS = {
  trips: [
    'id', 'institution_id', 'bus_id', 'driver_id', 'trip_type', 'status',
    'current_stop_index', 'started_at', 'completed_at', 'start_lat', 'start_lng',
    'start_accuracy', 'dest_name', 'dest_lat', 'dest_lng', 'route_provider',
    'route_status', 'route_total_m', 'route_progress_m', 'route_progress_fraction',
    'deviation_count', 'last_reliable_lat', 'last_reliable_lng', 'last_reliable_at'
  ],
  gps_tracking_history: [
    'id', 'institution_id', 'trip_id', 'bus_id', 'driver_id', 'route_id',
    'latitude', 'longitude', 'speed_kmh', 'accuracy_m', 'accuracy_tier',
    'heading_deg', 'client_seq', 'is_reliable', 'is_anomaly', 'anomaly_reason', 'recorded_at'
  ],
  trip_analytics: [
    'id', 'institution_id', 'trip_id', 'bus_id', 'route_id', 'driver_id',
    'trip_type', 'started_at', 'completed_at', 'duration_seconds', 'distance_m',
    'gps_points_count', 'reliable_points_count', 'anomaly_count', 'deviation_count',
    'avg_speed_kmh', 'max_speed_kmh', 'delay_minutes', 'stop_arrivals_count', 'updated_at'
  ],
  routes: [
    'id', 'institution_id', 'bus_id', 'route_code', 'route_name', 'trip_direction',
    'origin_name', 'origin_lat', 'origin_lng', 'destination_name', 'dest_lat',
    'dest_lng', 'distance_m', 'status', 'created_at', 'updated_at'
  ],
  route_stops: [
    'id', 'institution_id', 'route_id', 'stop_name', 'stop_order',
    'latitude', 'longitude', 'scheduled_time', 'geofence_radius_m', 'created_at'
  ],
  stop_arrivals: [
    'id', 'institution_id', 'trip_id', 'route_id', 'stop_id',
    'stop_name', 'stop_index', 'delay_minutes', 'arrived_at'
  ]
};

const DATE_COL_BY_DATASET = {
  trips: 'started_at',
  gps_tracking_history: 'recorded_at',
  trip_analytics: 'started_at',
  routes: 'created_at',
  route_stops: 'created_at',
  stop_arrivals: 'arrived_at'
};

function parseIsoOrNull(val) {
  if (!val) return null;
  const d = new Date(val);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function isUuid(val) {
  return typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

function resolveExportEncryption(req) {
  // Encryption in transit is ALWAYS mandatory (cannot be bypassed via query params):
  //   1) Ephemeral ECDH P-256 + AES-256-GCM via X-Client-Public-Key (auto-decrypted by verified Super Admin browser)
  //   2) Passphrase AES-256-GCM (.enc archive) via X-Export-Passphrase or AI_EXPORT_ENCRYPTION_KEY
  const clientPubKey = String(req.headers['x-client-public-key'] || '').trim();
  if (clientPubKey) {
    return { mode: 'ecdh', clientPubKey, error: null };
  }
  const headerPass = String(req.headers['x-export-passphrase'] || '').trim();
  const secret = headerPass || String(process.env.AI_EXPORT_ENCRYPTION_KEY || '').trim();
  if (secret.length >= ENC_MIN_PASSPHRASE_LEN) {
    return { mode: 'passphrase', passphrase: secret, error: null };
  }
  return {
    mode: null,
    error: `Encrypted transport required: provide X-Client-Public-Key (ECDH P-256) or X-Export-Passphrase (min ${ENC_MIN_PASSPHRASE_LEN} chars).`
  };
}

async function safeSelect(sb, table, cols, institutionId, { dateCol = null, dateFrom = null, dateTo = null, limit = 50000 } = {}) {
  try {
    let q = sb.from(table).select(cols).eq('institution_id', institutionId);
    if (dateCol && dateFrom) q = q.gte(dateCol, dateFrom);
    if (dateCol && dateTo) q = q.lte(dateCol, dateTo);
    if (dateCol) q = q.order(dateCol, { ascending: true });
    if (limit) q = q.limit(limit);
    const { data, error } = await q;
    if (error) return { rows: [], error };
    return { rows: Array.isArray(data) ? data.filter((r) => !r.institution_id || r.institution_id === institutionId) : [], error: null };
  } catch (err) {
    return { rows: [], error: err };
  }
}

async function getInstitutionOr404(sb, instId) {
  const { data, error } = await sb
    .from('institutions')
    .select('id, institution_name, institution_code, status')
    .eq('id', instId)
    .maybeSingle();
  if (error || !data) return null;
  return data;
}

function createMultiInstitutionRouter({ getSupabase, requireRole, requireSuperAdmin, logPlatformAudit }) {
  const router = express.Router();

  async function getActiveEtaModel(sb, instId) {
    try {
      const { data } = await sb
        .from('ai_models')
        .select('*')
        .eq('institution_id', instId)
        .eq('model_type', 'eta')
        .order('model_version', { ascending: false })
        .limit(5);
      if (!Array.isArray(data) || data.length === 0) return null;
      return data.find((m) => m.status === 'ready') || data[0];
    } catch (e) {
      return null;
    }
  }

  async function fetchDataset(sb, datasetName, instId, dateFrom, dateTo) {
    const cols = DATASET_COLUMNS[datasetName];
    if (!cols) throw new Error(`Unknown dataset: ${datasetName}`);
    const dateCol = DATE_COL_BY_DATASET[datasetName] || null;
    const { rows } = await safeSelect(sb, datasetName, cols.join(', '), instId, { dateCol, dateFrom, dateTo });
    return rows;
  }

  // ==========================================================================
  // 1. OPERATIONAL ROUTES & ROUTE STOPS CRUD (College Admin, institution-scoped)
  // ==========================================================================
  router.get('/api/admin/routes', requireRole(['admin']), async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.user.institution_id;
      const [routesRes, stopsRes] = await Promise.all([
        sb.from('routes').select('*').eq('institution_id', instId).order('route_name'),
        sb.from('route_stops').select('*').eq('institution_id', instId).order('stop_order')
      ]);
      if (routesRes.error) return res.status(503).json({ error: routesRes.error.message });
      const stopsByRoute = new Map();
      for (const s of (stopsRes.data || [])) {
        if (!stopsByRoute.has(s.route_id)) stopsByRoute.set(s.route_id, []);
        stopsByRoute.get(s.route_id).push(s);
      }
      const routes = (routesRes.data || []).map((r) => ({ ...r, stops: stopsByRoute.get(r.id) || [] }));
      res.json({ success: true, routes });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/admin/routes', requireRole(['admin']), async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.user.institution_id;
      const b = req.body || {};
      const routeName = String(b.route_name || '').trim();
      if (!routeName) return res.status(400).json({ error: 'route_name is required.' });

      if (b.bus_id) {
        const { data: busRow } = await sb.from('buses').select('id, institution_id').eq('id', b.bus_id).maybeSingle();
        if (busRow && busRow.institution_id && busRow.institution_id !== instId) {
          return res.status(403).json({ error: 'Forbidden: Bus belongs to another institution.' });
        }
      }

      const payload = {
        institution_id: instId,
        bus_id: b.bus_id ? String(b.bus_id).trim() : null,
        route_code: b.route_code ? String(b.route_code).trim() : null,
        route_name: routeName,
        trip_direction: ['morning', 'evening', 'bidirectional'].includes(b.trip_direction) ? b.trip_direction : 'morning',
        origin_name: b.origin_name ? String(b.origin_name).trim() : null,
        origin_lat: Number.isFinite(Number(b.origin_lat)) ? Number(b.origin_lat) : null,
        origin_lng: Number.isFinite(Number(b.origin_lng)) ? Number(b.origin_lng) : null,
        destination_name: b.destination_name ? String(b.destination_name).trim() : null,
        dest_lat: Number.isFinite(Number(b.dest_lat)) ? Number(b.dest_lat) : null,
        dest_lng: Number.isFinite(Number(b.dest_lng)) ? Number(b.dest_lng) : null,
        distance_m: Number.isFinite(Number(b.distance_m)) ? Number(b.distance_m) : null,
        geometry_json: Array.isArray(b.geometry_json) ? b.geometry_json : null,
        status: ['active', 'inactive', 'archived'].includes(b.status) ? b.status : 'active'
      };

      const { data, error } = await sb.from('routes').insert(payload).select().single();
      if (error) return res.status(500).json({ error: error.message });
      res.json({ success: true, route: data });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.delete('/api/admin/routes/:routeId', requireRole(['admin']), async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.user.institution_id;
      const { routeId } = req.params;
      const { data: existing } = await sb.from('routes').select('id, institution_id').eq('id', routeId).maybeSingle();
      if (!existing) return res.status(404).json({ error: 'Route not found.' });
      if (existing.institution_id !== instId) return res.status(403).json({ error: 'Forbidden: Cross-institution route delete rejected.' });

      const { error } = await sb.from('routes').delete().eq('id', routeId).eq('institution_id', instId);
      if (error) return res.status(500).json({ error: error.message });
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/admin/routes/:routeId/stops', requireRole(['admin']), async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.user.institution_id;
      const { routeId } = req.params;
      const { data: routeRow } = await sb.from('routes').select('id, institution_id').eq('id', routeId).maybeSingle();
      if (!routeRow) return res.status(404).json({ error: 'Route not found.' });
      if (routeRow.institution_id !== instId) return res.status(403).json({ error: 'Forbidden: Route belongs to another institution.' });

      const b = req.body || {};
      const lat = Number(b.latitude);
      const lng = Number(b.longitude);
      if (!b.stop_name || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return res.status(400).json({ error: 'Valid stop_name, latitude, and longitude are required.' });
      }

      const payload = {
        institution_id: instId,
        route_id: routeId,
        stop_name: String(b.stop_name).trim(),
        stop_order: Number.isInteger(Number(b.stop_order)) && Number(b.stop_order) >= 0 ? Number(b.stop_order) : 0,
        latitude: lat,
        longitude: lng,
        scheduled_time: b.scheduled_time ? String(b.scheduled_time).trim() : null,
        geofence_radius_m: Number(b.geofence_radius_m) > 0 ? Number(b.geofence_radius_m) : 60
      };

      const { data, error } = await sb.from('route_stops').insert(payload).select().single();
      if (error) return res.status(500).json({ error: error.message });
      res.json({ success: true, stop: data });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ==========================================================================
  // 2. SUPER ADMIN ONLY: DATA MANAGEMENT, ENCRYPTED EXPORTS & AI TRAINING
  //    (strictly per institution_id — zero cross-college mixing)
  // ==========================================================================
  router.get('/api/platform/institutions/:id/data/summary', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const dateFrom = parseIsoOrNull(req.query.date_from);
      const dateTo = parseIsoOrNull(req.query.date_to);

      const [trips, gps, analytics, routes, stops, arrivals, exportsRes, deletionsRes, activeModel] = await Promise.all([
        fetchDataset(sb, 'trips', instId, dateFrom, dateTo),
        fetchDataset(sb, 'gps_tracking_history', instId, dateFrom, dateTo),
        fetchDataset(sb, 'trip_analytics', instId, dateFrom, dateTo),
        fetchDataset(sb, 'routes', instId, null, null),
        fetchDataset(sb, 'route_stops', instId, null, null),
        fetchDataset(sb, 'stop_arrivals', instId, dateFrom, dateTo),
        sb.from('data_export_logs').select('*').eq('institution_id', instId).order('created_at', { ascending: false }).limit(10),
        sb.from('data_deletion_logs').select('*').eq('institution_id', instId).order('created_at', { ascending: false }).limit(10),
        getActiveEtaModel(sb, instId)
      ]);

      const activeTripIds = new Set(trips.filter((t) => t.status === 'active').map((t) => t.id));
      const eligibleDeleteGps = gps.filter((g) => !activeTripIds.has(g.trip_id)).length;

      res.json({
        success: true,
        institution_id: instId,
        institution_name: inst.institution_name,
        schema_version: DATASET_SCHEMA_VERSION,
        counts: {
          trips: trips.length,
          completed_trips: trips.filter((t) => t.status === 'completed').length,
          active_trips: activeTripIds.size,
          gps_tracking_history: gps.length,
          eligible_deletable_gps: eligibleDeleteGps,
          trip_analytics: analytics.length,
          routes: routes.length,
          route_stops: stops.length,
          stop_arrivals: arrivals.length
        },
        ai_readiness: {
          min_samples_required: DEFAULT_MIN_TRAINING_SAMPLES,
          available_samples: analytics.length,
          ready_for_training: analytics.length >= DEFAULT_MIN_TRAINING_SAMPLES,
          active_model: activeModel
        },
        recent_exports: exportsRes && Array.isArray(exportsRes.data) ? exportsRes.data : [],
        recent_deletions: deletionsRes && Array.isArray(deletionsRes.data) ? deletionsRes.data : []
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/platform/institutions/:id/data/export/:dataset', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const dataset = String(req.params.dataset || '').trim();
      const format = String(req.query.format || 'csv').toLowerCase();
      if (!DATASET_COLUMNS[dataset]) {
        return res.status(400).json({ error: `Unsupported dataset '${dataset}'.` });
      }
      if (!['csv', 'xlsx'].includes(format)) {
        return res.status(400).json({ error: "Format must be 'csv' or 'xlsx'." });
      }

      const encOpts = resolveExportEncryption(req);
      if (encOpts.error) return res.status(400).json({ error: encOpts.error });

      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const dateFrom = parseIsoOrNull(req.query.date_from);
      const dateTo = parseIsoOrNull(req.query.date_to);
      const rows = await fetchDataset(sb, dataset, instId, dateFrom, dateTo);
      const cols = DATASET_COLUMNS[dataset];

      const rawBuffer = format === 'xlsx'
        ? toXlsxBuffer(dataset, rows, cols)
        : Buffer.from(toCsv(rows, cols), 'utf8');

      let outBuffer;
      let encAlg;
      let serverPubHeader = null;
      let isEncFile = false;
      if (encOpts.mode === 'ecdh') {
        try {
          const e2e = encryptBufferEcdhP256(rawBuffer, encOpts.clientPubKey);
          outBuffer = e2e.envelope;
          encAlg = e2e.algorithm;
          serverPubHeader = e2e.serverPublicKeyBase64;
        } catch (e) {
          return res.status(400).json({ error: e.message });
        }
      } else {
        outBuffer = encryptBufferAes256Gcm(rawBuffer, encOpts.passphrase);
        encAlg = 'AES-256-GCM';
        isEncFile = true;
      }

      const checksum = sha256Hex(outBuffer);
      const datasetVersion = `v-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;

      let exportLogId = null;
      try {
        const { data: logRow } = await sb.from('data_export_logs').insert({
          institution_id: instId,
          exported_by: req.superAdmin?.username || 'super_admin',
          export_type: dataset,
          format,
          date_from: dateFrom,
          date_to: dateTo,
          row_counts_json: {
            [dataset]: rows.length,
            encrypted: true,
            encryption_alg: encAlg
          },
          checksum_sha256: checksum,
          dataset_version: datasetVersion,
          verified_for_delete: dataset === 'gps_tracking_history'
        }).select().single();
        exportLogId = logRow ? logRow.id : null;
      } catch (e) {}

      const slug = (inst.institution_code || instId.slice(0, 8)).toLowerCase().replace(/[^a-z0-9_-]/g, '');
      const filename = `${slug}_${dataset}.${format}${isEncFile ? '.enc' : ''}`;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Export-Checksum', checksum);
      res.setHeader('X-Export-Encrypted', encAlg);
      if (serverPubHeader) res.setHeader('X-Server-Public-Key', serverPubHeader);
      if (exportLogId) res.setHeader('X-Export-Log-Id', exportLogId);
      res.setHeader('Access-Control-Expose-Headers', 'X-Export-Log-Id, X-Export-Checksum, X-Export-Encrypted, X-Server-Public-Key, Content-Disposition');
      res.send(outBuffer);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/platform/institutions/:id/data/export-zip', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });

      const encOpts = resolveExportEncryption(req);
      if (encOpts.error) return res.status(400).json({ error: encOpts.error });

      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const dateFrom = parseIsoOrNull(req.query.date_from);
      const dateTo = parseIsoOrNull(req.query.date_to);

      const [trips, gps_tracking_history, trip_analytics, routes, route_stops, stop_arrivals] = await Promise.all([
        fetchDataset(sb, 'trips', instId, dateFrom, dateTo),
        fetchDataset(sb, 'gps_tracking_history', instId, dateFrom, dateTo),
        fetchDataset(sb, 'trip_analytics', instId, dateFrom, dateTo),
        fetchDataset(sb, 'routes', instId, null, null),
        fetchDataset(sb, 'route_stops', instId, null, null),
        fetchDataset(sb, 'stop_arrivals', instId, dateFrom, dateTo)
      ]);

      const datasets = { trips, gps_tracking_history, trip_analytics, routes, route_stops, stop_arrivals };
      const datasetVersion = `v-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
      const manifest = buildDatasetManifest({ institution: inst, dateFrom, dateTo, datasets, datasetVersion });
      const encAlg = encOpts.mode === 'ecdh' ? 'ECDH-P256-AES-256-GCM' : 'AES-256-GCM';
      manifest.encrypted = true;
      manifest.encryption_alg = encAlg;

      const rawZip = createZipBuffer([
        { name: 'trips.csv', content: toCsv(trips, DATASET_COLUMNS.trips) },
        { name: 'gps_tracking_history.csv', content: toCsv(gps_tracking_history, DATASET_COLUMNS.gps_tracking_history) },
        { name: 'trip_analytics.csv', content: toCsv(trip_analytics, DATASET_COLUMNS.trip_analytics) },
        { name: 'routes.csv', content: toCsv(routes, DATASET_COLUMNS.routes) },
        { name: 'route_stops.csv', content: toCsv(route_stops, DATASET_COLUMNS.route_stops) },
        { name: 'stop_arrivals.csv', content: toCsv(stop_arrivals, DATASET_COLUMNS.stop_arrivals) },
        { name: 'dataset_manifest.json', content: JSON.stringify(manifest, null, 2) }
      ]);

      let outBuf;
      let serverPubHeader = null;
      let isEncFile = false;
      if (encOpts.mode === 'ecdh') {
        try {
          const e2e = encryptBufferEcdhP256(rawZip, encOpts.clientPubKey);
          outBuf = e2e.envelope;
          serverPubHeader = e2e.serverPublicKeyBase64;
        } catch (e) {
          return res.status(400).json({ error: e.message });
        }
      } else {
        outBuf = encryptBufferAes256Gcm(rawZip, encOpts.passphrase);
        isEncFile = true;
      }

      const checksum = sha256Hex(outBuf);
      let exportLogId = null;
      try {
        const { data: logRow } = await sb.from('data_export_logs').insert({
          institution_id: instId,
          exported_by: req.superAdmin?.username || 'super_admin',
          export_type: 'full_dataset_zip',
          format: 'zip',
          date_from: dateFrom,
          date_to: dateTo,
          row_counts_json: {
            ...manifest.counts,
            encrypted: true,
            encryption_alg: encAlg
          },
          checksum_sha256: checksum,
          dataset_version: datasetVersion,
          verified_for_delete: true
        }).select().single();
        exportLogId = logRow ? logRow.id : null;
      } catch (e) {}

      if (typeof logPlatformAudit === 'function') {
        await logPlatformAudit(req.superAdmin?.username || 'super_admin', 'super_admin', 'AI_DATASET_ZIP_EXPORTED', instId, {
          export_log_id: exportLogId,
          encrypted: true,
          encryption_alg: encAlg,
          counts: manifest.counts
        }, req);
      }

      const slug = (inst.institution_code || instId.slice(0, 8)).toLowerCase().replace(/[^a-z0-9_-]/g, '');
      const filename = `${slug}_ai_training_dataset.zip${isEncFile ? '.enc' : ''}`;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Export-Checksum', checksum);
      res.setHeader('X-Export-Encrypted', encAlg);
      if (serverPubHeader) res.setHeader('X-Server-Public-Key', serverPubHeader);
      if (exportLogId) res.setHeader('X-Export-Log-Id', exportLogId);
      res.setHeader('Access-Control-Expose-Headers', 'X-Export-Log-Id, X-Export-Checksum, X-Export-Encrypted, X-Server-Public-Key, Content-Disposition');
      res.send(outBuf);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Safe backup-verified historical GPS deletion (Super Admin only)
  router.post('/api/platform/institutions/:id/data/gps/delete', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const { export_log_id, confirm_text, date_from, date_to } = req.body || {};

      if (confirm_text !== 'DELETE GPS HISTORY') {
        return res.status(400).json({ error: 'Explicit confirmation required: set confirm_text to "DELETE GPS HISTORY".' });
      }
      if (!export_log_id) {
        return res.status(400).json({ error: 'A verified export_log_id backup is required before deleting GPS history.' });
      }

      const { data: expRow, error: expErr } = await sb
        .from('data_export_logs')
        .select('*')
        .eq('id', export_log_id)
        .eq('institution_id', instId)
        .maybeSingle();

      if (expErr || !expRow || !expRow.verified_for_delete || !['full_dataset_zip', 'gps_tracking_history'].includes(expRow.export_type)) {
        return res.status(403).json({ error: 'Forbidden: Verified GPS/ZIP backup log not found for this institution.' });
      }

      const dFrom = parseIsoOrNull(date_from);
      const dTo = parseIsoOrNull(date_to);
      const actor = req.superAdmin?.username || 'super_admin';

      let summary = null;
      let usedRpc = false;
      try {
        if (typeof sb.rpc === 'function') {
          const { data: rpcData, error: rpcErr } = await sb.rpc('safe_archive_delete_institution_gps', {
            p_institution_id: instId,
            p_admin_username: actor,
            p_export_log_id: export_log_id,
            p_date_from: dFrom,
            p_date_to: dTo
          });
          if (!rpcErr && rpcData) {
            summary = rpcData;
            usedRpc = true;
          }
        }
      } catch (e) {}

      if (!usedRpc) {
        const [tripsRes, gpsRes, analyticsRes, arrivalsRes] = await Promise.all([
          sb.from('trips').select('id, status, institution_id').eq('institution_id', instId),
          sb.from('gps_tracking_history').select('id, trip_id, recorded_at, institution_id').eq('institution_id', instId),
          sb.from('trip_analytics').select('id, institution_id').eq('institution_id', instId),
          sb.from('stop_arrivals').select('id, institution_id').eq('institution_id', instId)
        ]);

        const activeTripIds = new Set((tripsRes.data || []).filter((t) => t.status === 'active').map((t) => t.id));
        const toDeleteIds = (gpsRes.data || [])
          .filter((g) => g.institution_id === instId)
          .filter((g) => !activeTripIds.has(g.trip_id))
          .filter((g) => !dFrom || new Date(g.recorded_at) >= new Date(dFrom))
          .filter((g) => !dTo || new Date(g.recorded_at) <= new Date(dTo))
          .map((g) => g.id);

        if (toDeleteIds.length > 0) {
          await sb.from('gps_tracking_history')
            .delete()
            .eq('institution_id', instId)
            .in('id', toDeleteIds);
        }

        const preservedTripsCount = (tripsRes.data || []).length;
        const preservedAnalyticsCount = (analyticsRes.data || []).length;
        const preservedStopArrivalsCount = (arrivalsRes.data || []).length;

        const { data: delLog } = await sb.from('data_deletion_logs').insert({
          institution_id: instId,
          deleted_by: actor,
          export_log_id,
          date_from: dFrom,
          date_to: dTo,
          deleted_gps_count: toDeleteIds.length,
          preserved_trips_count: preservedTripsCount,
          preserved_analytics_count: preservedAnalyticsCount,
          preserved_stop_arrivals_count: preservedStopArrivalsCount,
          status: 'completed',
          notes: 'Super Admin backup-verified safe historical GPS cleanup'
        }).select().single();

        summary = {
          deletion_log_id: delLog ? delLog.id : null,
          deleted_gps_count: toDeleteIds.length,
          preserved_trips_count: preservedTripsCount,
          preserved_analytics_count: preservedAnalyticsCount,
          preserved_stop_arrivals_count: preservedStopArrivalsCount
        };
      }

      if (typeof logPlatformAudit === 'function') {
        await logPlatformAudit(actor, 'super_admin', 'HISTORICAL_GPS_DELETED', instId, summary, req);
      }

      res.json({ success: true, ...summary });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Institution-specific AI status, training, predictions & reports (Super Admin only)
  router.get('/api/platform/institutions/:id/ai/status', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const [modelsRes, analyticsRes] = await Promise.all([
        sb.from('ai_models').select('*').eq('institution_id', instId).order('model_version', { ascending: false }).limit(20),
        sb.from('trip_analytics').select('id').eq('institution_id', instId)
      ]);
      const models = Array.isArray(modelsRes.data) ? modelsRes.data : [];
      const activeModel = models.find((m) => m.model_type === 'eta' && m.status === 'ready') || models[0] || null;
      const sampleCount = Array.isArray(analyticsRes.data) ? analyticsRes.data.length : 0;

      res.json({
        success: true,
        institution_id: instId,
        isolation_mode: 'strict_single_institution',
        allow_global_sharing: false,
        training_samples: sampleCount,
        min_samples_required: DEFAULT_MIN_TRAINING_SAMPLES,
        active_model: activeModel,
        models
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/platform/institutions/:id/ai/train', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const [analyticsRes, existingModelsRes] = await Promise.all([
        sb.from('trip_analytics').select('*').eq('institution_id', instId),
        sb.from('ai_models').select('*').eq('institution_id', instId).eq('model_type', 'eta')
      ]);

      const modelRecord = trainInstitutionEtaModel({
        institution: inst,
        analyticsRows: analyticsRes.data || [],
        existingModels: existingModelsRes.data || [],
        minSamples: DEFAULT_MIN_TRAINING_SAMPLES
      });

      const { data: savedModel, error } = await sb.from('ai_models').insert(modelRecord).select().single();
      if (error) return res.status(500).json({ error: error.message });

      if (typeof logPlatformAudit === 'function') {
        await logPlatformAudit(req.superAdmin?.username || 'super_admin', 'super_admin', 'INSTITUTION_AI_MODEL_TRAINED', instId, {
          model_identifier: savedModel.model_identifier,
          status: savedModel.status,
          training_samples: savedModel.training_samples
        }, req);
      }

      res.json({ success: true, model: savedModel });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/platform/institutions/:id/ai/predict/eta', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const { bus_id, route_id, trip_type, distance_meters, current_speed_kmh } = req.body || {};
      const model = await getActiveEtaModel(sb, instId);
      const pred = predictEta({
        institutionId: instId,
        institutionCode: inst.institution_code,
        model,
        busId: bus_id || null,
        routeId: route_id || null,
        tripType: trip_type || 'morning',
        distanceMeters: Number(distance_meters) || 0,
        currentSpeedKmh: current_speed_kmh
      });

      const { data: saved } = await sb.from('ai_predictions').insert(pred).select().single();
      res.json({ success: true, prediction: saved || pred });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/platform/institutions/:id/ai/predict/delay', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const { bus_id, route_id, trip_id, elapsed_minutes, remaining_distance_meters, scheduled_duration_minutes } = req.body || {};
      const model = await getActiveEtaModel(sb, instId);
      const pred = predictDelay({
        institutionId: instId,
        institutionCode: inst.institution_code,
        model,
        busId: bus_id || null,
        routeId: route_id || null,
        tripId: trip_id || null,
        elapsedMinutes: elapsed_minutes,
        remainingDistanceMeters: remaining_distance_meters,
        scheduledDurationMinutes: scheduled_duration_minutes
      });

      const { data: saved } = await sb.from('ai_predictions').insert(pred).select().single();
      res.json({ success: true, prediction: saved || pred });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/platform/institutions/:id/ai/predict/stop-arrivals', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const { route_id, bus_id, current_lat, current_lng, current_speed_kmh } = req.body || {};
      if (!route_id) return res.status(400).json({ error: 'route_id is required.' });

      const { data: routeRow } = await sb.from('routes').select('*').eq('id', route_id).maybeSingle();
      if (!routeRow || routeRow.institution_id !== instId) {
        return res.status(403).json({ error: 'Forbidden: Route not found for this institution.' });
      }
      const { data: stops } = await sb.from('route_stops').select('*').eq('institution_id', instId).eq('route_id', route_id).order('stop_order');
      const model = await getActiveEtaModel(sb, instId);
      const stopPredictions = predictStopArrivals({
        institutionId: instId,
        institutionCode: inst.institution_code,
        model,
        busId: bus_id || routeRow.bus_id,
        routeId: route_id,
        currentLat: current_lat,
        currentLng: current_lng,
        stops: stops || [],
        currentSpeedKmh: current_speed_kmh
      });

      res.json({ success: true, route_id, predictions: stopPredictions });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/platform/institutions/:id/ai/analyze-gps', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const { trip_id } = req.body || {};
      let q = sb.from('gps_tracking_history').select('*').eq('institution_id', instId);
      if (trip_id) q = q.eq('trip_id', trip_id);
      const { data: pts } = await q.order('recorded_at', { ascending: true }).limit(5000);
      const anomalies = detectGpsAnomalies(pts || []);
      res.json({ success: true, analyzed_points: (pts || []).length, anomaly_count: anomalies.length, anomalies: anomalies.slice(0, 100) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/platform/institutions/:id/ai/reports', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const inst = await getInstitutionOr404(sb, instId);
      if (!inst) return res.status(404).json({ error: 'Institution not found.' });

      const [analyticsRes, routesRes, activeModel] = await Promise.all([
        sb.from('trip_analytics').select('*').eq('institution_id', instId),
        sb.from('routes').select('id, institution_id, route_name').eq('institution_id', instId),
        getActiveEtaModel(sb, instId)
      ]);
      const report = generateTransportReport({
        institution: inst,
        analyticsRows: analyticsRes.data || [],
        routes: routesRes.data || [],
        activeModel
      });

      try {
        await sb.from('ai_predictions').insert({
          institution_id: instId,
          model_id: activeModel ? activeModel.id || null : null,
          model_identifier: activeModel ? activeModel.model_identifier : `wimb-${inst.institution_code || 'INST'}-report`,
          model_version: activeModel ? activeModel.model_version : 0,
          prediction_type: 'report',
          method: activeModel && activeModel.status === 'ready' ? 'institution_model' : 'conventional_fallback',
          confidence: null,
          predicted_value_json: report
        });
      } catch (e) {}

      res.json({ success: true, report });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/platform/institutions/:id/ai/predictions', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const instId = req.params.id;
      if (!isUuid(instId)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const { data, error } = await sb
        .from('ai_predictions')
        .select('*')
        .eq('institution_id', instId)
        .order('created_at', { ascending: false })
        .limit(50);
      if (error) return res.status(503).json({ error: error.message });
      res.json({ success: true, predictions: data || [] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ==========================================================================
  // 3. CENTRAL PLATFORM ADMIN (USAGE, SUBSCRIPTIONS & SYSTEM HEALTH — NO PII)
  // ==========================================================================
  router.get('/api/platform/institutions/:id/usage', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const { id } = req.params;
      if (!isUuid(id)) return res.status(400).json({ error: 'Invalid institution ID.' });

      const [buses, routes, trips, gps, models] = await Promise.all([
        sb.from('buses').select('id').eq('institution_id', id),
        sb.from('routes').select('id').eq('institution_id', id),
        sb.from('trips').select('id, status').eq('institution_id', id),
        sb.from('gps_tracking_history').select('id').eq('institution_id', id),
        sb.from('ai_models').select('model_identifier, model_version, status, training_samples').eq('institution_id', id).order('model_version', { ascending: false }).limit(5)
      ]);

      const tripRows = trips.data || [];
      res.json({
        success: true,
        institution_id: id,
        usage: {
          buses_count: (buses.data || []).length,
          routes_count: (routes.data || []).length,
          total_trips: tripRows.length,
          active_trips: tripRows.filter((t) => t.status === 'active').length,
          completed_trips: tripRows.filter((t) => t.status === 'completed').length,
          gps_history_records: (gps.data || []).length,
          ai_models: models.data || []
        },
        privacy_notice: 'Aggregate usage metrics only — sensitive student and driver records are excluded.'
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/platform/institutions/:id/subscription', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const { id } = req.params;
      if (!isUuid(id)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const { data } = await sb.from('institution_subscriptions').select('*').eq('institution_id', id).maybeSingle();
      res.json({ success: true, subscription: data || { institution_id: id, plan_name: 'standard', status: 'active', max_buses: 25, ai_enabled: true, data_retention_days: 365 } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.put('/api/platform/institutions/:id/subscription', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const { id } = req.params;
      if (!isUuid(id)) return res.status(400).json({ error: 'Invalid institution ID.' });
      const b = req.body || {};
      const payload = {
        institution_id: id,
        plan_name: ['starter', 'standard', 'enterprise', 'trial'].includes(b.plan_name) ? b.plan_name : 'standard',
        status: ['active', 'trialing', 'past_due', 'suspended', 'cancelled'].includes(b.status) ? b.status : 'active',
        max_buses: Math.max(1, Number(b.max_buses) || 25),
        ai_enabled: b.ai_enabled !== false,
        data_retention_days: Math.max(7, Number(b.data_retention_days) || 365),
        billing_email: b.billing_email ? String(b.billing_email).trim() : null,
        updated_at: new Date().toISOString()
      };
      const { data, error } = await sb.from('institution_subscriptions').upsert(payload, { onConflict: 'institution_id' }).select().single();
      if (error) return res.status(500).json({ error: error.message });
      if (typeof logPlatformAudit === 'function') {
        await logPlatformAudit(req.superAdmin?.username || 'super_admin', 'super_admin', 'SUBSCRIPTION_UPDATED', id, { plan_name: payload.plan_name, status: payload.status }, req);
      }
      res.json({ success: true, subscription: data });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/platform/system-health', requireSuperAdmin, async (req, res) => {
    try {
      const sb = getSupabase();
      const [instRes, tripsRes] = await Promise.all([
        sb.from('institutions').select('id, status'),
        sb.from('trips').select('id').eq('status', 'active')
      ]);
      const insts = instRes.data || [];
      res.json({
        success: true,
        status: instRes.error ? 'degraded' : 'healthy',
        timestamp: new Date().toISOString(),
        uptime_seconds: Math.round(process.uptime()),
        memory_mb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        institutions_total: insts.length,
        institutions_active: insts.filter((i) => i.status === 'active').length,
        active_trips_total: (tripsRes.data || []).length,
        schema_version: DATASET_SCHEMA_VERSION
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createMultiInstitutionRouter, DATASET_COLUMNS };
