/** WOS Control Room — feature parity with shift-log reference, PostgreSQL-backed. */
(function (global) {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const esc = (v) =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  let started = false;
  let loading = false;
  let meta = { stations: [], units: [], categories: [], equipment: { assets: [] } };
  let current = null;
  let stationId = null;
  let sub = 'logs';
  let logFilters = {};
  let logOffset = 0;
  let logTotal = 0;
  const LOG_LIMIT = 50;
  let sectionCatalog = [];
  let handoverDraft = null;
  let handoverDirty = false;
  let handoverLoadedKey = '';
  let handoverSaveTimer = null;
  let handoverSaveChain = Promise.resolve();
  let handoverHistoryFilters = {};
  let handoverConflict = null; // { server } when revision conflict; blocks autosave
  let mandatoryTimer = null;

  const format = (d) => (d ? new Date(d).toLocaleString() : '—');
  const note = (s, error = false) => {
    const x = byId('crNotice');
    if (x) {
      x.textContent = s;
      x.className = error ? 'wos-ops-error' : 'wos-ops-muted';
    }
  };
  const perms = () => global.RbacClient?.getPermissions?.() || global.HubUI?.getPermissions?.() || [];
  const can = (p) => {
    const a = perms();
    return a.includes('admin') || a.includes('hub_admin') || a.includes(p);
  };

  async function api(path, method = 'GET', b = null, params = {}) {
    const url = new URL('api/maintainx', location.href);
    url.searchParams.set('path', '/hub/control-room' + path);
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: b == null ? undefined : JSON.stringify(b),
    });
    const value = await res.json().catch(() => ({ code: 'INVALID_RESPONSE', error: 'Invalid server response' }));
    if (!res.ok) {
      if (res.status === 423 && value.code === 'CR_MANDATORY_ACK_REQUIRED') showMandatoryAck(value.notes || []);
      const err = new Error(value.error || value.message || value.code || `HTTP ${res.status}`);
      err.code = value.code;
      err.status = res.status;
      err.payload = value;
      throw err;
    }
    return value;
  }

  // ---- Mandatory note acknowledgement overlay ----
  function showMandatoryAck(notes) {
    const root = byId('crMandatoryAck');
    const list = byId('crMandatoryAckList');
    if (!root || !list) return;
    if (!notes || !notes.length) {
      root.hidden = true;
      list.innerHTML = '';
      return;
    }
    list.innerHTML = notes
      .map(
        (n) => `<div class="wos-ops-item ${n.urgency === 'Urgent' ? 'wos-cr-urgent' : ''}">
          <strong>${esc(n.title)}</strong>
          ${n.note_kind ? `<span class="wos-cr-pill">${esc(n.note_kind)}</span>` : ''}
          ${n.urgency ? `<span class="wos-cr-pill">${esc(n.urgency)}</span>` : ''}
          <p class="wos-cr-detail">${esc(n.body_text || '')}</p>
          <small>${esc(n.created_by || '')} · ${esc(format(n.created_at))}</small>
          <div><button type="button" class="wos-cr-small-btn" data-cr-mand-ack="${esc(n.id)}" data-note-version="${esc(n.note_version || 1)}" data-station="${esc(n.station_id || '')}">Acknowledge</button></div>
        </div>`
      )
      .join('');
    root.hidden = false;
  }

  /** Returns outstanding mandatory-note count. Auth audience is server-resolved (no station_id). */
  async function checkMandatory() {
    try {
      const r = await api('/notes/mandatory', 'GET');
      if (r.schema_pending) {
        showMandatoryAck([]);
        return 0;
      }
      const notes = r.notes || [];
      showMandatoryAck(notes);
      return notes.length;
    } catch (e) {
      if (e && (e.status === 503 || e.code === 'CR_ACK_GATE_UNAVAILABLE')) {
        note('Unable to verify mandatory acknowledgements', true);
        return -1;
      }
      return 0;
    }
  }
  const safe = (fn) => Promise.resolve().then(fn).catch((e) => note(e.message, true));
  function select(id, options, placeholder) {
    const x = byId(id);
    if (!x) return;
    const value = x.value;
    x.innerHTML =
      (placeholder ? `<option value="">${esc(placeholder)}</option>` : '') +
      options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    if ([...x.options].some((o) => o.value === value)) x.value = value;
  }
  function formToData(form) {
    const f = new FormData(form);
    const o = {};
    for (const [key, value] of f) o[key] = value;
    return o;
  }
  function openPrintWindow(title, htmlBody) {
    const w = window.open('', '_blank', 'noopener,noreferrer,width=900,height=700');
    if (!w) throw new Error('Pop-up blocked — allow print windows for this site');
    w.document.write(
      `<!doctype html><html><head><title>${esc(title)}</title><style>body{font-family:Segoe UI,Arial,sans-serif;padding:24px;color:#111}h1{font-size:18px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px;text-align:left;font-size:12px}.muted{color:#555}</style></head><body>${htmlBody}</body></html>`
    );
    w.document.close();
    w.focus();
    w.print();
  }

  function toggleSub(name) {
    if (name === 'act') name = 'notes'; // legacy deep links
    sub = name;
    document.querySelectorAll('[data-cr-view]').forEach((el) => {
      el.hidden = el.dataset.crView !== name;
    });
    document.querySelectorAll('[data-cr-tab]').forEach((el) => {
      el.classList.toggle('is-active', el.dataset.crTab === name);
    });
    safe(refreshSub);
  }

  function setNumbers() {
    if (!current) return;
    const shift = current.shift;
    byId('crKpis').innerHTML = [
      ['Station', current.station?.name || 'Unconfigured'],
      ['Current shift', shift?.name || 'No active shift'],
      ['Open tasks', current.open_task_count ?? '—'],
      ['Working board', current.open_board_count ?? '—'],
      ['Unacknowledged', current.unacknowledged_count ?? '—'],
    ]
      .map(
        ([label, value]) =>
          `<div class="wos-ops-card"><p class="wos-ops-muted">${esc(label)}</p><div class="wos-cr-kpi">${esc(value)}</div></div>`
      )
      .join('');
    const canStart = can('control_room_schedule_manage');
    const start = byId('crShiftStart');
    if (start) start.hidden = !canStart || !!shift;
    const logBtn = byId('crLogForm')?.querySelector('button[type="submit"]');
    if (logBtn) logBtn.disabled = !shift;
    const hoBtn = byId('crHandoverForm')?.querySelector('button[type="submit"]');
    if (hoBtn) hoBtn.disabled = !shift;
    select(
      'crLogFilterShift',
      shift ? [{ value: shift.id, label: shift.name || 'Current shift' }] : [],
      'All shifts'
    );
    const bootstrap = current.needs_bootstrap || !(meta.stations || []).length;
    const noUnits = stationId && !(meta.units || []).length;
    note(
      bootstrap
        ? 'Configure stations in Station Setup. Synced MaintainX inventory is not operational until approved.'
        : noUnits
          ? 'This station has no approved production units yet. Open Station Setup to map a production asset (children stay equipment).'
          : !shift
            ? 'No current shift. A scheduler or supervisor must start one.'
            : 'Active shift ' + format(shift.starts_at) + ' to ' + format(shift.ends_at)
    );
    let setupHint = byId('crSetupHint');
    if (!setupHint) {
      const head = byId('crStation')?.closest('.wos-ops-card') || byId('crStation')?.parentElement;
      if (head) {
        setupHint = document.createElement('p');
        setupHint.id = 'crSetupHint';
        setupHint.className = 'wos-ops-muted';
        head.appendChild(setupHint);
      }
    }
    if (setupHint) {
      if (bootstrap || noUnits) {
        setupHint.innerHTML =
          '<button type="button" class="wos-cr-small-btn" id="crOpenStationSetup">Open Station Setup</button>';
        byId('crOpenStationSetup')?.addEventListener('click', () => {
          global.HubUnifiedOperations?.tab('setup');
        });
      } else {
        setupHint.textContent = '';
      }
    }
  }

  // Quick Entry grid was removed in the Operations usability release; kept as a no-op for compatibility.
  function buildQuickEntryGrid() {}

  async function loadHandoverSectionFields() {
    const host = byId('crHandoverSections');
    if (!host) return;
    if (!sectionCatalog.length) {
      try {
        const r = await api('/handover-sections/catalog');
        sectionCatalog = r.sections || [];
      } catch {
        sectionCatalog = [];
      }
    }
    host.innerHTML = sectionCatalog
      .filter((s) => !['departing_incoming', 'general_notes'].includes(s.key))
      .map(
        (s) =>
          `<label class="wos-cr-wide">${esc(s.label)}<textarea name="section_${s.key}" rows="2" data-section-key="${esc(s.key)}" placeholder="${esc(s.label)}"></textarea></label>`
      )
      .join('');
  }

  async function loadEquipment() {
    if (!stationId) {
      meta.equipment = { assets: [], locations: [] };
      return;
    }
    try {
      meta.equipment = await api('/equipment', 'GET', null, { station_id: stationId });
    } catch {
      meta.equipment = { assets: [], locations: [] };
    }
    const assets = (meta.equipment.assets || []).map((a) => ({
      value: a.mx_asset_id,
      label: `${a.name}${a.unit_name ? ' · ' + a.unit_name : ''}${
        a.access_source === 'inherited' ? ' · via parent' : ''
      }${a.criticality_id ? ' · crit ' + a.criticality_id : ''}`,
    }));
    select(
      'crLogAsset',
      assets,
      assets.length ? 'No mapped asset' : 'No approved equipment — map a production unit in Station Setup'
    );
    select('crLogFilterAsset', assets, 'All equipment');
  }

  async function loadMeta() {
    meta = await api('/meta', 'GET', null, stationId ? { station_id: stationId } : {});
    select(
      'crStation',
      meta.stations.filter((s) => s.active !== false).map((s) => ({ value: s.id, label: s.name })),
      meta.stations.length ? '' : 'No real stations configured'
    );
    stationId = byId('crStation')?.value || stationId || null;
    select(
      'crLogCategory',
      meta.categories.filter((c) => c.active).map((c) => ({ value: c.label, label: c.label }))
    );
    select(
      'crBoardCategory',
      meta.categories.filter((c) => c.active).map((c) => ({ value: c.label, label: c.label }))
    );
    const units = meta.units
      .filter((u) => !stationId || u.station_id === stationId)
      .map((u) => ({ value: u.id, label: u.name }));
    select('crLogUnit', units, 'Station-wide');
    select('crLogFilterUnit', units, 'All units');
    select('crBoardUnit', units, 'Station-wide');
    select(
      'crLogFilterCategory',
      meta.categories.filter((c) => c.active).map((c) => ({ value: c.label, label: c.label })),
      'All'
    );
    await loadEquipment();
    try {
      if (stationId) {
        const roster = await api('/roster', 'GET', null, { station_id: stationId });
        meta.roster = roster.roster || [];
      } else meta.roster = [];
    } catch {
      meta.roster = [];
    }
    try {
      const dir = await api('/directory', 'GET', null, { q: '' });
      meta.directory = dir.employees || dir.users || dir.results || [];
    } catch {
      meta.directory = [];
    }
    fillEmployeeSelectors();
    buildQuickEntryGrid();
    await loadHandoverSectionFields();
    if (!byId('crHoWoTable')?.querySelector('tbody tr')) addHoWoRow();
    if (!byId('crHoUnitTable')?.querySelector('tbody tr')) addHoUnitRow();
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      await loadMeta();
      current = await api('/current', 'GET', null, stationId ? { station_id: stationId } : {});
      setNumbers();
      if (!(await checkMandatory())) await refreshSub();
    } catch (e) {
      note(e.message, true);
    } finally {
      loading = false;
    }
  }

  async function changeStation() {
    stationId = byId('crStation').value;
    logOffset = 0;
    logFilters = {};
    byId('crLogFilters')?.reset();
    updateLogFilterSummary();
    handoverDraft = null;
    handoverDirty = false;
    handoverLoadedKey = '';
    clearTimeout(handoverSaveTimer);
    try {
      await loadMeta();
      current = await api('/current', 'GET', null, { station_id: stationId });
      setNumbers();
      if (!(await checkMandatory())) await refreshSub();
    } catch (e) {
      note(e.message, true);
    }
  }

  const LOG_FILTER_LABELS = {
    from: 'From',
    to: 'To',
    customer: 'Customer',
    location: 'Location',
    category: 'Category',
    unit_id: 'Unit',
    maintainx_asset_id: 'Equipment',
    priority: 'Priority',
    created_by: 'Submitted by',
    shift_id: 'Shift',
    ack: 'Ack',
  };

  function updateLogFilterSummary() {
    const el = byId('crLogFilterSummary');
    if (!el) return;
    const parts = Object.entries(logFilters)
      .filter(([, v]) => v != null && v !== '')
      .map(([k]) => LOG_FILTER_LABELS[k] || k);
    el.textContent = parts.length ? `${parts.length} filter${parts.length > 1 ? 's' : ''}: ${parts.join(', ')}` : 'No filters';
  }

  function localToIso(v) {
    if (!v) return undefined;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }

  function fillNow(id, overwrite = true) {
    const el = byId(id);
    if (!el || (!overwrite && el.value)) return;
    const d = new Date();
    d.setSeconds(0, 0);
    el.value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  function logUnitName(l) {
    if (l.unit_name) return l.unit_name;
    if (l.unit_name_snapshot) return l.unit_name_snapshot;
    const u = (meta.units || []).find((x) => x.id === l.unit_id);
    return u?.name || 'Station-wide';
  }

  async function refreshLogs() {
    const fetchPage = () =>
      api('/logs', 'GET', null, {
        station_id: current.station.id,
        limit: LOG_LIMIT,
        offset: logOffset,
        ...logFilters,
      });
    let r = await fetchPage();
    let logs = Array.isArray(r) ? r : r.logs || [];
    let total = Array.isArray(r) ? logs.length : Number(r.total ?? logs.length);
    if (!logs.length && logOffset > 0 && total > 0) {
      logOffset = Math.max(0, Math.floor((total - 1) / LOG_LIMIT) * LOG_LIMIT);
      r = await fetchPage();
      logs = Array.isArray(r) ? r : r.logs || [];
      total = Array.isArray(r) ? logs.length : Number(r.total ?? logs.length);
    }
    const paged = !Array.isArray(r);
    const limit = Number(paged && r.limit) || LOG_LIMIT;
    const offset = paged && r.offset != null ? Number(r.offset) || 0 : logOffset;
    logTotal = total;
    const canAck = can('control_room_acknowledge');
    const canTask = can('control_room_task_manage');
    byId('crLogList').innerHTML = logs.length
      ? `<div style="overflow-x:auto"><table class="wos-cr-quick-table wos-cr-history-table"><thead><tr><th>Event start</th><th>Event end</th><th>Unit</th><th>Category</th><th>Priority</th><th>Summary</th><th>Submitted by</th><th>Submitted at</th><th>Ack</th><th>Actions</th></tr></thead><tbody>${logs
          .map((l) => {
            const acks = l.acknowledgements || [];
            const ackCell = acks.length
              ? `<span class="wos-cr-pill" title="${esc(acks.map((a) => a.user_email).join(', '))}">Acked (${acks.length})</span>`
              : l.requires_ack
                ? '<span class="wos-cr-pill">Pending</span>'
                : '—';
            const end = l.event_ended_at ? format(l.event_ended_at) : l.ongoing ? 'Ongoing' : '—';
            const sub = [
              l.customer_name ? 'Customer: ' + l.customer_name : '',
              l.location_label || '',
              l.maintainx_asset_label ? 'Equipment: ' + l.maintainx_asset_label : '',
            ]
              .filter(Boolean)
              .join(' · ');
            return `<tr class="${l.priority === 'Urgent' ? 'wos-cr-urgent' : ''}">
          <td>${esc(format(l.event_started_at || l.event_at))}</td>
          <td>${esc(end)}</td>
          <td>${esc(logUnitName(l))}</td>
          <td>${esc(l.category)}</td>
          <td>${esc(l.priority)}</td>
          <td><strong data-cr-summary>${esc(l.summary)}</strong>${l.details ? `<div class="wos-cr-detail">${esc(l.details)}</div>` : ''}${sub ? `<small>${esc(sub)}</small>` : ''}</td>
          <td>${esc(l.created_by)}</td>
          <td>${esc(format(l.created_at))}</td>
          <td>${ackCell}</td>
          <td>
            <button type="button" class="wos-cr-small-btn" data-cr-ack="${esc(l.id)}" ${canAck ? '' : 'disabled'}>Acknowledge</button>
            <button type="button" class="wos-cr-small-btn" data-cr-follow="${esc(l.id)}" ${canTask ? '' : 'disabled'}>Create task</button>
          </td>
        </tr>`;
          })
          .join('')}</tbody></table></div>`
      : '<p>No shift entries recorded for these filters.</p>';
    const info = byId('crLogPageInfo');
    if (info) info.textContent = total ? `${offset + 1}–${offset + logs.length} of ${total}` : 'No entries';
    const prev = byId('crLogPrev');
    const next = byId('crLogNext');
    if (prev) prev.disabled = offset <= 0;
    if (next) next.disabled = offset + limit >= total;
    updateLogFilterSummary();
  }

  let boardCol = 'non_routine';

  const BOARD_LABELS = {
    non_routine: 'Non-Routine',
    lessons_learned: 'Lessons Learned',
    known_issue: 'Known Issues',
    moc: 'MOC',
    pressing_point: 'Pressing Points',
    work_order: 'Work Orders',
    operating_issue: 'Operating Issues',
  };
  function boardLabel(kind) {
    return BOARD_LABELS[kind] || kind || 'Item';
  }
  function renderBoardCard(item, kind) {
    const key = kind || item.board_kind || item.note_kind || '';
    return `<div class="wos-ops-item">
      <strong>${esc(item.title || item.summary || 'Item')}</strong>
      <span class="wos-cr-pill">${esc(boardLabel(key))}</span>
      ${item.priority || item.urgency ? `<span class="wos-cr-pill">${esc(item.priority || item.urgency)}</span>` : ''}
      ${item.pinned ? '<span class="wos-cr-pill">Pinned</span>' : ''}
      <p class="wos-cr-detail">${esc(item.description || item.body_text || '')}</p>
    </div>`;
  }

  async function refreshBoard() {
    const kindFilter = byId('crBoardKindFilter')?.value || '';
    const kanban = byId('crBoardKanban');
    if (kanban && !kindFilter) {
      const cols = [
        { key: 'non_routine', title: 'Non-Routine', source: 'board' },
        { key: 'lessons_learned', title: 'Lessons Learned', source: 'notes' },
        { key: 'known_issue', title: 'Known Issues', source: 'notes' },
        { key: 'moc', title: 'MOC', source: 'notes' },
        { key: 'pressing_point', title: 'Pressing Points', source: 'board' },
      ];
      const html = [];
      for (const col of cols) {
        let cards = '';
        if (col.source === 'notes') {
          const r = await api('/notes', 'GET', null, {
            station_id: current.station.id,
            note_kind: col.key,
            open_only: 'true',
          });
          cards = (r.notes || []).map((n) => renderBoardCard(n, col.key)).join('') || '<p class="wos-ops-muted">None open.</p>';
        } else {
          const r = await api('/board', 'GET', null, {
            station_id: current.station.id,
            open_only: 'true',
            board_kind: col.key,
          });
          cards = (r.items || []).map((i) => renderBoardCard(i, col.key)).join('') || '<p class="wos-ops-muted">None open.</p>';
        }
        html.push(`<div class="wos-cr-board-col" data-col="${esc(col.key)}"><h4>${esc(col.title)}</h4>${cards}</div>`);
      }
      kanban.innerHTML = html.join('');
      if (byId('crBoardList')) byId('crBoardList').innerHTML = '';
      return;
    }
    const col = boardCol || kindFilter || 'non_routine';
    if (['lessons_learned', 'known_issue', 'moc'].includes(col)) {
      const r = await api('/notes', 'GET', null, { station_id: current.station.id, note_kind: col, open_only: 'true' });
      const body = r.notes?.length
        ? r.notes.map((n) => renderBoardCard(n, col)).join('')
        : '<p>No open items in this category.</p>';
      if (kanban) kanban.innerHTML = `<div class="wos-cr-board-col"><h4>${esc(boardLabel(col))}</h4>${body}</div>`;
      else byId('crBoardList').innerHTML = body;
      return;
    }
    const q = { station_id: current.station.id, open_only: 'true' };
    if (col === 'pressing_point' || col === 'non_routine' || col === 'work_order' || col === 'operating_issue') {
      q.board_kind = col;
    } else if (kindFilter) q.board_kind = kindFilter;
    const r = await api('/board', 'GET', null, q);
    const body = r.items.length
      ? r.items
          .map(
            (i) => `<div class="wos-ops-item ${i.priority === 'Urgent' ? 'wos-cr-urgent' : ''}">
          <strong>${esc(i.title)}</strong>
          <span class="wos-cr-pill">${esc(boardLabel(i.board_kind || 'operating_issue'))}</span>
          <span class="wos-cr-pill">${esc(i.status)}</span>
          <span class="wos-cr-pill">${esc(i.priority)}</span>
          ${i.pinned ? '<span class="wos-cr-pill">Pinned</span>' : ''}
          <p class="wos-cr-detail">${esc(i.description || '')}</p>
          <small>Owner: ${esc(i.owner_email || 'Unassigned')}</small>
          ${
            i.status !== 'Resolved'
              ? `<form data-cr-board-action="${esc(i.id)}" class="wos-ops-row"><label>Resolution note<input name="resolution_note" maxlength="500"></label><button type="submit" ${can('control_room_board_manage') ? '' : 'disabled'}>Resolve</button></form>`
              : ''
          }
        </div>`
          )
          .join('')
      : '<p>No board issues for this category.</p>';
    if (kanban) kanban.innerHTML = `<div class="wos-cr-board-col"><h4>${esc(boardLabel(col))}</h4>${body}</div>`;
    else if (byId('crBoardList')) byId('crBoardList').innerHTML = body;
  }

  // ---- Employee multi-select (meta.directory + meta.roster) ----
  const empMulti = {};

  function employeeMap() {
    const byEmail = new Map();
    (meta.roster || []).forEach((m) => {
      if (m.employee_email) byEmail.set(String(m.employee_email).toLowerCase(), m.employee_name || m.employee_email);
    });
    (meta.directory || []).forEach((d) => {
      const em = d.email || d.userPrincipalName || d.mail;
      if (!em) return;
      const key = String(em).toLowerCase();
      if (!byEmail.has(key)) byEmail.set(key, d.display_name || d.name || em);
    });
    return byEmail;
  }

  function ensureEmpMultiStyle() {
    if (document.getElementById('crEmpMultiStyle')) return;
    const st = document.createElement('style');
    st.id = 'crEmpMultiStyle';
    st.textContent =
      '.wos-emp-multi{position:relative;display:block}' +
      '.wos-emp-chips{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:4px}' +
      '.wos-emp-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:12px;background:rgba(127,127,127,.2);font-size:12px}' +
      '.wos-emp-chip [data-emp-rm]{cursor:pointer;font-weight:700}' +
      '.wos-emp-results{position:absolute;z-index:30;left:0;right:0;max-height:220px;overflow:auto;background:var(--wos-surface,#fff);color:inherit;border:1px solid rgba(127,127,127,.4);border-radius:6px}' +
      '.wos-emp-opt{padding:6px 8px;cursor:pointer;font-size:13px}' +
      '.wos-emp-opt:hover,.wos-emp-opt.is-selected{background:rgba(127,127,127,.18)}';
    document.head.appendChild(st);
  }

  function syncEmpMultiHidden(id) {
    if (id !== 'crTaskAssigneesMulti') return;
    const sel = byId('crTaskAssignees');
    const set = empMulti[id]?.set;
    if (!sel || !set) return;
    [...sel.options].forEach((o) => {
      o.selected = set.has(o.value);
    });
  }

  function renderEmpMulti(id) {
    const st = empMulti[id];
    const root = byId(id);
    if (!st || !root) return;
    const names = employeeMap();
    const chips = root.querySelector('.wos-emp-chips');
    if (!chips) return;
    chips.innerHTML = [...st.set]
      .map(
        (em) =>
          `<span class="wos-emp-chip">${esc(names.get(em) || em)}<span role="button" tabindex="0" aria-label="Remove" data-emp-rm="${esc(em)}">×</span></span>`
      )
      .join('');
    const res = root.querySelector('.wos-emp-results');
    if (!res.hidden) {
      const q = root.querySelector('.wos-emp-search').value.trim().toLowerCase();
      const matches = [...names.entries()]
        .filter(([em, nm]) => !q || em.includes(q) || String(nm).toLowerCase().includes(q))
        .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
        .slice(0, 50);
      res.innerHTML = matches.length
        ? matches
            .map(
              ([em, nm]) =>
                `<div class="wos-emp-opt ${st.set.has(em) ? 'is-selected' : ''}" role="option" aria-selected="${st.set.has(em)}" data-emp-add="${esc(em)}">${st.set.has(em) ? '✓ ' : ''}${esc(nm)}${nm !== em ? ' · ' + esc(em) : ''}</div>`
            )
            .join('')
        : '<div class="wos-emp-opt wos-ops-muted">No matches</div>';
    }
    syncEmpMultiHidden(id);
  }

  function mountEmpMulti(containerId) {
    const root = byId(containerId);
    if (!root) return;
    ensureEmpMultiStyle();
    if (!empMulti[containerId]) empMulti[containerId] = { set: new Set() };
    if (root.dataset.empReady !== '1') {
      root.dataset.empReady = '1';
      root.innerHTML =
        '<div class="wos-emp-chips"></div><input type="search" class="wos-emp-search" placeholder="Search name or email…" autocomplete="off"><div class="wos-emp-results" role="listbox" hidden></div>';
      const input = root.querySelector('.wos-emp-search');
      const res = root.querySelector('.wos-emp-results');
      const open = () => {
        res.hidden = false;
        renderEmpMulti(containerId);
      };
      input.addEventListener('focus', open);
      input.addEventListener('input', open);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') res.hidden = true;
        if (e.key === 'Enter') e.preventDefault();
      });
      root.addEventListener('click', (e) => {
        e.preventDefault(); // stop enclosing <label> from re-targeting the click
        const add = e.target.closest('[data-emp-add]');
        const rm = e.target.closest('[data-emp-rm]');
        const set = empMulti[containerId].set;
        if (add) {
          const em = add.dataset.empAdd;
          if (set.has(em)) set.delete(em);
          else set.add(em);
          renderEmpMulti(containerId);
        } else if (rm) {
          set.delete(rm.dataset.empRm);
          renderEmpMulti(containerId);
        }
      });
      document.addEventListener('click', (e) => {
        if (!root.contains(e.target)) res.hidden = true;
      });
    }
    renderEmpMulti(containerId);
  }

  function getEmpMultiValues(id) {
    return [...(empMulti[id]?.set || [])];
  }

  function setEmpMultiValues(id, emails) {
    if (!empMulti[id]) empMulti[id] = { set: new Set() };
    empMulti[id].set = new Set(
      (emails || [])
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    );
    renderEmpMulti(id);
  }

  function fillEmployeeSelectors() {
    const byEmail = employeeMap();
    const opts = [...byEmail.entries()]
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
      .map(([email, name]) => `<option value="${esc(email)}">${esc(name)}${name !== email ? ' · ' + esc(email) : ''}</option>`)
      .join('');
    const fill = (id, placeholder) => {
      const el = byId(id);
      if (!el) return;
      const cur = el.value;
      el.innerHTML = `<option value="">${esc(placeholder)}</option>${opts}`;
      if (cur && [...el.options].some((o) => o.value === cur)) el.value = cur;
    };
    fill('crHoDeparting', 'Select operator');
    fill('crHoIncoming', 'Select operator');
    fill('crBoardOwner', 'Unassigned');
    fill('crActOwner', 'Unassigned');
    fill('crRosterEmployee', 'Select employee');
    fill('crLogFilterSubmitter', 'Anyone');
    const taskSel = byId('crTaskAssignees');
    if (taskSel) {
      const selected = new Set([...taskSel.selectedOptions].map((o) => o.value));
      taskSel.innerHTML = opts;
      [...taskSel.options].forEach((o) => {
        if (selected.has(o.value)) o.selected = true;
      });
    }
    document.querySelectorAll('[data-emp-multi]').forEach((el) => {
      if (el.id) mountEmpMulti(el.id);
    });
  }

  function addHoWoRow(pre = {}) {
    const tb = byId('crHoWoTable')?.querySelector('tbody');
    if (!tb) return;
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input name="wo_number" value="${esc(pre.wo_number || '')}" maxlength="80"></td>
      <td><input name="description" value="${esc(pre.description || '')}" maxlength="500"></td>
      <td><button type="button" data-cr-rm-row>Remove</button></td>`;
    tb.appendChild(tr);
  }

  function addHoUnitRow(pre = {}) {
    const tb = byId('crHoUnitTable')?.querySelector('tbody');
    if (!tb) return;
    const units = (meta.units || [])
      .filter((u) => !stationId || u.station_id === stationId)
      .map((u) => `<option value="${esc(u.id)}" ${pre.unit_id === u.id ? 'selected' : ''}>${esc(u.name)}</option>`)
      .join('');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><select name="unit_id"><option value="">Select unit</option>${units}</select></td>
      <td><input name="fluffed" value="${esc(pre.fluffed || '')}" maxlength="120"></td>
      <td><input name="oberlin" value="${esc(pre.oberlin || '')}" maxlength="120"></td>
      <td><input name="bypasses" value="${esc(pre.bypasses || '')}" maxlength="120"></td>
      <td><input name="notes" value="${esc(pre.notes || '')}" maxlength="500"></td>
      <td><button type="button" data-cr-rm-row>Remove</button></td>`;
    tb.appendChild(tr);
  }

  function collectHoWorkOrders() {
    const rows = [];
    byId('crHoWoTable')
      ?.querySelectorAll('tbody tr')
      .forEach((tr) => {
        const wo_number = tr.querySelector('[name=wo_number]')?.value || '';
        const description = tr.querySelector('[name=description]')?.value || '';
        if (String(wo_number).trim() || String(description).trim()) rows.push({ wo_number, description });
      });
    return rows;
  }

  function collectHoUnitConditions() {
    const rows = [];
    byId('crHoUnitTable')
      ?.querySelectorAll('tbody tr')
      .forEach((tr) => {
        const unit_id = tr.querySelector('[name=unit_id]')?.value || null;
        const unit = (meta.units || []).find((u) => u.id === unit_id);
        const fluffed = tr.querySelector('[name=fluffed]')?.value || '';
        const oberlin = tr.querySelector('[name=oberlin]')?.value || '';
        const bypasses = tr.querySelector('[name=bypasses]')?.value || '';
        const notes = tr.querySelector('[name=notes]')?.value || '';
        if (unit_id || fluffed || oberlin || bypasses || notes) {
          rows.push({
            unit_id: unit_id || null,
            unit_name_snapshot: unit?.name || '',
            maintainx_asset_id: unit?.maintainx_asset_id || null,
            maintainx_asset_label_snapshot: unit?.maintainx_asset_label || unit?.name || null,
            fluffed,
            oberlin,
            bypasses,
            notes,
          });
        }
      });
    return rows;
  }

  const NOTE_ONLY_KINDS = ['pressing_point', 'lessons_learned', 'known_issue', 'moc', 'important_info'];

  async function refreshNotes() {
    const filter = byId('crNotesKindFilter')?.value || '';
    const closed = filter === 'closed';
    const actOnly = filter === 'act_short' || filter === 'act_long';
    const noteOnly = NOTE_ONLY_KINDS.includes(filter);
    const noteList = byId('crNoteList');
    if (actOnly) {
      if (noteList) noteList.innerHTML = '';
    } else {
      const q = { station_id: current.station.id, open_only: closed ? 'false' : 'true' };
      if (noteOnly) q.note_kind = filter;
      const r = await api('/notes', 'GET', null, q);
      const notes = (r.notes || []).filter((n) => !closed || String(n.status || '').toLowerCase() === 'closed');
      if (noteList)
        noteList.innerHTML = notes.length
          ? notes
              .map(
                (n) => `<div class="wos-ops-item">
          <strong>${esc(n.title)}</strong>
          <span class="wos-cr-pill">${esc(n.note_kind)}</span>
          <span class="wos-cr-pill">${esc(n.urgency)}</span>
          ${n.pinned ? '<span class="wos-cr-pill">Pinned</span>' : ''}
          ${n.requires_ack ? '<span class="wos-cr-pill">Ack required</span>' : ''}
          ${n.audience_scope === 'control_room' ? '<span class="wos-cr-pill">Control Room-wide</span>' : ''}
          <p class="wos-cr-detail">${esc(n.body_text || '')}</p>
          <small>${esc(n.created_by)} · ${esc(format(n.created_at))}</small>
          ${n.status === 'Closed' ? '' : `<div><button class="wos-cr-small-btn" data-cr-note-close="${esc(n.id)}" ${can('control_room_board_manage') || can('control_room_supervisor') ? '' : 'disabled'}>Close</button></div>`}
        </div>`
              )
              .join('')
          : '<p>No open station notes.</p>';
    }
    if (noteOnly) {
      if (byId('crActList')) byId('crActList').innerHTML = '';
      return;
    }
    await refreshAct({
      horizon: filter === 'act_short' ? 'short' : filter === 'act_long' ? 'long' : null,
      closed,
    });
  }

  async function refreshAct(opts = {}) {
    const host = byId('crActList');
    if (!host) return;
    const q = { station_id: current.station.id, open_only: opts.closed ? 'false' : 'true' };
    if (opts.horizon) q.horizon = opts.horizon;
    const r = await api('/act-items', 'GET', null, q);
    const items = (r.items || []).filter((a) => !opts.closed || String(a.status || '').toLowerCase() === 'completed');
    host.innerHTML = items.length
      ? items
          .map(
            (a) => `<div class="wos-ops-item ${a.urgency === 'Urgent' ? 'wos-cr-urgent' : ''}">
          <strong>${esc(a.title)}</strong>
          <span class="wos-cr-pill">${esc(a.horizon)}-term</span>
          <span class="wos-cr-pill">${esc(a.urgency)}</span>
          <span class="wos-cr-pill">${esc(a.status)}</span>
          ${a.overdue ? '<span class="wos-cr-pill">Overdue</span>' : ''}
          <p class="wos-cr-detail">${esc(a.details || '')}</p>
          <small>Owner: ${esc(a.owner_email || 'Unassigned')} · Due: ${esc(format(a.due_at))}</small>
          ${a.status === 'Completed' ? '' : `<div><button class="wos-cr-small-btn" data-cr-act-complete="${esc(a.id)}" ${can('control_room_task_manage') ? '' : 'disabled'}>Complete</button></div>`}
        </div>`
          )
          .join('')
      : '<p>No active ACT items.</p>';
  }

  // ---- Handover: latest cards, draft + autosave ----
  function renderLatestHandoverCards(host, summary) {
    if (!host) return;
    const cards = [
      ['Latest handover', summary?.latest],
      ['Last Day shift', summary?.day],
      ['Last Night shift', summary?.night],
    ];
    host.innerHTML = cards
      .map(([title, h]) =>
        h
          ? `<div class="wos-ops-card"><h4>${esc(title)}</h4>
          <strong>${esc(format(h.submitted_at || h.outgoing_at))}${h.shift_label ? ' · ' + esc(h.shift_label) : ''}</strong>
          <p class="wos-ops-muted">Departing: ${esc(h.departing_operator_email || h.outgoing_by || '—')} · Incoming: ${esc(h.incoming_operator_email || '—')}</p>
          <p class="wos-cr-detail">${esc(h.outgoing_note || '')}</p>
          <span class="wos-cr-pill">${h.incoming_ack_at || h.incoming_ack_by ? 'Acknowledged' : 'Awaiting acknowledgement'}</span>
          <div class="wos-ops-row">
            ${!h.incoming_ack_by ? `<button type="button" class="wos-cr-small-btn" data-cr-handover="${esc(h.id)}">Acknowledge receipt</button>` : ''}
            <button type="button" class="wos-cr-small-btn" data-cr-ho-print="${esc(h.id)}">Print handover</button>
          </div></div>`
          : `<div class="wos-ops-card"><h4>${esc(title)}</h4><p class="wos-ops-muted">None submitted yet.</p></div>`
      )
      .join('');
  }

  function setHandoverStatus(text, error = false) {
    const el = byId('crHandoverSaveStatus');
    if (!el) return;
    el.textContent = text;
    el.className = error ? 'wos-ops-error' : 'wos-ops-muted';
  }

  function collectHandoverSections() {
    const sections = {};
    byId('crHandoverForm')
      ?.querySelectorAll('[data-section-key]')
      .forEach((el) => {
        if (String(el.value || '').trim()) sections[el.dataset.sectionKey] = el.value;
      });
    return sections;
  }

  function collectHandoverBody() {
    const form = byId('crHandoverForm');
    const f = form ? formToData(form) : {};
    const sections = collectHandoverSections();
    const work_orders = collectHoWorkOrders();
    const unit_conditions = collectHoUnitConditions();
    return {
      outgoing_note: f.outgoing_note || '',
      departing_operator_email: f.departing_operator_email || null,
      incoming_operator_email: f.incoming_operator_email || null,
      shift_label: f.shift_label || null,
      outgoing_shift_id: current?.shift?.id || null,
      sections,
      work_orders,
      unit_conditions,
      payload: { draft_form: { sections, work_orders, unit_conditions } },
    };
  }

  function resetHandoverForm() {
    const form = byId('crHandoverForm');
    if (!form) return;
    form.reset();
    const wo = byId('crHoWoTable')?.querySelector('tbody');
    const un = byId('crHoUnitTable')?.querySelector('tbody');
    if (wo) wo.innerHTML = '';
    if (un) un.innerHTML = '';
    addHoWoRow();
    addHoUnitRow();
    handoverDirty = false;
    handoverLoadedKey = '';
  }

  function populateHandoverForm(d) {
    const form = byId('crHandoverForm');
    if (!form || !d) return;
    const set = (name, v) => {
      const el = form.elements[name];
      if (el && v != null) el.value = v;
    };
    set('outgoing_note', d.outgoing_note || '');
    set('departing_operator_email', d.departing_operator_email || '');
    set('incoming_operator_email', d.incoming_operator_email || '');
    set('shift_label', d.shift_label || '');
    const saved = (d.payload && d.payload.draft_form) || {};
    form.querySelectorAll('[data-section-key]').forEach((el) => {
      el.value = saved.sections?.[el.dataset.sectionKey] || '';
    });
    const wo = byId('crHoWoTable')?.querySelector('tbody');
    const un = byId('crHoUnitTable')?.querySelector('tbody');
    if (wo) wo.innerHTML = '';
    if (un) un.innerHTML = '';
    (saved.work_orders?.length ? saved.work_orders : [{}]).forEach((w) => addHoWoRow(w));
    (saved.unit_conditions?.length ? saved.unit_conditions : [{}]).forEach((u) => addHoUnitRow(u));
  }

  function applyDraftRecord(d) {
    handoverDraft = d || null;
    if (d) {
      const t = d.draft_updated_at ? new Date(d.draft_updated_at).toLocaleTimeString() : '';
      setHandoverStatus(`Draft loaded${t ? ' · last saved ' + t : ''} (rev ${d.draft_revision ?? 1})`);
    } else {
      setHandoverStatus('No draft loaded');
    }
  }

  async function ensureHandoverDraft() {
    if (handoverDraft?.id) return handoverDraft;
    const f = byId('crHandoverForm') ? formToData(byId('crHandoverForm')) : {};
    const r = await api('/handovers/draft', 'POST', {
      station_id: stationId,
      outgoing_shift_id: current?.shift?.id || null,
      shift_label: f.shift_label || null,
      departing_operator_email: f.departing_operator_email || null,
      incoming_operator_email: f.incoming_operator_email || null,
    });
    handoverDraft = r.draft;
    return handoverDraft;
  }

  function setHandoverConflict(serverDraft) {
    handoverConflict = serverDraft ? { server: serverDraft } : null;
    const actions = byId('crHandoverConflictActions');
    if (actions) actions.hidden = !handoverConflict;
  }

  /** Serialized draft save (PUT with draft_revision). */
  function saveHandoverDraftNow({ forceResolve = false } = {}) {
    clearTimeout(handoverSaveTimer);
    handoverSaveChain = handoverSaveChain
      .catch(() => {})
      .then(async () => {
        if (!stationId) return;
        if (handoverConflict && !forceResolve) {
          setHandoverStatus('Conflict — local changes preserved. Resolve before saving.', true);
          return;
        }
        setHandoverStatus('Saving draft…');
        try {
          const d = await ensureHandoverDraft();
          const expected =
            forceResolve && handoverConflict?.server
              ? handoverConflict.server.draft_revision
              : d.draft_revision;
          const r = await api('/handovers/draft/' + encodeURIComponent(d.id), 'PUT', {
            ...collectHandoverBody(),
            draft_revision: expected,
          });
          handoverDraft = r.draft || d;
          handoverDirty = false;
          setHandoverConflict(null);
          handoverLoadedKey = handoverDraft.id + ':' + handoverDraft.draft_revision;
          setHandoverStatus('Draft saved ' + new Date(r.saved_at || Date.now()).toLocaleTimeString());
        } catch (e) {
          if (e.code === 'DRAFT_REVISION_CONFLICT' && e.payload?.current) {
            // Preserve local form state; do not adopt server body or auto-overwrite.
            setHandoverConflict(e.payload.current);
            if (handoverDraft) handoverDraft.draft_revision = e.payload.current.draft_revision;
            setHandoverStatus('Conflict — local changes preserved. Resolve before saving.', true);
          } else if (e.code === 'DRAFT_NOT_FOUND') {
            handoverDraft = null;
            setHandoverConflict(null);
            setHandoverStatus('Draft no longer exists — next save will start a new draft', true);
          } else {
            setHandoverStatus('Draft not saved: ' + e.message, true);
          }
          throw e;
        }
      });
    return handoverSaveChain;
  }

  function scheduleHandoverAutosave() {
    handoverDirty = true;
    if (handoverConflict) {
      setHandoverStatus('Unsaved changes (conflict — resolve first)', true);
      return;
    }
    setHandoverStatus('Unsaved changes…');
    clearTimeout(handoverSaveTimer);
    handoverSaveTimer = setTimeout(() => {
      saveHandoverDraftNow().catch(() => {});
    }, 1500);
  }

  async function refreshHandovers() {
    const latest = await api('/handovers', 'GET', null, { latest: 'true', station_id: current.station.id }).catch(
      () => null
    );
    renderLatestHandoverCards(byId('crHandoverLatest'), latest);
    if (latest && !handoverDirty) {
      const d = latest.draft || null;
      const key = d ? d.id + ':' + d.draft_revision : '';
      if (key !== handoverLoadedKey) {
        applyDraftRecord(d);
        if (d) populateHandoverForm(d);
        handoverLoadedKey = key;
      }
    }
    const hq = { station_id: current.station.id, ...handoverHistoryFilters };
    if (Object.keys(handoverHistoryFilters).length) hq.submitted_only = 'true';
    const r = await api('/handovers', 'GET', null, hq);
    r.handovers = (r.handovers || []).filter((h) => !h.status || h.status === 'submitted');
    byId('crHandoverList').innerHTML = r.handovers.length
      ? r.handovers
          .map(
            (h) => `<div class="wos-ops-item">
          <strong>Shift handover · ${esc(format(h.outgoing_at))}</strong>
          <small>Departing: ${esc(h.departing_operator_email || h.outgoing_by)} · Incoming: ${esc(h.incoming_operator_email || h.incoming_ack_by || 'Awaiting acknowledgement')}${h.shift_label ? ' · ' + esc(h.shift_label) : ''}</small>
          <p class="wos-cr-detail">${esc(h.outgoing_note || '')}</p>
          <span class="wos-cr-pill">${esc(h.payload?.tasks?.length || 0)} carryover tasks</span>
          <span class="wos-cr-pill">${esc(h.payload?.board?.length || 0)} board items</span>
          <span class="wos-cr-pill">${esc(h.payload?.logs?.length || 0)} shift logs</span>
          <div class="wos-ops-row">
            ${!h.incoming_ack_by ? `<button class="wos-cr-small-btn" data-cr-handover="${esc(h.id)}">Acknowledge receipt</button>` : ''}
            <button class="wos-cr-small-btn" data-cr-ho-print="${esc(h.id)}">Print handover</button>
            <button class="wos-cr-small-btn" data-cr-upload="${esc(h.id)}">Upload handover sheet</button>
          </div>
        </div>`
          )
          .join('')
      : '<p>No handovers recorded.</p>';
  }

  async function refreshTasks() {
    const r = await api('/tasks', 'GET', null, { station_id: current.station.id });
    byId('crTaskList').innerHTML = r.tasks.length
      ? r.tasks
          .map((t) => {
            const overdue =
              t.eta_at &&
              new Date(t.eta_at) < new Date() &&
              t.status !== 'Completed' &&
              Number(t.progress_pct || 0) < 100;
            return `<div class="wos-ops-item">
            <strong>${esc(t.title)}</strong>
            <span class="wos-cr-pill">${esc(t.status)}</span>
            <span class="wos-cr-pill">${esc(t.priority)}</span>
            <span class="wos-cr-pill">${esc(t.progress_pct ?? 0)}%</span>
            ${overdue ? '<span class="wos-cr-pill">Overdue</span>' : ''}
            <p class="wos-cr-detail">${esc(t.description || '')}</p>
            <small>Owner: ${esc(t.assignee_email || 'Unassigned')} · Due: ${esc(format(t.due_at))} · ETA: ${esc(format(t.eta_at))}</small>
            ${
              t.status === 'Open' || t.status === 'In Progress'
                ? `<div>
                <button class="wos-cr-small-btn" data-cr-task="${esc(t.id)}" data-cr-state="In Progress">In progress</button>
                <button class="wos-cr-small-btn" data-cr-task-progress="${esc(t.id)}" data-pct="50">50%</button>
                <button class="wos-cr-small-btn" data-cr-task-progress="${esc(t.id)}" data-pct="100">Complete 100%</button>
              </div>`
                : ''
            }
          </div>`;
          })
          .join('')
      : '<p>There are no task records for this station.</p>';
  }

  async function refreshCoverage() {
    try {
      const cov = await api('/coverage-requests', 'GET', null, { station_id: stationId });
      byId('crCoverageList').innerHTML = cov.requests?.length
        ? cov.requests
            .map(
              (c) =>
                `<div class="wos-ops-item"><strong>${esc(c.work_date)} · ${esc(c.shift_window)}</strong><span class="wos-cr-pill">${esc(c.status)}</span><p class="wos-cr-detail">${esc(c.reason)}</p><small>${esc(c.requested_by)}</small></div>`
            )
            .join('')
        : '<p>No coverage requests.</p>';
    } catch (e) {
      if (byId('crCoverageList')) byId('crCoverageList').textContent = e.message;
    }
  }

  async function refreshImportantDates() {
    try {
      const r = await api('/important-dates', 'GET', null, { station_id: stationId });
      byId('crImportantDateList').innerHTML = r.dates?.length
        ? r.dates
            .map(
              (d) =>
                `<div class="wos-ops-item"><strong>${esc(d.title)}</strong><span class="wos-cr-pill">${esc(d.event_date)}</span>${d.category ? `<span class="wos-cr-pill">${esc(d.category)}</span>` : ''}<p class="wos-cr-detail">${esc(d.notes || '')}</p></div>`
            )
            .join('')
        : '<p>No important dates for this station.</p>';
    } catch (e) {
      if (byId('crImportantDateList')) byId('crImportantDateList').textContent = e.message;
    }
  }

  async function refreshCalendar() {
    await refreshImportantDates();
    await refreshCoverage();
  }

  async function refreshSupervisor() {
    if (!can('control_room_supervisor')) {
      byId('crSupervisorList').textContent = 'Supervisor permission required.';
      return;
    }
    const r = await api('/supervisor', 'GET', null, stationId ? { station_id: stationId } : {});
    byId('crSupervisorList').innerHTML =
      Object.entries(r.summary || {})
        .map(([key, val]) => `<div class="wos-ops-item"><strong>${esc(key.replaceAll('_', ' '))}</strong>${esc(val)}</div>`)
        .join('') +
      '<p class="wos-ops-muted">Source: ' +
      esc(r.data_origin) +
      ' · Checked ' +
      esc(format(r.observed_at)) +
      '</p>';
    const acks = r.outstanding_acknowledgements || [];
    byId('crOutstandingAcks').innerHTML = acks.length
      ? acks
          .map(
            (a) =>
              `<div class="wos-ops-item"><strong>${esc(a.summary)}</strong><span class="wos-cr-pill">${esc(a.priority)}</span><small>${esc(format(a.event_at))} · ${esc(a.created_by)}</small></div>`
          )
          .join('')
      : '<p>No outstanding acknowledgement-required items.</p>';
    try {
      const roster = await api('/roster', 'GET', null, { station_id: stationId });
      byId('crRosterList').innerHTML = roster.roster?.length
        ? roster.roster
            .map(
              (m) =>
                `<div class="wos-ops-item"><strong>${esc(m.employee_email)}</strong><span class="wos-cr-pill">${esc(m.roster_role)}</span></div>`
            )
            .join('')
        : '<p>No roster entries for this station.</p>';
    } catch (e) {
      byId('crRosterList').textContent = e.message;
    }
    const hoHost = byId('crSupervisorHandovers');
    if (hoHost && stationId) {
      try {
        const latest = await api('/handovers', 'GET', null, { latest: 'true', station_id: stationId });
        renderLatestHandoverCards(hoHost, latest);
      } catch (e) {
        hoHost.textContent = e.message;
      }
    }
    const ackHost = byId('crNoteAckReport');
    if (ackHost) {
      try {
        const rep = await api('/reports/note-acknowledgements', 'GET', null, stationId ? { station_id: stationId } : {});
        const rows = rep.report || [];
        ackHost.innerHTML = `<h3>Note acknowledgements</h3>${
          rows.length
            ? rows
                .map((x) => {
                  const who = (x.acknowledged || []).map((a) => a.user_email).filter(Boolean);
                  const pending = (x.pending || []).filter(Boolean);
                  return `<div class="wos-ops-item"><strong>${esc(x.note?.title || 'Note')}</strong><span class="wos-cr-pill">v${esc(x.note_version)}</span><span class="wos-cr-pill">${esc(x.acknowledged_count)} acknowledged</span><span class="wos-cr-pill">${esc(x.pending_count ?? pending.length)} pending</span><small>Acknowledged: ${esc(who.join(', ') || 'none')}</small><small>Pending: ${esc(pending.join(', ') || 'none')}</small></div>`;
                })
                .join('')
            : '<p>No acknowledgement-required notes.</p>'
        }`;
      } catch (e) {
        ackHost.textContent = e.message;
      }
    }
  }

  async function refreshSub() {
    if (!current?.station?.id) return;
    if (sub === 'logs') return refreshLogs();
    if (sub === 'board') return refreshBoard();
    if (sub === 'notes' || sub === 'act') return refreshNotes();
    if (sub === 'handover') return refreshHandovers();
    if (sub === 'tasks') return refreshTasks();
    if (sub === 'calendar') return refreshCalendar();
    if (sub === 'supervisor') return refreshSupervisor();
  }

  function init() {
    if (!byId('crStation')) return;
    if (!started) {
      started = true;
      byId('crStation').addEventListener('change', () => safe(changeStation));
      byId('crRefresh').addEventListener('click', () => safe(refresh));
      document.querySelectorAll('[data-cr-tab]').forEach((b) => b.addEventListener('click', () => toggleSub(b.dataset.crTab)));

      byId('crStartForm').addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          await api('/shifts/start', 'POST', {
            station_id: stationId,
            name: b.name,
            starts_at: new Date(b.starts_at).toISOString(),
            ends_at: new Date(b.ends_at).toISOString(),
          });
          e.target.reset();
          await refresh();
        });
      });

      byId('crLogForm').addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          if (!current?.shift) throw Error('Start shift before logging');
          const b = formToData(e.target);
          const els = e.target.elements;
          const asset = (meta.equipment?.assets || []).find((a) => String(a.mx_asset_id) === String(b.maintainx_asset_id || ''));
          const ongoing = !!els.ongoing?.checked;
          const startIso = localToIso(b.event_started_at);
          const endIso = ongoing ? undefined : localToIso(b.event_ended_at);
          if (!startIso) throw Error('Event start is required');
          if (endIso && new Date(endIso) < new Date(startIso)) throw Error('Event end cannot be before event start');
          const { event_started_at, event_ended_at, ongoing: _og, ...rest } = b;
          const payload = {
            ...rest,
            station_id: stationId,
            shift_id: current.shift.id,
            unit_id: b.unit_id || null,
            maintainx_asset_id: b.maintainx_asset_id || null,
            maintainx_asset_label: asset?.name || null,
            event_started_at: startIso,
            ongoing,
            follow_up: !!els.follow_up?.checked,
            carryover: !!els.carryover?.checked,
            requires_ack: !!els.requires_ack?.checked,
          };
          if (endIso) payload.event_ended_at = endIso;
          const created = await api('/logs', 'POST', payload);
          const assignees = getEmpMultiValues('crLogFollowAssignees');
          if (payload.follow_up && assignees.length && created?.log?.id) {
            try {
              const t = await api('/tasks', 'POST', {
                station_id: stationId,
                linked_log_id: created.log.id,
                title: 'Follow up: ' + b.summary,
                priority: b.priority || 'Normal',
                assignee_email: assignees[0],
              });
              if (t.task?.id) await api('/tasks/' + t.task.id + '/assignees', 'PUT', { emails: assignees });
            } catch (err) {
              note('Event posted, but follow-up task failed: ' + err.message, true);
            }
          }
          els.summary.value = '';
          els.details.value = '';
          if (els.event_ended_at) els.event_ended_at.value = '';
          if (els.ongoing) {
            els.ongoing.checked = false;
            if (els.event_ended_at) els.event_ended_at.disabled = false;
          }
          setEmpMultiValues('crLogFollowAssignees', []);
          fillNow('crLogStart');
          logOffset = 0;
          await refresh();
        });
      });

      // "Now" buttons for datetime-local inputs
      document.querySelectorAll('[data-cr-now]').forEach((btn) =>
        btn.addEventListener('click', () => {
          fillNow(btn.dataset.crNow);
          if (btn.dataset.crNow === 'crLogEnd' && byId('crLogOngoing')) byId('crLogOngoing').checked = false;
          if (byId('crLogEnd')) byId('crLogEnd').disabled = !!byId('crLogOngoing')?.checked;
        })
      );
      byId('crLogOngoing')?.addEventListener('change', (e) => {
        const end = byId('crLogEnd');
        if (!end) return;
        end.disabled = e.target.checked;
        if (e.target.checked) end.value = '';
      });
      fillNow('crLogStart', false);

      // Filters (never touches the create form)
      byId('crLogFiltersToggle')?.addEventListener('click', () => {
        const f = byId('crLogFilters');
        if (!f) return;
        f.hidden = !f.hidden;
        byId('crLogFiltersToggle').setAttribute('aria-expanded', String(!f.hidden));
      });
      byId('crLogFilters')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const b = formToData(e.target);
        logFilters = {
          from: localToIso(b.from),
          to: localToIso(b.to),
          customer: b.customer || undefined,
          location: b.location || undefined,
          category: b.category || undefined,
          unit_id: b.unit_id || undefined,
          priority: b.priority || undefined,
          created_by: b.created_by || undefined,
          maintainx_asset_id: b.maintainx_asset_id || undefined,
          shift_id: b.shift_id || undefined,
          ack: b.ack || undefined,
        };
        logOffset = 0;
        updateLogFilterSummary();
        safe(refreshLogs);
      });
      byId('crLogFiltersClear')?.addEventListener('click', () => {
        byId('crLogFilters')?.reset();
        logFilters = {};
        logOffset = 0;
        updateLogFilterSummary();
        safe(refreshLogs);
      });
      byId('crLogPrev')?.addEventListener('click', () => {
        logOffset = Math.max(0, logOffset - LOG_LIMIT);
        safe(refreshLogs);
      });
      byId('crLogNext')?.addEventListener('click', () => {
        if (logOffset + LOG_LIMIT < logTotal) logOffset += LOG_LIMIT;
        safe(refreshLogs);
      });

      byId('crPrintShiftLog')?.addEventListener('click', () =>
        safe(async () => {
          const doc = await api('/reports/shift-log-print', 'GET', null, {
            station_id: stationId,
            shift_id: current?.shift?.id || undefined,
          });
          const rows = (doc.logs || [])
            .map(
              (l) =>
                `<tr><td>${esc(format(l.event_started_at || l.event_at))}</td><td>${esc(l.category)}</td><td>${esc(l.priority)}</td><td>${esc(l.summary)}</td><td>${esc(l.customer_name || '')}</td><td>${esc(l.created_by)}</td></tr>`
            )
            .join('');
          openPrintWindow(
            'Shift log',
            `<h1>Shift log — ${esc(doc.station?.name || '')}</h1><p class="muted">Generated ${esc(format(doc.generated_at))}</p><table><thead><tr><th>When</th><th>Category</th><th>Priority</th><th>Summary</th><th>Customer</th><th>Author</th></tr></thead><tbody>${rows}</tbody></table>`
          );
        })
      );

      byId('crBoardAddOpen')?.addEventListener('click', () => {
        if (byId('crBoardModal')) byId('crBoardModal').hidden = false;
      });
      byId('crBoardModalClose')?.addEventListener('click', () => {
        if (byId('crBoardModal')) byId('crBoardModal').hidden = true;
      });
      byId('crBoardForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          const assignees = getEmpMultiValues('crBoardAssignees');
          await api('/board', 'POST', {
            ...b,
            station_id: stationId,
            unit_id: b.unit_id || null,
            pinned: e.target.elements.pinned?.checked || false,
            item_type: b.item_type || 'general',
            affected_units: b.affected_units || '',
            assignees,
          });
          e.target.reset();
          setEmpMultiValues('crBoardAssignees', []);
          if (byId('crBoardModal')) byId('crBoardModal').hidden = true;
          await refreshSub();
        });
      });
      byId('crBoardFilterApply')?.addEventListener('click', () => safe(refreshBoard));

      // Unified Notes & ACT workspace
      const syncNoteDueField = () => {
        const t = byId('crNoteItemType')?.value || '';
        const due = document.querySelector('#crNoteUnifiedForm [data-note-field="due"]');
        if (due) due.hidden = !String(t).startsWith('act_');
      };
      byId('crNoteItemType')?.addEventListener('change', syncNoteDueField);
      syncNoteDueField();
      byId('crNotesAddOpen')?.addEventListener('click', () => {
        if (byId('crNotesModal')) byId('crNotesModal').hidden = false;
        syncNoteDueField();
      });
      byId('crNotesModalClose')?.addEventListener('click', () => {
        if (byId('crNotesModal')) byId('crNotesModal').hidden = true;
      });
      byId('crNotesFilterApply')?.addEventListener('click', () => safe(refreshNotes));
      byId('crNotesKindFilter')?.addEventListener('change', () => safe(refreshNotes));
      byId('crNoteUnifiedForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          const type = b.item_type || 'pressing_point';
          const assignees = getEmpMultiValues('crNoteAssignees');
          const requires_ack = !!e.target.elements.requires_ack?.checked;
          const audience_scope = b.audience_scope || 'station';
          if (type === 'act_short' || type === 'act_long') {
            await api('/act-items', 'POST', {
              station_id: stationId,
              horizon: type === 'act_short' ? 'short' : 'long',
              title: b.title,
              details: b.body_text || '',
              urgency: b.urgency || 'Normal',
              due_at: localToIso(b.due_at) || null,
              owner_email: assignees[0] || null,
              assignees,
              requires_ack,
              audience_scope,
            });
          } else {
            await api('/notes', 'POST', {
              station_id: stationId,
              note_kind: type,
              title: b.title,
              body_text: b.body_text || '',
              urgency: b.urgency || 'Normal',
              pinned: !!e.target.elements.pinned?.checked,
              requires_ack,
              audience_scope,
              assignees,
            });
          }
          e.target.reset();
          setEmpMultiValues('crNoteAssignees', []);
          syncNoteDueField();
          if (byId('crNotesModal')) byId('crNotesModal').hidden = true;
          await refreshNotes();
          await checkMandatory();
        });
      });

      byId('crNoteForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          await api('/notes', 'POST', {
            ...b,
            station_id: stationId,
            pinned: e.target.elements.pinned?.checked || false,
          });
          e.target.reset();
          await refreshNotes();
        });
      });
      byId('crNoteList')?.addEventListener('click', (e) => {
        const b = e.target.closest('[data-cr-note-close]');
        if (!b) return;
        safe(async () => {
          await api('/notes/' + b.dataset.crNoteClose, 'PATCH', { status: 'Closed' });
          await refreshNotes();
        });
      });

      byId('crActForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          await api('/act-items', 'POST', {
            ...b,
            station_id: stationId,
            due_at: b.due_at ? new Date(b.due_at).toISOString() : null,
          });
          e.target.reset();
          await refreshNotes();
        });
      });
      byId('crActList')?.addEventListener('click', (e) => {
        const b = e.target.closest('[data-cr-act-complete]');
        if (!b) return;
        safe(async () => {
          await api('/act-items/' + b.dataset.crActComplete, 'PATCH', { status: 'Completed' });
          await refreshNotes();
        });
      });

      byId('crTaskForm').addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          const sel = byId('crTaskAssignees');
          const multi = getEmpMultiValues('crTaskAssigneesMulti');
          const emails = multi.length
            ? multi
            : sel
            ? [...sel.selectedOptions].map((o) => o.value).filter(Boolean)
            : String(b.assignee_emails || '')
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean);
          const created = await api('/tasks', 'POST', {
            title: b.title,
            description: b.description,
            priority: b.priority,
            station_id: stationId,
            due_at: b.due_at ? new Date(b.due_at).toISOString() : null,
            eta_at: b.eta_at ? new Date(b.eta_at).toISOString() : null,
            progress_pct: Number(b.progress_pct || 0),
            assignee_email: emails[0] || null,
          });
          if (emails.length && created.task?.id) {
            try {
              await api('/tasks/' + created.task.id + '/assignees', 'PUT', { emails });
            } catch {
              /* assignees table may be pending migration */
            }
          }
          e.target.reset();
          setEmpMultiValues('crTaskAssigneesMulti', []);
          await refreshSub();
        });
      });

      byId('crHandoverForm').addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          if (!current?.shift) throw Error('No active shift to hand over');
          const b = formToData(e.target);
          const complete = e.target.elements.complete_outgoing_shift?.checked || false;
          clearTimeout(handoverSaveTimer);
          if (handoverDraft?.id) {
            // Flush the form into the draft, then submit it with the latest revision.
            await saveHandoverDraftNow();
            await api('/handovers/draft/' + encodeURIComponent(handoverDraft.id) + '/submit', 'POST', {
              draft_revision: handoverDraft.draft_revision,
              complete_outgoing_shift: complete,
            });
          } else {
            await api('/handovers', 'POST', {
              station_id: stationId,
              outgoing_shift_id: current.shift.id,
              outgoing_note: b.outgoing_note,
              departing_operator_email: b.departing_operator_email || null,
              incoming_operator_email: b.incoming_operator_email || null,
              shift_label: b.shift_label || null,
              sections: collectHandoverSections(),
              work_orders: collectHoWorkOrders(),
              unit_conditions: collectHoUnitConditions(),
              complete_outgoing_shift: complete,
            });
          }
          handoverDraft = null;
          setHandoverStatus('Handover submitted');
          resetHandoverForm();
          await loadHandoverSectionFields();
          fillEmployeeSelectors();
          await refreshSub();
        });
      });
      byId('crHoWoAdd')?.addEventListener('click', () => addHoWoRow());
      byId('crHoUnitAdd')?.addEventListener('click', () => addHoUnitRow());
      byId('crHandoverForm')?.addEventListener('click', (e) => {
        const rm = e.target.closest('[data-cr-rm-row]');
        if (rm) {
          rm.closest('tr')?.remove();
          scheduleHandoverAutosave();
        }
      });
      // Autosave: debounced 1.5s after any edit
      ['input', 'change'].forEach((evt) =>
        byId('crHandoverForm')?.addEventListener(evt, (e) => {
          if (e.target.name === 'complete_outgoing_shift') return;
          scheduleHandoverAutosave();
        })
      );
      byId('crHandoverSaveDraft')?.addEventListener('click', () =>
        safe(async () => {
          await saveHandoverDraftNow({ forceResolve: !!handoverConflict });
        })
      );
      byId('crHandoverKeepLocal')?.addEventListener('click', () =>
        safe(async () => {
          if (!handoverConflict?.server) return;
          await saveHandoverDraftNow({ forceResolve: true });
        })
      );
      byId('crHandoverLoadServer')?.addEventListener('click', () =>
        safe(async () => {
          if (!handoverConflict?.server) return;
          const server = handoverConflict.server;
          applyDraftRecord(server);
          populateHandoverForm(server);
          handoverDraft = server;
          handoverDirty = false;
          setHandoverConflict(null);
          handoverLoadedKey = server.id + ':' + server.draft_revision;
          setHandoverStatus('Loaded server draft (rev ' + (server.draft_revision ?? 1) + ')');
        })
      );
      byId('crHandoverDiscardDraft')?.addEventListener('click', () =>
        safe(async () => {
          clearTimeout(handoverSaveTimer);
          await handoverSaveChain.catch(() => {});
          if (handoverDraft?.id) {
            if (!global.confirm('Discard this handover draft?')) return;
            await api('/handovers/draft/' + encodeURIComponent(handoverDraft.id), 'DELETE');
          }
          handoverDraft = null;
          setHandoverConflict(null);
          resetHandoverForm();
          setHandoverStatus('Draft discarded');
          await refreshHandovers();
        })
      );
      byId('crHandoverHistoryFilters')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const b = formToData(e.target);
        handoverHistoryFilters = {};
        if (b.from) handoverHistoryFilters.from = new Date(b.from + 'T00:00:00').toISOString();
        if (b.to) handoverHistoryFilters.to = new Date(b.to + 'T23:59:59').toISOString();
        if (b.shift_label) handoverHistoryFilters.shift_label = b.shift_label;
        if (b.ack) handoverHistoryFilters.ack = b.ack;
        safe(refreshHandovers);
      });
      document.querySelectorAll('[data-cr-board-col]').forEach((btn) =>
        btn.addEventListener('click', () => {
          boardCol = btn.dataset.crBoardCol;
          document.querySelectorAll('[data-cr-board-col]').forEach((b) => b.classList.toggle('is-active', b === btn));
          safe(refreshBoard);
        })
      );

      byId('crCoverageForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          await api('/coverage-requests', 'POST', { ...b, station_id: stationId });
          e.target.reset();
          await refreshCalendar();
        });
      });
      byId('crImportantDateForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          await api('/important-dates', 'POST', {
            ...b,
            station_id: stationId,
            ends_on: b.ends_on || null,
          });
          e.target.reset();
          await refreshImportantDates();
        });
      });
      byId('crPrintOutstandingAcks')?.addEventListener('click', () =>
        safe(async () => {
          const r = await api('/reports/outstanding-acks', 'GET', null, { station_id: stationId });
          const rows = (r.rows || r.items || [])
            .map(
              (a) =>
                `<tr><td>${esc(format(a.event_at))}</td><td>${esc(a.priority)}</td><td>${esc(a.summary)}</td><td>${esc(a.created_by)}</td></tr>`
            )
            .join('');
          openPrintWindow(
            'Outstanding acknowledgements',
            `<h1>Outstanding acknowledgements</h1><table><thead><tr><th>When</th><th>Priority</th><th>Summary</th><th>Author</th></tr></thead><tbody>${rows || '<tr><td colspan="4">None</td></tr>'}</tbody></table>`
          );
        })
      );
      byId('crRosterForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          await api('/roster', 'POST', { ...b, station_id: stationId });
          e.target.reset();
          await refreshSupervisor();
        });
      });

      byId('crLogList').addEventListener('click', (e) => {
        const a = e.target.closest('[data-cr-ack]');
        const f = e.target.closest('[data-cr-follow]');
        if (a)
          safe(async () => {
            await api('/logs/' + a.dataset.crAck + '/ack', 'POST', {});
            note('Acknowledged with your authenticated identity');
            await refreshLogs();
          });
        if (f)
          safe(async () => {
            const item = f.closest('tr, .wos-ops-item');
            const title = item?.querySelector('[data-cr-summary], strong')?.textContent || 'Follow-up';
            await api('/tasks', 'POST', {
              station_id: stationId,
              linked_log_id: f.dataset.crFollow,
              title: 'Follow up: ' + title,
              priority: 'Attention',
            });
            note('Follow-up created in shared WOS task store');
          });
      });

      byId('crTaskList').addEventListener('click', (e) => {
        const b = e.target.closest('[data-cr-task]');
        const p = e.target.closest('[data-cr-task-progress]');
        if (b)
          safe(async () => {
            await api('/tasks/' + b.dataset.crTask, 'PATCH', { status: b.dataset.crState });
            await refreshSub();
          });
        if (p)
          safe(async () => {
            const pct = Number(p.dataset.pct || 0);
            try {
              await api('/tasks/' + p.dataset.crTaskProgress + '/progress', 'PATCH', {
                progress_pct: pct,
                status: pct >= 100 ? 'Completed' : 'In Progress',
              });
            } catch {
              await api('/tasks/' + p.dataset.crTaskProgress, 'PATCH', {
                status: pct >= 100 ? 'Completed' : 'In Progress',
              });
            }
            await refreshSub();
          });
      });

      byId('crBoardList').addEventListener('submit', (e) => {
        const form = e.target.closest('[data-cr-board-action]');
        if (!form) return;
        e.preventDefault();
        safe(async () => {
          await api('/board/' + form.dataset.crBoardAction, 'PATCH', {
            status: 'Resolved',
            resolution_note: new FormData(form).get('resolution_note'),
          });
          await refreshSub();
        });
      });

      const onHandoverClick = (e) => {
        const b = e.target.closest('[data-cr-handover]');
        const u = e.target.closest('[data-cr-upload]');
        const p = e.target.closest('[data-cr-ho-print]');
        if (b)
          safe(async () => {
            await api('/handovers/' + b.dataset.crHandover + '/ack', 'POST', {});
            await refreshSub();
          });
        if (p)
          safe(async () => {
            const doc = await api('/handovers/' + p.dataset.crHoPrint + '/print');
            const sections = (doc.sections || [])
              .map((s) => `<h3>${esc(s.section_label)}</h3><p>${esc(s.body_text).replace(/\n/g, '<br>')}</p>`)
              .join('');
            const woRows = (doc.work_orders || [])
              .map((w) => `<tr><td>${esc(w.wo_number)}</td><td>${esc(w.description)}</td><td>${esc(w.maintainx_wo_label_snapshot || w.maintainx_wo_id || '')}</td></tr>`)
              .join('');
            const unitRows = (doc.unit_conditions || [])
              .map(
                (u) =>
                  `<tr><td>${esc(u.unit_name_snapshot)}</td><td>${esc(u.fluffed)}</td><td>${esc(u.oberlin)}</td><td>${esc(u.bypasses)}</td><td>${esc(u.notes)}</td></tr>`
              )
              .join('');
            const payload = doc.handover?.payload || {};
            const carry =
              `<h3>Carry-forward</h3><ul>` +
              `<li>Non-routine: ${esc((payload.active_non_routine || []).length)}</li>` +
              `<li>ACT items: ${esc((payload.open_act_items || []).length)}</li>` +
              `<li>MOCs: ${esc((payload.open_mocs || []).length)}</li>` +
              `<li>Unresolved tasks: ${esc((payload.unfinished_tasks || []).length)}</li>` +
              `</ul>`;
            openPrintWindow(
              'Handover',
              `<h1>Station handover — ${esc(doc.station?.name || '')}</h1><p class="muted">${esc(format(doc.handover?.outgoing_at))} · ${esc(doc.handover?.shift_label || '')}</p><p><strong>Departing:</strong> ${esc(doc.handover?.departing_operator_email || doc.handover?.outgoing_by)} · <strong>Incoming:</strong> ${esc(doc.handover?.incoming_operator_email || '')}</p><p>${esc(doc.handover?.outgoing_note || '')}</p>${sections}<h3>Work orders</h3><table><thead><tr><th>WO #</th><th>Description</th><th>Snapshot</th></tr></thead><tbody>${woRows || '<tr><td colspan="3">None</td></tr>'}</tbody></table><h3>Unit conditions</h3><table><thead><tr><th>Unit</th><th>Fluffed</th><th>Oberlin</th><th>Bypasses</th><th>Notes</th></tr></thead><tbody>${unitRows || '<tr><td colspan="5">None</td></tr>'}</tbody></table>${carry}`
            );
          });
        if (u) {
          if (byId('opsHandoverId')) byId('opsHandoverId').value = u.dataset.crUpload;
          if (byId('opsHandoverLabel')) byId('opsHandoverLabel').value = 'Handover ' + String(u.dataset.crUpload).slice(0, 8) + '…';
          global.HubUnifiedOperations?.tab('overview');
          byId('opsHandoverUploader')?.scrollIntoView({ behavior: 'smooth' });
        }
      };
      ['crHandoverList', 'crHandoverLatest', 'crSupervisorHandovers'].forEach((id) =>
        byId(id)?.addEventListener('click', onHandoverClick)
      );

      // Mandatory note acknowledgement overlay + 60s poll
      byId('crMandatoryAckList')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-cr-mand-ack]');
        if (!btn) return;
        btn.disabled = true;
        safe(async () => {
          try {
            await api('/notes/' + encodeURIComponent(btn.dataset.crMandAck) + '/ack', 'POST', {
              note_version: Number(btn.dataset.noteVersion || 1),
              station_id: btn.dataset.station || undefined,
            });
          } catch (err) {
            btn.disabled = false;
            throw err;
          }
          const left = await checkMandatory();
          if (!left) await refresh();
        });
      });
      mandatoryTimer = setInterval(() => {
        if (!stationId || document.hidden) return;
        checkMandatory();
      }, 60000);
    }
    safe(refresh);
  }

  global.HubControlRoomUnified = { init, api, refresh };
})(window);
