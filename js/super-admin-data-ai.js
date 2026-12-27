// js/super-admin-data-ai.js
// Super Admin Data Management & Institution AI Controller
// Strictly isolated per selected institution UUID; supports optional AES-256-GCM
// encryption for exported datasets (passphrase sent only via X-Export-Passphrase header).

(function () {
  const MIN_PASSPHRASE_LEN = 12;
  let lastBackupExportId = null;

  function getToken() {
    return sessionStorage.getItem('platform_token') || '';
  }

  function authHeaders(extra) {
    return Object.assign({ Authorization: 'Bearer ' + getToken() }, extra || {});
  }

  function showNotice(message, type) {
    const el = document.getElementById('sa-dai-notice');
    if (!el) return;
    el.textContent = message;
    el.style.display = 'block';
    if (type === 'error') {
      el.style.background = '#fef2f2';
      el.style.color = '#991b1b';
      el.style.borderColor = '#fecaca';
    } else if (type === 'info') {
      el.style.background = '#eff6ff';
      el.style.color = '#1e40af';
      el.style.borderColor = '#bfdbfe';
    } else {
      el.style.background = '#f0fdf4';
      el.style.color = '#166534';
      el.style.borderColor = '#bbf7d0';
    }
  }

  function clearNotice() {
    const el = document.getElementById('sa-dai-notice');
    if (el) el.style.display = 'none';
  }

  function getSelectedInstitutionId() {
    const sel = document.getElementById('sa-dai-institution');
    return sel ? sel.value.trim() : '';
  }

  function getDateQueryParams() {
    const fromVal = (document.getElementById('sa-dai-from') || {}).value || '';
    const toVal = (document.getElementById('sa-dai-to') || {}).value || '';
    const params = new URLSearchParams();
    if (fromVal) params.set('date_from', new Date(fromVal + 'T00:00:00.000Z').toISOString());
    if (toVal) params.set('date_to', new Date(toVal + 'T23:59:59.999Z').toISOString());
    return params;
  }

  function getEncryptionState() {
    const passInput = document.getElementById('sa-dai-encrypt-pass');
    const passphrase = passInput ? passInput.value : '';
    if (passphrase.length < MIN_PASSPHRASE_LEN) {
      showNotice(`Mandatory AES-256-GCM encryption requires a passphrase of at least ${MIN_PASSPHRASE_LEN} characters.`, 'error');
      if (passInput) passInput.focus();
      return { ok: false };
    }
    return { ok: true, enabled: true, passphrase };
  }

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  async function populateInstitutionSelect() {
    const sel = document.getElementById('sa-dai-institution');
    if (!sel) return;

    let list = Array.isArray(window.platformInstitutions) ? window.platformInstitutions : [];
    if (!list.length) {
      try {
        const res = await fetch('/api/platform/institutions', { headers: authHeaders() });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.institutions)) list = data.institutions;
        }
      } catch (e) {}
    }

    const previous = sel.value;
    sel.textContent = '';

    if (!list.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No institutions found';
      sel.appendChild(opt);
      return;
    }

    list.forEach((inst) => {
      const opt = document.createElement('option');
      opt.value = inst.id;
      const code = inst.institution_code ? ` (${inst.institution_code})` : '';
      opt.textContent = `${inst.institution_name || 'Institution'}${code}`;
      sel.appendChild(opt);
    });

    if (previous && list.some((i) => i.id === previous)) {
      sel.value = previous;
    }
  }

  function renderDeletionRows(rows) {
    const body = document.getElementById('sa-dai-deletions-body');
    if (!body) return;
    body.textContent = '';

    if (!Array.isArray(rows) || !rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.style.padding = '10px 12px';
      td.style.color = '#94a3b8';
      td.style.fontSize = '12px';
      td.textContent = 'No cleanup logs yet.';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }

    rows.forEach((r) => {
      const tr = document.createElement('tr');
      const cells = [
        r.created_at ? new Date(r.created_at).toLocaleDateString() : '-',
        r.deleted_by || 'super_admin',
        String(r.deleted_gps_count ?? 0),
        `${r.preserved_trips_count ?? 0} trips / ${r.preserved_analytics_count ?? 0} analytics`
      ];
      cells.forEach((txt) => {
        const td = document.createElement('td');
        td.style.padding = '8px 12px';
        td.style.fontSize = '12px';
        td.style.borderTop = '1px solid #f1f5f9';
        td.textContent = txt;
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
  }

  async function loadSummary() {
    const instId = getSelectedInstitutionId();
    if (!instId) return;

    setText('sa-dai-stat-trips', '…');
    setText('sa-dai-stat-gps', '…');
    setText('sa-dai-stat-model', '…');

    const reportBox = document.getElementById('sa-dai-report-box');
    if (reportBox) {
      reportBox.style.display = 'none';
      reportBox.textContent = '';
    }

    try {
      const params = getDateQueryParams();
      const qs = params.toString() ? '?' + params.toString() : '';
      const res = await fetch(`/api/platform/institutions/${encodeURIComponent(instId)}/data/summary${qs}`, {
        headers: authHeaders()
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showNotice(data.error || 'Could not load institution data summary.', 'error');
        return;
      }

      const c = data.counts || {};
      const ai = data.ai_readiness || {};
      setText('sa-dai-stat-trips', String(c.trips ?? 0));
      setText('sa-dai-stat-trips-sub', `${c.completed_trips ?? 0} completed · ${c.active_trips ?? 0} active`);
      setText('sa-dai-stat-gps', String(c.gps_tracking_history ?? 0));
      setText('sa-dai-stat-gps-sub', `${c.eligible_deletable_gps ?? 0} eligible for cleanup`);

      const model = ai.active_model;
      if (model && model.status === 'ready') {
        setText('sa-dai-stat-model', `Ready v${model.model_version}`);
        setText('sa-dai-stat-model-sub', `${model.training_samples ?? 0} samples · isolated`);
      } else {
        setText('sa-dai-stat-model', 'Fallback');
        setText('sa-dai-stat-model-sub', `${ai.available_samples ?? 0}/${ai.min_samples_required ?? 10} trips needed`);
      }

      const backupInput = document.getElementById('sa-dai-backup-id');
      if (backupInput && !backupInput.value && lastBackupExportId) {
        backupInput.value = lastBackupExportId;
      }

      renderDeletionRows(data.recent_deletions || []);
      clearNotice();
    } catch (e) {
      showNotice('Network error while loading institution summary.', 'error');
    }
  }

  function triggerBlobDownload(blob, fallbackName, disposition) {
    let filename = fallbackName;
    if (disposition) {
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      if (match && match[1]) filename = match[1];
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return filename;
  }

  async function downloadDatasetZip() {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    const enc = getEncryptionState();
    if (!enc.ok) return;

    const params = getDateQueryParams();
    if (enc.enabled) params.set('encrypted', '1');
    const qs = params.toString() ? '?' + params.toString() : '';

    const headers = authHeaders(enc.enabled ? { 'X-Export-Passphrase': enc.passphrase } : {});
    showNotice(enc.enabled ? 'Building AES-256-GCM encrypted AI dataset…' : 'Building AI dataset ZIP…', 'info');

    try {
      const res = await fetch(`/api/platform/institutions/${encodeURIComponent(instId)}/data/export-zip${qs}`, { headers });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return showNotice(err.error || 'ZIP export failed.', 'error');
      }

      const exportId = res.headers.get('X-Export-Log-Id');
      const isEnc = res.headers.get('X-Export-Encrypted') === 'AES-256-GCM';
      if (exportId) {
        lastBackupExportId = exportId;
        const backupInput = document.getElementById('sa-dai-backup-id');
        if (backupInput) backupInput.value = exportId;
      }

      const blob = await res.blob();
      const name = triggerBlobDownload(
        blob,
        isEnc ? 'ai_training_dataset.zip.enc' : 'ai_training_dataset.zip',
        res.headers.get('Content-Disposition')
      );
      showNotice(
        isEnc
          ? `Downloaded encrypted archive: ${name} (AES-256-GCM). Backup ID saved for cleanup.`
          : `Downloaded: ${name}. Backup ID saved for cleanup.`,
        'success'
      );
    } catch (e) {
      showNotice('Network error while exporting dataset ZIP.', 'error');
    }
  }

  async function downloadDatasetFile(dataset, format) {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    const enc = getEncryptionState();
    if (!enc.ok) return;

    const params = getDateQueryParams();
    params.set('format', format);
    if (enc.enabled) params.set('encrypted', '1');
    const headers = authHeaders(enc.enabled ? { 'X-Export-Passphrase': enc.passphrase } : {});

    showNotice(`Exporting ${dataset} (${format.toUpperCase()})…`, 'info');
    try {
      const res = await fetch(`/api/platform/institutions/${encodeURIComponent(instId)}/data/export/${encodeURIComponent(dataset)}?${params.toString()}`, { headers });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return showNotice(err.error || 'Export failed.', 'error');
      }

      const exportId = res.headers.get('X-Export-Log-Id');
      if (dataset === 'gps_tracking_history' && exportId) {
        lastBackupExportId = exportId;
        const backupInput = document.getElementById('sa-dai-backup-id');
        if (backupInput) backupInput.value = exportId;
      }

      const blob = await res.blob();
      const isEnc = res.headers.get('X-Export-Encrypted') === 'AES-256-GCM';
      const name = triggerBlobDownload(
        blob,
        `${dataset}.${format}${isEnc ? '.enc' : ''}`,
        res.headers.get('Content-Disposition')
      );
      showNotice(`Downloaded ${name}${isEnc ? ' (AES-256-GCM encrypted)' : ''}.`, 'success');
    } catch (e) {
      showNotice('Network error while exporting file.', 'error');
    }
  }

  async function trainModel() {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    showNotice('Training isolated institution AI model…', 'info');
    try {
      const res = await fetch(`/api/platform/institutions/${encodeURIComponent(instId)}/ai/train`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return showNotice(data.error || 'AI training failed.', 'error');
      }
      const m = data.model || {};
      showNotice(
        m.status === 'ready'
          ? `Model ${m.model_identifier} trained on ${m.training_samples} trips.`
          : `Saved fallback mode (${m.training_samples} trips — needs more completed trips to activate ML model).`,
        'success'
      );
      await loadSummary();
    } catch (e) {
      showNotice('Network error while training model.', 'error');
    }
  }

  async function generateReport() {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    const box = document.getElementById('sa-dai-report-box');
    showNotice('Generating transport report…', 'info');
    try {
      const res = await fetch(`/api/platform/institutions/${encodeURIComponent(instId)}/ai/reports`, {
        headers: authHeaders()
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return showNotice(data.error || 'Could not generate report.', 'error');
      }
      const r = data.report || {};
      if (box) {
        const lines = [
          `Institution: ${r.institution_name || instId}`,
          `Trips analyzed: ${r.total_trips_analyzed ?? 0}`,
          `Average speed: ${r.average_speed_kmh ?? '-'} km/h`,
          `Average delay: ${r.average_delay_minutes ?? 0} min`,
          `Anomalies / Deviations: ${r.total_anomalies ?? 0} / ${r.total_deviations ?? 0}`,
          `Model: ${r.model_identifier || 'conventional_fallback'}`,
          '',
          r.summary || ''
        ];
        box.textContent = lines.join('\n').trim();
        box.style.display = 'block';
      }
      showNotice('Transport report generated.', 'success');
    } catch (e) {
      showNotice('Network error while generating report.', 'error');
    }
  }

  async function deleteHistoricalGps() {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    const exportLogId = ((document.getElementById('sa-dai-backup-id') || {}).value || '').trim();
    const confirmText = ((document.getElementById('sa-dai-delete-confirm') || {}).value || '').trim();

    if (!exportLogId) return showNotice('Download a backup ZIP/GPS export first (or enter its Backup Export ID).', 'error');
    if (confirmText !== 'DELETE GPS HISTORY') {
      return showNotice('Please type DELETE GPS HISTORY to confirm.', 'error');
    }

    const params = getDateQueryParams();
    try {
      const res = await fetch(`/api/platform/institutions/${encodeURIComponent(instId)}/data/gps/delete`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          export_log_id: exportLogId,
          confirm_text: confirmText,
          date_from: params.get('date_from') || undefined,
          date_to: params.get('date_to') || undefined
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return showNotice(data.error || 'Historical GPS cleanup failed.', 'error');
      }
      const confirmInput = document.getElementById('sa-dai-delete-confirm');
      if (confirmInput) confirmInput.value = '';
      showNotice(`Removed ${data.deleted_gps_count ?? 0} historical GPS rows. Preserved ${data.preserved_trips_count ?? 0} trips & ${data.preserved_analytics_count ?? 0} analytics.`, 'success');
      await loadSummary();
    } catch (e) {
      showNotice('Network error during historical GPS cleanup.', 'error');
    }
  }

  async function initSuperAdminDataAi() {
    await populateInstitutionSelect();
    await loadSummary();
  }

  window.initSuperAdminDataAi = initSuperAdminDataAi;
  window.saDaiLoadSummary = loadSummary;
  window.saDaiDownloadZip = downloadDatasetZip;
  window.saDaiDownloadFile = downloadDatasetFile;
  window.saDaiTrainModel = trainModel;
  window.saDaiGenerateReport = generateReport;
  window.saDaiDeleteGps = deleteHistoricalGps;
})();
