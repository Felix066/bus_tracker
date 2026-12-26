// js/admin-data-ai.js
// Institution-scoped Data Management, CSV/Excel/ZIP Exports,
// Backup-Verified Historical GPS Cleanup & Institution AI Center.

(function () {
  function getAdminToken() {
    try {
      return JSON.parse(sessionStorage.getItem('adminSession') || 'null')?.token || '';
    } catch (e) {
      return '';
    }
  }

  function showBanner(msg, isError = false) {
    const el = document.getElementById('data-ai-banner');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    el.style.background = isError ? '#fef2f2' : '#f0fdf4';
    el.style.color = isError ? '#991b1b' : '#166534';
    el.style.borderColor = isError ? '#fecaca' : '#bbf7d0';
  }

  function getDateQueryParams() {
    const fromEl = document.getElementById('data-ai-date-from');
    const toEl = document.getElementById('data-ai-date-to');
    const params = [];
    if (fromEl && fromEl.value) params.push(`date_from=${encodeURIComponent(fromEl.value + 'T00:00:00.000Z')}`);
    if (toEl && toEl.value) params.push(`date_to=${encodeURIComponent(toEl.value + 'T23:59:59.999Z')}`);
    return params.length ? `?${params.join('&')}` : '';
  }

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val ?? '-');
  }

  function renderDeletionLogs(logs) {
    const tbody = document.getElementById('data-ai-deletions-body');
    if (!tbody) return;
    tbody.textContent = '';
    if (!Array.isArray(logs) || logs.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.style.cssText = 'padding:12px;color:#64748b;text-align:center;';
      td.textContent = 'No historical GPS deletions recorded yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    logs.forEach((row) => {
      const tr = document.createElement('tr');
      const cells = [
        row.created_at ? new Date(row.created_at).toLocaleString() : '-',
        row.deleted_by || '-',
        `${row.deleted_gps_count ?? 0} deleted`,
        `${row.preserved_trips_count ?? 0} trips / ${row.preserved_analytics_count ?? 0} analytics preserved`
      ];
      cells.forEach((text) => {
        const td = document.createElement('td');
        td.style.cssText = 'padding:10px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;';
        td.textContent = text;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }

  function renderAiStatus(ai) {
    if (!ai) return;
    const model = ai.active_model;
    setText('ai-samples-count', `${ai.available_samples ?? ai.training_samples ?? 0} / ${ai.min_samples_required ?? 20}`);
    if (model && model.status === 'ready') {
      setText('ai-model-badge', `${model.model_identifier} (Ready)`);
      setText('ai-model-note', `Trained on ${model.training_samples} isolated historical trips for your institution only.`);
    } else {
      setText('ai-model-badge', 'Conventional ETA Fallback');
      setText('ai-model-note', `Collect ${Math.max(0, (ai.min_samples_required || 20) - (ai.available_samples ?? ai.training_samples ?? 0))} more completed trips to calibrate your institution's own AI model.`);
    }
  }

  async function loadDataAiTab() {
    const token = getAdminToken();
    if (!token) return;
    try {
      const res = await fetch(`${BACKEND_URL}/api/admin/data/summary${getDateQueryParams()}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showBanner(`Could not load data summary: ${err.error || res.status}`, true);
        return;
      }
      const data = await res.json();
      const c = data.counts || {};
      setText('dai-trips', c.trips ?? 0);
      setText('dai-gps', c.gps_tracking_history ?? 0);
      setText('dai-analytics', c.trip_analytics ?? 0);
      setText('dai-routes', c.routes ?? 0);
      setText('dai-arrivals', c.stop_arrivals ?? 0);
      setText('dai-deletable', c.eligible_deletable_gps ?? 0);

      renderAiStatus(data.ai_readiness);
      renderDeletionLogs(data.recent_deletions || []);

      // Pre-fill latest verified backup export ID if available
      const latestVerified = (data.recent_exports || []).find((e) => e.verified_for_delete);
      const idInput = document.getElementById('dai-backup-export-id');
      if (idInput && !idInput.value && latestVerified) {
        idInput.value = latestVerified.id;
      }
    } catch (err) {
      showBanner(`Network error loading data summary: ${err.message}`, true);
    }
  }

  async function downloadDataset(dataset, format) {
    const token = getAdminToken();
    if (!token) return;
    const qs = getDateQueryParams();
    const sep = qs ? '&' : '?';
    const url = `${BACKEND_URL}/api/admin/data/export/${encodeURIComponent(dataset)}${qs}${sep}format=${encodeURIComponent(format)}`;
    try {
      showBanner(`Preparing ${dataset}.${format}...`, false);
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showBanner(`Export failed: ${err.error || res.status}`, true);
        return;
      }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const match = disp.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : `${dataset}.${format}`;
      const exportLogId = res.headers.get('X-Export-Log-Id');
      if (exportLogId && dataset === 'gps_tracking_history') {
        const idInput = document.getElementById('dai-backup-export-id');
        if (idInput) idInput.value = exportLogId;
      }

      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      showBanner(`Downloaded ${filename}${exportLogId ? ` (backup ID saved: ${exportLogId.slice(0, 8)}...)` : ''}`, false);
    } catch (err) {
      showBanner(`Download error: ${err.message}`, true);
    }
  }

  async function downloadAiDatasetZip() {
    const token = getAdminToken();
    if (!token) return;
    const url = `${BACKEND_URL}/api/admin/data/export-zip${getDateQueryParams()}`;
    try {
      showBanner('Building complete institution AI training ZIP...', false);
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showBanner(`ZIP export failed: ${err.error || res.status}`, true);
        return;
      }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const match = disp.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : 'ai_training_dataset.zip';
      const exportLogId = res.headers.get('X-Export-Log-Id');
      if (exportLogId) {
        const idInput = document.getElementById('dai-backup-export-id');
        if (idInput) idInput.value = exportLogId;
      }

      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      showBanner(`Downloaded ${filename}. Verified backup ID ready for safe GPS cleanup.`, false);
      loadDataAiTab();
    } catch (err) {
      showBanner(`ZIP download error: ${err.message}`, true);
    }
  }

  async function trainInstitutionAi() {
    const token = getAdminToken();
    if (!token) return;
    try {
      showBanner('Training isolated institution ETA model...', false);
      const res = await fetch(`${BACKEND_URL}/api/admin/ai/train`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (!res.ok) {
        showBanner(`Training failed: ${data.error || res.status}`, true);
        return;
      }
      const m = data.model || {};
      showBanner(`Model ${m.model_identifier} saved (${m.status}, ${m.training_samples} trips).`, false);
      loadDataAiTab();
    } catch (err) {
      showBanner(`Training error: ${err.message}`, true);
    }
  }

  async function generateAiReport() {
    const token = getAdminToken();
    if (!token) return;
    const out = document.getElementById('ai-report-output');
    try {
      const res = await fetch(`${BACKEND_URL}/api/admin/ai/reports`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (!res.ok) {
        showBanner(`Report failed: ${data.error || res.status}`, true);
        return;
      }
      const r = data.report || {};
      if (out) {
        out.style.display = 'block';
        out.textContent =
          `Trips Analyzed: ${r.total_trips_analyzed} | Distance: ${r.total_distance_km} km | ` +
          `Avg Speed: ${r.average_speed_kmh} km/h | Anomalies: ${r.total_gps_anomalies} | ` +
          `Deviations: ${r.total_route_deviations}\n\n` +
          (r.insights || []).map((i) => `• ${i}`).join('\n');
      }
      showBanner('Generated institution transport report.', false);
    } catch (err) {
      showBanner(`Report error: ${err.message}`, true);
    }
  }

  async function safeDeleteGpsHistory() {
    const token = getAdminToken();
    if (!token) return;
    const exportLogId = (document.getElementById('dai-backup-export-id')?.value || '').trim();
    const confirmText = (document.getElementById('dai-delete-confirm')?.value || '').trim();
    const fromVal = document.getElementById('data-ai-date-from')?.value || '';
    const toVal = document.getElementById('data-ai-date-to')?.value || '';

    if (!exportLogId) {
      showBanner('Download a GPS backup CSV/XLSX or complete AI ZIP first so a verified backup ID is present.', true);
      return;
    }
    if (confirmText !== 'DELETE GPS HISTORY') {
      showBanner('Type DELETE GPS HISTORY exactly to confirm cleanup.', true);
      return;
    }

    try {
      const res = await fetch(`${BACKEND_URL}/api/admin/data/gps/delete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          export_log_id: exportLogId,
          confirm_text: confirmText,
          date_from: fromVal ? `${fromVal}T00:00:00.000Z` : null,
          date_to: toVal ? `${toVal}T23:59:59.999Z` : null
        })
      });
      const data = await res.json();
      if (!res.ok) {
        showBanner(`Cleanup rejected: ${data.error || res.status}`, true);
        return;
      }
      const confirmInput = document.getElementById('dai-delete-confirm');
      if (confirmInput) confirmInput.value = '';
      showBanner(`Safely deleted ${data.deleted_gps_count} historical GPS rows. Preserved ${data.preserved_trips_count} trips, ${data.preserved_analytics_count} analytics & ${data.preserved_stop_arrivals_count} stop arrivals.`, false);
      loadDataAiTab();
    } catch (err) {
      showBanner(`Cleanup error: ${err.message}`, true);
    }
  }

  window.loadDataAiTab = loadDataAiTab;
  window.downloadDataset = downloadDataset;
  window.downloadAiDatasetZip = downloadAiDatasetZip;
  window.trainInstitutionAi = trainInstitutionAi;
  window.generateAiReport = generateAiReport;
  window.safeDeleteGpsHistory = safeDeleteGpsHistory;
})();
