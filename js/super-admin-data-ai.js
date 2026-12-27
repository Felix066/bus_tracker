// js/super-admin-data-ai.js
// Super Admin Data Management & Institution AI Controller
// End-to-end encrypted in transit using ephemeral ECDH (P-256) + HKDF-SHA-256 + AES-256-GCM:
//   - Browser generates a non-extractable ephemeral key pair per download.
//   - Only the public key is sent to the server alongside the Super Admin JWT.
//   - The server encrypts the file with a fresh ephemeral key pair and returns it.
//   - The browser automatically verifies & decrypts in memory — NO manual key typing needed.

(function () {
  const E2E_MAGIC = 'WIMBE2E1';
  const E2E_HKDF_INFO = 'wimb-superadmin-export-e2e-v1';
  let lastBackupExportId = null;

  function getToken() {
    return sessionStorage.getItem('platform_token') || '';
  }

  function authHeaders(extra) {
    return Object.assign({ Authorization: 'Bearer ' + getToken() }, extra || {});
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  async function createEphemeralEcdhSession() {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('Secure Web Crypto API is unavailable in this browser context.');
    }
    const keyPair = await window.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );
    const spki = new Uint8Array(await window.crypto.subtle.exportKey('spki', keyPair.publicKey));
    return {
      privateKey: keyPair.privateKey,
      clientPubB64: bytesToBase64(spki)
    };
  }

  async function decryptEcdhEnvelope(arrayBuffer, serverPubB64, clientPrivateKey) {
    const data = new Uint8Array(arrayBuffer);
    if (data.length < 52) throw new Error('Encrypted payload is truncated.');
    let magic = '';
    for (let i = 0; i < 8; i++) magic += String.fromCharCode(data[i]);
    if (magic !== E2E_MAGIC) throw new Error('Unexpected encrypted envelope header.');

    const salt = data.slice(8, 24);
    const iv = data.slice(24, 36);
    const ciphertextWithTag = data.slice(36);

    const serverPubKey = await window.crypto.subtle.importKey(
      'spki',
      base64ToBytes(serverPubB64),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
    const sharedBits = await window.crypto.subtle.deriveBits(
      { name: 'ECDH', public: serverPubKey },
      clientPrivateKey,
      256
    );
    const hkdfBase = await window.crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
    const aesKey = await window.crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: new TextEncoder().encode(E2E_HKDF_INFO)
      },
      hkdfBase,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );

    return window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ciphertextWithTag);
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

  async function secureFetchAndDecrypt(url, fallbackName, mimeType) {
    const e2e = await createEphemeralEcdhSession();
    const res = await fetch(url, {
      headers: authHeaders({ 'X-Client-Public-Key': e2e.clientPubB64 })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Encrypted export failed.');
    }

    const serverPubB64 = res.headers.get('X-Server-Public-Key');
    const encAlg = res.headers.get('X-Export-Encrypted');
    if (!serverPubB64 || encAlg !== 'ECDH-P256-AES-256-GCM') {
      throw new Error('Server did not return an end-to-end encrypted envelope.');
    }

    const encryptedBuf = await res.arrayBuffer();
    const plainBuf = await decryptEcdhEnvelope(encryptedBuf, serverPubB64, e2e.privateKey);
    const blob = new Blob([plainBuf], { type: mimeType });
    const filename = triggerBlobDownload(blob, fallbackName, res.headers.get('Content-Disposition'));
    return {
      filename,
      exportLogId: res.headers.get('X-Export-Log-Id')
    };
  }

  async function downloadDatasetZip() {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    const params = getDateQueryParams();
    const qs = params.toString() ? '?' + params.toString() : '';
    showNotice('Securely transferring & auto-decrypting AI dataset…', 'info');

    try {
      const { filename, exportLogId } = await secureFetchAndDecrypt(
        `/api/platform/institutions/${encodeURIComponent(instId)}/data/export-zip${qs}`,
        'ai_training_dataset.zip',
        'application/zip'
      );
      if (exportLogId) {
        lastBackupExportId = exportLogId;
        const backupInput = document.getElementById('sa-dai-backup-id');
        if (backupInput) backupInput.value = exportLogId;
      }
      showNotice(`Downloaded ${filename} (end-to-end encrypted in transit, auto-decrypted for Super Admin).`, 'success');
    } catch (e) {
      showNotice(e.message || 'Could not download encrypted dataset ZIP.', 'error');
    }
  }

  async function downloadDatasetFile(dataset, format) {
    const instId = getSelectedInstitutionId();
    if (!instId) return showNotice('Please select an institution first.', 'error');

    const params = getDateQueryParams();
    params.set('format', format);
    const mime = format === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'text/csv; charset=utf-8';

    showNotice(`Securely transferring ${dataset} (${format.toUpperCase()})…`, 'info');
    try {
      const { filename, exportLogId } = await secureFetchAndDecrypt(
        `/api/platform/institutions/${encodeURIComponent(instId)}/data/export/${encodeURIComponent(dataset)}?${params.toString()}`,
        `${dataset}.${format}`,
        mime
      );
      if (dataset === 'gps_tracking_history' && exportLogId) {
        lastBackupExportId = exportLogId;
        const backupInput = document.getElementById('sa-dai-backup-id');
        if (backupInput) backupInput.value = exportLogId;
      }
      showNotice(`Downloaded ${filename} (end-to-end encrypted in transit, auto-decrypted).`, 'success');
    } catch (e) {
      showNotice(e.message || 'Could not download encrypted file.', 'error');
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
