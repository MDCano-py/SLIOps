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
  let sectionCatalog = [];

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
    if (!res.ok) throw new Error(value.error || value.message || value.code || `HTTP ${res.status}`);
    return value;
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
    const qe = byId('crQuickSubmit');
    if (qe) qe.disabled = !shift;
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

  function buildQuickEntryGrid() {
    const root = byId('crQuickEntry');
    if (!root || root.dataset.ready === '1') return;
    const cats = (meta.categories || []).filter((c) => c.active !== false);
    const catOpts = cats.map((c) => `<option value="${esc(c.label)}">${esc(c.label)}</option>`).join('');
    let html = `<table class="wos-cr-quick-table"><thead><tr><th>Customer</th><th>Location</th><th>Category</th><th>Priority</th><th>Summary</th><th>Ack?</th></tr></thead><tbody>`;
    for (let i = 0; i < 6; i++) {
      html += `<tr>
        <td><input name="customer_name" data-qe="${i}" maxlength="180"></td>
        <td><input name="location_label" data-qe="${i}" maxlength="180"></td>
        <td><select name="category" data-qe="${i}">${catOpts}</select></td>
        <td><select name="priority" data-qe="${i}"><option>Normal</option><option>Attention</option><option>Urgent</option></select></td>
        <td><input name="summary" data-qe="${i}" maxlength="1500" style="min-width:220px"></td>
        <td style="text-align:center"><input type="checkbox" name="requires_ack" data-qe="${i}" checked></td>
      </tr>`;
    }
    html += '</tbody></table>';
    root.innerHTML = html;
    root.dataset.ready = '1';
  }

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
      await refreshSub();
    } catch (e) {
      note(e.message, true);
    } finally {
      loading = false;
    }
  }

  async function changeStation() {
    stationId = byId('crStation').value;
    try {
      await loadMeta();
      current = await api('/current', 'GET', null, { station_id: stationId });
      setNumbers();
      await refreshSub();
    } catch (e) {
      note(e.message, true);
    }
  }

  async function refreshLogs() {
    const q = { station_id: current.station.id, ...logFilters };
    const r = await api('/logs', 'GET', null, q);
    byId('crLogList').innerHTML = r.logs.length
      ? r.logs
          .map(
            (l) => `<div class="wos-ops-item ${l.priority === 'Urgent' ? 'wos-cr-urgent' : ''}">
          <strong>${esc(l.summary)}</strong>
          <span class="wos-cr-pill">${esc(l.category)}</span>
          <span class="wos-cr-pill">${esc(l.priority)}</span>
          <span class="wos-cr-pill">${esc(l.created_by)}</span>
          <p class="wos-cr-detail">${esc(l.details || '')}</p>
          <small>${esc(format(l.event_at))}${l.customer_name ? ' · Customer: ' + esc(l.customer_name) : ''}${l.location_label ? ' · ' + esc(l.location_label) : ''}${l.maintainx_asset_label ? ' · Equipment: ' + esc(l.maintainx_asset_label) : ''}</small>
          <div>
            <button class="wos-cr-small-btn" data-cr-ack="${esc(l.id)}" ${can('control_room_acknowledge') ? '' : 'disabled'}>Acknowledge</button>
            <button class="wos-cr-small-btn" data-cr-follow="${esc(l.id)}" ${can('control_room_task_manage') ? '' : 'disabled'}>Create task</button>
          </div>
        </div>`
          )
          .join('')
      : '<p>No shift entries recorded for these filters.</p>';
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

  function fillEmployeeSelectors() {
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
    const taskSel = byId('crTaskAssignees');
    if (taskSel) {
      const selected = new Set([...taskSel.selectedOptions].map((o) => o.value));
      taskSel.innerHTML = opts;
      [...taskSel.options].forEach((o) => {
        if (selected.has(o.value)) o.selected = true;
      });
    }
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

  async function refreshNotes() {
    const r = await api('/notes', 'GET', null, { station_id: current.station.id, open_only: 'true' });
    byId('crNoteList').innerHTML = r.notes?.length
      ? r.notes
          .map(
            (n) => `<div class="wos-ops-item">
          <strong>${esc(n.title)}</strong>
          <span class="wos-cr-pill">${esc(n.note_kind)}</span>
          <span class="wos-cr-pill">${esc(n.urgency)}</span>
          ${n.pinned ? '<span class="wos-cr-pill">Pinned</span>' : ''}
          <p class="wos-cr-detail">${esc(n.body_text || '')}</p>
          <small>${esc(n.created_by)} · ${esc(format(n.created_at))}</small>
          <div><button class="wos-cr-small-btn" data-cr-note-close="${esc(n.id)}" ${can('control_room_board_manage') || can('control_room_supervisor') ? '' : 'disabled'}>Close</button></div>
        </div>`
          )
          .join('')
      : '<p>No open station notes.</p>';
  }

  async function refreshAct() {
    const r = await api('/act-items', 'GET', null, { station_id: current.station.id, open_only: 'true' });
    byId('crActList').innerHTML = r.items?.length
      ? r.items
          .map(
            (a) => `<div class="wos-ops-item ${a.urgency === 'Urgent' ? 'wos-cr-urgent' : ''}">
          <strong>${esc(a.title)}</strong>
          <span class="wos-cr-pill">${esc(a.horizon)}-term</span>
          <span class="wos-cr-pill">${esc(a.urgency)}</span>
          <span class="wos-cr-pill">${esc(a.status)}</span>
          ${a.overdue ? '<span class="wos-cr-pill">Overdue</span>' : ''}
          <p class="wos-cr-detail">${esc(a.details || '')}</p>
          <small>Owner: ${esc(a.owner_email || 'Unassigned')} · Due: ${esc(format(a.due_at))}</small>
          <div><button class="wos-cr-small-btn" data-cr-act-complete="${esc(a.id)}" ${can('control_room_task_manage') ? '' : 'disabled'}>Complete</button></div>
        </div>`
          )
          .join('')
      : '<p>No active ACT items.</p>';
  }

  async function refreshHandovers() {
    const r = await api('/handovers', 'GET', null, { station_id: current.station.id });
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
  }

  async function refreshSub() {
    if (!current?.station?.id) return;
    if (sub === 'logs') return refreshLogs();
    if (sub === 'board') return refreshBoard();
    if (sub === 'notes') return refreshNotes();
    if (sub === 'act') return refreshAct();
    if (sub === 'handover') return refreshHandovers();
    if (sub === 'tasks') return refreshTasks();
    if (sub === 'calendar') return refreshCalendar();
    if (sub === 'supervisor') return refreshSupervisor();
  }

  function collectQuickEntries() {
    const root = byId('crQuickEntry');
    if (!root) return [];
    const byRow = {};
    root.querySelectorAll('[data-qe]').forEach((el) => {
      const i = el.getAttribute('data-qe');
      byRow[i] = byRow[i] || {};
      if (el.type === 'checkbox') byRow[i][el.name] = el.checked;
      else byRow[i][el.name] = el.value;
    });
    return Object.values(byRow).filter((r) => String(r.summary || '').trim());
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
          const asset = (meta.equipment?.assets || []).find((a) => String(a.mx_asset_id) === String(b.maintainx_asset_id || ''));
          await api('/logs', 'POST', {
            ...b,
            station_id: stationId,
            shift_id: current.shift.id,
            unit_id: b.unit_id || null,
            maintainx_asset_id: b.maintainx_asset_id || null,
            maintainx_asset_label: asset?.name || null,
            follow_up: e.target.elements.follow_up.checked,
            carryover: e.target.elements.carryover.checked,
          });
          e.target.elements.summary.value = '';
          e.target.elements.details.value = '';
          await refresh();
        });
      });

      byId('crLogFilters')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const b = formToData(e.target);
        logFilters = {
          customer: b.customer || undefined,
          location: b.location || undefined,
          category: b.category || undefined,
          unit_id: b.unit_id || undefined,
          ack: b.ack || undefined,
        };
        safe(refreshLogs);
      });

      byId('crQuickSubmit')?.addEventListener('click', () =>
        safe(async () => {
          if (!current?.shift) throw Error('Start shift before quick entry');
          const entries = collectQuickEntries();
          if (!entries.length) throw Error('Enter at least one summary in the quick entry grid');
          await api('/logs/batch', 'POST', {
            station_id: stationId,
            shift_id: current.shift.id,
            entries: entries.map((e) => ({
              summary: e.summary,
              category: e.category || 'Operations',
              priority: e.priority || 'Normal',
              customer_name: e.customer_name || null,
              location_label: e.location_label || null,
              follow_up: !!e.requires_ack,
              requires_ack: !!e.requires_ack,
              shift_period: e.shift_period || null,
            })),
          });
          byId('crQuickEntry').dataset.ready = '0';
          buildQuickEntryGrid();
          note('Quick entries posted');
          await refreshLogs();
        })
      );

      byId('crPrintShiftLog')?.addEventListener('click', () =>
        safe(async () => {
          const doc = await api('/reports/shift-log-print', 'GET', null, {
            station_id: stationId,
            shift_id: current?.shift?.id || undefined,
          });
          const rows = (doc.logs || [])
            .map(
              (l) =>
                `<tr><td>${esc(format(l.event_at))}</td><td>${esc(l.category)}</td><td>${esc(l.priority)}</td><td>${esc(l.summary)}</td><td>${esc(l.customer_name || '')}</td><td>${esc(l.created_by)}</td></tr>`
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
          await api('/board', 'POST', {
            ...b,
            station_id: stationId,
            pinned: e.target.elements.pinned?.checked || false,
            item_type: b.item_type || 'general',
            affected_units: b.affected_units || '',
          });
          e.target.reset();
          if (byId('crBoardModal')) byId('crBoardModal').hidden = true;
          await refreshSub();
        });
      });
      byId('crBoardFilterApply')?.addEventListener('click', () => safe(refreshBoard));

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
          await refreshAct();
        });
      });
      byId('crActList')?.addEventListener('click', (e) => {
        const b = e.target.closest('[data-cr-act-complete]');
        if (!b) return;
        safe(async () => {
          await api('/act-items/' + b.dataset.crActComplete, 'PATCH', { status: 'Completed' });
          await refreshAct();
        });
      });

      byId('crTaskForm').addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          const b = formToData(e.target);
          const sel = byId('crTaskAssignees');
          const emails = sel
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
          await refreshSub();
        });
      });

      byId('crHandoverForm').addEventListener('submit', (e) => {
        e.preventDefault();
        safe(async () => {
          if (!current?.shift) throw Error('No active shift to hand over');
          const b = formToData(e.target);
          const sections = {};
          e.target.querySelectorAll('[data-section-key]').forEach((el) => {
            if (String(el.value || '').trim()) sections[el.dataset.sectionKey] = el.value;
          });
          await api('/handovers', 'POST', {
            station_id: stationId,
            outgoing_shift_id: current.shift.id,
            outgoing_note: b.outgoing_note,
            departing_operator_email: b.departing_operator_email || null,
            incoming_operator_email: b.incoming_operator_email || null,
            shift_label: b.shift_label || null,
            sections,
            work_orders: collectHoWorkOrders(),
            unit_conditions: collectHoUnitConditions(),
            complete_outgoing_shift: e.target.elements.complete_outgoing_shift?.checked || false,
          });
          e.target.reset();
          byId('crHoWoTable').querySelector('tbody').innerHTML = '';
          byId('crHoUnitTable').querySelector('tbody').innerHTML = '';
          addHoWoRow();
          addHoUnitRow();
          await loadHandoverSectionFields();
          fillEmployeeSelectors();
          await refreshSub();
        });
      });
      byId('crHoWoAdd')?.addEventListener('click', () => addHoWoRow());
      byId('crHoUnitAdd')?.addEventListener('click', () => addHoUnitRow());
      byId('crHandoverForm')?.addEventListener('click', (e) => {
        const rm = e.target.closest('[data-cr-rm-row]');
        if (rm) rm.closest('tr')?.remove();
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
            const item = f.closest('.wos-ops-item');
            const title = item?.querySelector('strong')?.textContent || 'Follow-up';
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

      byId('crHandoverList').addEventListener('click', (e) => {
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
      });
    }
    safe(refresh);
  }

  global.HubControlRoomUnified = { init, api, refresh };
})(window);
