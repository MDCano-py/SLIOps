/** Operations Schedule Import guided workflow (CSV / XLSX). */
(function (w) {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  let batchId = null;
  let step = 1;
  let lastPreview = null;

  async function crApi(path, method = 'GET', body = null, query = {}) {
    const u = new URL('api/maintainx', window.location.href);
    u.searchParams.set('path', '/hub/control-room' + path);
    Object.entries(query || {}).forEach(([k, v]) => {
      if (v != null && v !== '') u.searchParams.set(k, v);
    });
    const res = await fetch(u.toString(), {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ error: 'Invalid response' }));
    if (!res.ok) throw Error(data.error || data.code || `HTTP ${res.status}`);
    return data;
  }

  function status(msg, err) {
    const el = $('opsImportStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.className = err ? 'wos-ops-error' : 'wos-ops-muted';
  }

  function highlightStep() {
    document.querySelectorAll('#opsImportSteps [data-step]').forEach((li) => {
      li.style.fontWeight = Number(li.dataset.step) === step ? '700' : '400';
    });
  }

  function renderStep() {
    highlightStep();
    const panel = $('opsImportStepPanel');
    if (!panel) return;
    if (step === 1) {
      panel.innerHTML = `<label>Workbook (CSV or XLSX)<input type="file" id="opsImportFile" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
        <div class="wos-ops-row"><button type="button" id="opsImportUploadBtn">Upload</button></div>
        <div id="opsImportUploadMeta" class="wos-ops-muted"></div>`;
      $('opsImportUploadBtn').onclick = () => upload();
    } else if (step === 2) {
      panel.innerHTML = `<div class="wos-ops-row">
        <label>Worksheet<select id="opsImportSheet"></select></label>
        <label>Header row<input type="number" id="opsImportHeaderRow" min="1" value="1"></label>
        <label>Format<select id="opsImportFormat"><option value="row">Row-based</option><option value="matrix">Calendar matrix</option></select></label>
        <label>Mode<select id="opsImportMode"><option value="append">Append</option><option value="update">Update matching</option><option value="replace_scope">Replace selected period</option><option value="historical">Historical import</option></select></label>
        <label>Timezone<input id="opsImportTz" value="America/Chicago"></label>
        <label>Default station ID<input id="opsImportDefaultStation" placeholder="Optional UUID"></label>
        </div>
        <div class="wos-ops-row">
        <label>Employee email column<input id="opsMapEmail" value="employee_email"></label>
        <label>Employee name column<input id="opsMapName" value="employee_name"></label>
        <label>Station column<input id="opsMapStation" value="station_key"></label>
        <label>Date column<input id="opsMapDate" value="work_date"></label>
        <label>Start column<input id="opsMapStart" value="shift_start"></label>
        <label>End column<input id="opsMapEnd" value="shift_end"></label>
        <label>Category column<input id="opsMapCat" value="assignment_category"></label>
        <label>Shift code column (matrix)<input id="opsMapCode" value="shift_code"></label>
        </div>
        <label>Save mapping as template<input id="opsImportTemplateName" placeholder="Optional name"></label>
        <div class="wos-ops-row"><button type="button" id="opsImportConfigureBtn">Save configuration</button></div>
        <div id="opsImportConfigSample"></div>`;
      $('opsImportConfigureBtn').onclick = () => configure();
      loadSheetsIntoSelect();
    } else if (step === 3 || step === 4) {
      panel.innerHTML = `<p class="wos-ops-muted">Matching uses verified email, approved aliases, or exact unique names. Ambiguous names are never auto-approved.</p>
        <div class="wos-ops-row"><button type="button" id="opsImportValidateBtn">Match &amp; validate</button></div>
        <div id="opsImportValidateOut"></div>`;
      $('opsImportValidateBtn').onclick = () => validate();
    } else if (step === 5) {
      panel.innerHTML = `<p class="wos-ops-muted">Preview does not modify operational schedule records.</p>
        <div class="wos-ops-row"><button type="button" id="opsImportPreviewBtn">Refresh preview</button></div>
        <div id="opsImportPreviewOut"></div>`;
      $('opsImportPreviewBtn').onclick = () => preview();
      preview();
    } else if (step === 6) {
      const s = lastPreview?.summary_guess || lastPreview?.validation || {};
      panel.innerHTML = `<p>Ready assignments: <b>${esc(s.ready_count ?? '—')}</b>. Blocking errors: <b>${esc(s.error_count ?? '—')}</b>.</p>
        <p class="wos-ops-muted">Publication writes to the existing Control Room schedule. Historical mode does not create active shifts or send notifications.</p>
        <div class="wos-ops-row"><button type="button" id="opsImportPublishBtn">Publish schedule</button></div>
        <div id="opsImportPublishOut"></div>`;
      $('opsImportPublishBtn').onclick = () => publish();
    }
  }

  async function upload() {
    const f = $('opsImportFile')?.files?.[0];
    if (!f) return status('Choose a file first', true);
    status('Uploading…');
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(Error('Cannot read file'));
      r.readAsDataURL(f);
    });
    const b64 = dataUrl.split(',')[1];
    try {
      const result = await crApi('/schedule-import/upload', 'POST', {
        filename: f.name,
        content_type: f.type,
        data_base64: b64,
      });
      batchId = result.batch.id;
      const meta = $('opsImportUploadMeta');
      if (meta) {
        meta.innerHTML = result.duplicate
          ? `<p>Previous import found for this file (status ${esc(result.batch.status)}). Batch ${esc(result.batch.id)}.</p>`
          : `<p><b>${esc(result.upload.filename)}</b> · ${esc(result.upload.byte_size)} bytes · sheets: ${esc((result.upload.worksheets || []).join(', '))} · rows: ${esc(result.upload.detected_row_count)}${result.upload.detected_date_range ? ` · dates ${esc(result.upload.detected_date_range.from)} → ${esc(result.upload.detected_date_range.to)}` : ''}</p>`;
      }
      step = 2;
      renderStep();
      status(result.duplicate ? 'Existing upload loaded' : 'Upload complete');
    } catch (e) {
      status(e.message, true);
    }
  }

  function loadSheetsIntoSelect() {
    /* sheets filled after configure from upload meta text; user can type common Sheet1 */
    const sel = $('opsImportSheet');
    if (!sel) return;
    sel.innerHTML = '<option value="Sheet1">Sheet1</option>';
  }

  async function configure() {
    if (!batchId) return status('Upload a file first', true);
    const mapping = {
      employee_email: $('opsMapEmail').value,
      employee_name: $('opsMapName').value,
      station: $('opsMapStation').value,
      work_date: $('opsMapDate').value,
      shift_start: $('opsMapStart').value,
      shift_end: $('opsMapEnd').value,
      assignment_category: $('opsMapCat').value,
      shift_code: $('opsMapCode').value,
      default_station_id: $('opsImportDefaultStation').value || undefined,
      shift_code_map: { Day: 'day', Night: 'night', Driver: 'driver', Training: 'training', OFF: 'off', PTO: 'pto' },
    };
    try {
      const result = await crApi(`/schedule-import/batches/${encodeURIComponent(batchId)}/configure`, 'POST', {
        worksheet_name: $('opsImportSheet').value,
        header_row: Number($('opsImportHeaderRow').value || 1),
        schedule_format: $('opsImportFormat').value,
        mode: $('opsImportMode').value,
        timezone: $('opsImportTz').value,
        mapping,
        save_template_name: $('opsImportTemplateName').value || undefined,
      });
      const sample = $('opsImportConfigSample');
      if (sample) {
        sample.innerHTML =
          `<p>${esc(result.record_count)} source records. Sample:</p><pre style="font-size:11px;overflow:auto">${esc(JSON.stringify(result.sample_records?.slice(0, 5) || [], null, 2))}</pre>`;
      }
      step = 3;
      renderStep();
      status('Configuration saved');
    } catch (e) {
      status(e.message, true);
    }
  }

  async function validate() {
    if (!batchId) return status('Upload a file first', true);
    status('Validating…');
    try {
      const result = await crApi(`/schedule-import/batches/${encodeURIComponent(batchId)}/validate`, 'POST', {});
      lastPreview = result;
      const out = $('opsImportValidateOut');
      const v = result.validation || {};
      if (out) {
        out.innerHTML = `<p>Ready: ${esc(v.ready_count)} · Errors: ${esc(v.error_count)} · Skipped: ${esc(v.skipped_count)}</p>
          ${(v.blocking_errors || [])
            .slice(0, 20)
            .map(
              (e) =>
                `<div class="wos-ops-issue">Row ${esc(e.source_row || '?')}: ${esc(
                  (e.errors || [{ message: e.message }]).map((x) => x.message || x.code).join('; ')
                )}</div>`
            )
            .join('') || '<p>No blocking errors.</p>'}
          ${(v.warnings || [])
            .slice(0, 10)
            .map((w) => `<div class="wos-ops-muted">Warning row ${esc(w.source_row)}: ${esc(w.message)}</div>`)
            .join('')}`;
      }
      step = v.ok ? 5 : 4;
      renderStep();
      status(v.ok ? 'Validation passed' : 'Resolve blocking errors before preview', !v.ok);
    } catch (e) {
      status(e.message, true);
    }
  }

  async function preview() {
    if (!batchId) return status('Upload a file first', true);
    try {
      const result = await crApi(`/schedule-import/batches/${encodeURIComponent(batchId)}/preview`, 'GET');
      lastPreview = result;
      const out = $('opsImportPreviewOut');
      const rows = result.preview?.assignments || [];
      if (out) {
        out.innerHTML = rows.length
          ? rows
              .slice(0, 80)
              .map(
                (a) =>
                  `<div class="wos-ops-item"><strong>${esc(a.operator_name || a.operator_email)} · ${esc(a.work_date)}</strong>${esc(a.role_context)} · ${esc(a.shift_label || '')} · ${esc(a.starts_at)} → ${esc(a.ends_at)} · ${esc(a.scheduled_hours)}h · ${esc(a.station_name || a.station_id)}</div>`
              )
              .join('')
          : '<p>No preview assignments.</p>';
      }
      step = 6;
      renderStep();
      status('Preview ready (no schedule writes)');
    } catch (e) {
      status(e.message, true);
    }
  }

  async function publish() {
    if (!batchId) return status('Upload a file first', true);
    if (!confirm('Publish imported assignments into the operational schedule?')) return;
    status('Publishing…');
    try {
      const result = await crApi(`/schedule-import/batches/${encodeURIComponent(batchId)}/publish`, 'POST', {
        confirm: true,
      });
      const out = $('opsImportPublishOut');
      const s = result.summary || {};
      if (out) {
        out.innerHTML = `<p>New: ${esc(s.new_assignments)} · Updated: ${esc(s.updated_assignments)} · Unchanged: ${esc(s.unchanged_assignments)} · Superseded: ${esc(s.superseded_assignments)} · Conflicts: ${esc(s.conflicts)}</p>`;
      }
      status('Schedule published');
      if (w.HubUnifiedOperations?.tab) {
        /* stay on calendar */
      }
      document.getElementById('opsCalendarLoad')?.click();
    } catch (e) {
      status(e.message, true);
    }
  }

  function open() {
    const wiz = $('opsImportWizard');
    if (wiz) wiz.hidden = false;
    step = 1;
    batchId = null;
    lastPreview = null;
    renderStep();
    status('');
  }

  function close() {
    const wiz = $('opsImportWizard');
    if (wiz) wiz.hidden = true;
  }

  async function downloadTemplate() {
    try {
      const r = await crApi('/schedule-import/template', 'GET', null, { format: 'csv' });
      const bytes = Uint8Array.from(atob(r.data_base64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: r.media_type }));
      const a = document.createElement('a');
      a.href = url;
      a.download = r.filename;
      document.body.append(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      status(e.message, true);
    }
  }

  async function loadHistory() {
    const panel = $('opsImportHistoryPanel');
    const list = $('opsImportHistoryList');
    if (!panel || !list) return;
    panel.hidden = false;
    const r = await crApi('/schedule-import/batches', 'GET');
    list.innerHTML = (r.batches || []).length
      ? r.batches
          .map(
            (b) =>
              `<div class="wos-ops-item"><strong>${esc(b.original_filename)}</strong>${esc(b.status)} · ${esc(b.imported_by)} · ${esc(b.created_at)}${b.object_key ? ` <button type="button" data-src="${esc(b.id)}">Source file</button>` : ''}</div>`
          )
          .join('')
      : '<p>No imports yet.</p>';
    list.onclick = (e) => {
      const b = e.target.closest('[data-src]');
      if (!b) return;
      crApi(`/schedule-import/batches/${encodeURIComponent(b.dataset.src)}/source`, 'GET')
        .then((file) => {
          const bytes = Uint8Array.from(atob(file.data_base64), (c) => c.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([bytes], { type: file.media_type || 'application/octet-stream' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = file.filename || 'schedule-source';
          document.body.append(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        })
        .catch((err) => alert(err.message));
    };
  }

  function bindChrome(canImport) {
    const btn = $('opsImportScheduleBtn');
    if (btn) {
      btn.hidden = !canImport;
      btn.onclick = open;
    }
    const hist = $('opsImportHistoryBtn');
    if (hist) {
      hist.hidden = !canImport;
      hist.onclick = () => loadHistory().catch((e) => alert(e.message));
    }
    $('opsImportClose')?.addEventListener('click', close);
    $('opsImportDownloadTemplate')?.addEventListener('click', () => downloadTemplate());
  }

  w.HubScheduleImport = { open, close, bindChrome, crApi };
})(window);
