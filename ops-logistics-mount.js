/**
 * Chemical Logistics — mountable Hub module (A17).
 * Scopes all DOM queries to a logistics root; uses the authenticated Hub session.
 * Standalone page and embedded Operations tab share this controller.
 */
(function (w) {
  'use strict';

  const PAGE_SIZE = 100;
  const PRODUCTS = ['N100', 'S200', 'S300', 'PC', 'MEDIA'];

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function dateAt(s) {
    return new Date(s + 'T12:00:00Z');
  }
  function dayString(dt) {
    return dt.toISOString().slice(0, 10);
  }
  function monday(day) {
    const d = dateAt(day);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return dayString(d);
  }
  function weekDates(wk) {
    return Array.from({ length: 7 }, (_, i) => {
      const d = dateAt(wk);
      d.setUTCDate(d.getUTCDate() + i);
      return dayString(d);
    });
  }
  function fmt(n) {
    return n == null ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 });
  }
  function siteProductKey(site, chemical) {
    return `${String(site || '').trim().toLowerCase()}::${String(chemical || '').trim().toUpperCase()}`;
  }

  function createController(root, options = {}) {
    if (!root) throw new Error('Chemical Logistics root element required');

    const $ = (sel) => {
      if (sel.startsWith('#')) return root.querySelector(sel);
      return root.querySelector(sel);
    };
    const identityEl = options.identityEl || document.getElementById('identity');

    let sites = [];
    let stops = [];
    let assignments = [];
    let version = 0;
    let published = false;
    let validatedCsv = null;
    let editable = false;
    let currentWeek = '';
    let dirty = false;
    let sitePage = 0;
    let mounted = true;
    const abort = new AbortController();
    const listeners = [];

    function on(el, evt, fn) {
      if (!el) return;
      el.addEventListener(evt, fn);
      listeners.push(() => el.removeEventListener(evt, fn));
    }

    function msg(s, error = false) {
      const el = $('#message') || $('[data-lg="message"]');
      if (!el) return;
      el.textContent = s;
      el.setAttribute('role', error ? 'alert' : 'status');
    }

    function markDirty(v = true) {
      dirty = v;
      const badge = $('#dirtyBadge') || $('[data-lg="dirty"]');
      if (badge) {
        badge.hidden = !dirty;
        badge.textContent = dirty ? 'Unsaved changes' : '';
      }
    }

    async function api(path, method = 'GET', data = null, query = {}) {
      const endpoint = new URL('./api/maintainx', location.href);
      endpoint.searchParams.set('path', '/hub/ops-intel' + path);
      Object.entries(query).forEach(([k, v]) => {
        if (v != null) endpoint.searchParams.set(k, v);
      });
      const response = await fetch(endpoint, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: data === null ? undefined : JSON.stringify(data),
        signal: abort.signal,
      });
      const value = await response.json().catch(() => ({ error: 'Invalid server response' }));
      if (!response.ok) {
        throw Object.assign(new Error(value.error || `HTTP ${response.status}`), {
          status: response.status,
          code: value.code,
        });
      }
      return value;
    }

    function setWrite(enabled) {
      editable = enabled;
      const ids = [
        'save',
        'publish',
        'assignSave',
        'assignClear',
        'preview',
        'import',
        'addStop',
        'stopSite',
        'stopCustomer',
        'stopChemical',
        'stopQty',
        'stopUnit',
        'stopNote',
        'stopDate',
        'assignDate',
        'assignKind',
        'assignEmail',
        'assignName',
        'source',
      ];
      for (const id of ids) {
        const el = $('#' + id) || $(`[data-lg="${id}"]`);
        if (!el) continue;
        const allow =
          enabled &&
          !(id === 'import' && !validatedCsv) &&
          !(id === 'publish' && published) &&
          !(published && ['save', 'assignSave', 'assignClear', 'addStop'].includes(id));
        if (el.tagName === 'FORM') {
          el.querySelectorAll('input,select,textarea,button').forEach((c) => {
            c.disabled = !allow && c.type !== 'hidden';
          });
        } else {
          el.disabled = !allow;
        }
      }
      const preview = $('#preview') || $('[data-lg="preview"]');
      if (preview) preview.disabled = false;
    }

    function filteredSites() {
      const q = (($('#search') || $('[data-lg="search"]') || {}).value || '').toLowerCase();
      const r = (($('#risk') || $('[data-lg="risk"]') || {}).value || 'all');
      const c = (($('#chemical') || $('[data-lg="chemical"]') || {}).value || 'all');
      return sites.filter(
        (s) =>
          (r === 'all' || s.risk === r) &&
          (c === 'all' || s.chemical === c) &&
          (s.site.toLowerCase().includes(q) || (s.customer || '').toLowerCase().includes(q))
      );
    }

    function renderSites() {
      const tbody = $('#sites') || $('[data-lg="sites"]');
      if (!tbody) return;
      const filtered = filteredSites();
      const total = filtered.length;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (sitePage >= pages) sitePage = pages - 1;
      const slice = filtered.slice(sitePage * PAGE_SIZE, sitePage * PAGE_SIZE + PAGE_SIZE);
      tbody.innerHTML = slice.length
        ? slice
            .map(
              (s) =>
                `<tr data-site-key="${esc(siteProductKey(s.site, s.chemical))}" data-site="${esc(s.site)}" data-chemical="${esc(s.chemical)}"><td><b>${esc(s.site)}</b><div class="subtle">${esc(s.customer || s.state || '')}</div></td><td>${esc(s.chemical)}</td><td>${fmt(s.current_gal)} / ${fmt(s.capacity_gal)}</td><td>${fmt(s.deliverable_gal)}</td><td>${s.days_until_empty === null ? '—' : esc(s.days_until_empty)}</td><td><span class="badge ${esc(s.risk)}">${esc(s.risk)}</span><div class="subtle">${esc((s.reason || []).join('; '))}</div></td></tr>`
            )
            .join('')
        : '<tr><td colspan="6" class="empty">No matching measurements</td></tr>';
      const due = sites.filter((s) => ['critical', 'schedule'].includes(s.risk)).length;
      const stale = sites.filter((s) => ['stale', 'unknown'].includes(s.risk)).length;
      const setText = (id, v) => {
        const el = $('#' + id) || $(`[data-lg="${id}"]`);
        if (el) el.textContent = v;
      };
      setText('statSites', String(sites.length));
      setText('statDue', String(due));
      setText('statStale', String(stale));
      const pager = $('#sitesPager') || $('[data-lg="sitesPager"]');
      if (pager) {
        pager.innerHTML = `Showing ${slice.length ? sitePage * PAGE_SIZE + 1 : 0}–${sitePage * PAGE_SIZE + slice.length} of ${total} <button type="button" data-lg-page="prev" ${sitePage <= 0 ? 'disabled' : ''}>Previous</button> <button type="button" data-lg-page="next" ${sitePage >= pages - 1 ? 'disabled' : ''}>Next</button>`;
      }
      const list = $('#sitesList') || $('[data-lg="sitesList"]');
      if (list) {
        const options = [];
        const seen = new Set();
        for (const s of sites) {
          const key = siteProductKey(s.site, s.chemical);
          if (seen.has(key)) continue;
          seen.add(key);
          options.push(
            `<option value="${esc(s.site)}" data-chemical="${esc(s.chemical)}" data-site-key="${esc(key)}">${esc(s.site)} · ${esc(s.chemical)}</option>`
          );
        }
        list.innerHTML = options.join('');
      }
    }

    function renderWeek() {
      const ds = weekDates(currentWeek);
      const allowed = ds.slice(0, 5);
      for (const id of ['stopDate', 'assignDate']) {
        const select = $('#' + id) || $(`[data-lg="${id}"]`);
        if (!select) continue;
        const previous = select.value;
        select.innerHTML = allowed
          .map(
            (day) =>
              `<option value="${day}">${dateAt(day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}</option>`
          )
          .join('');
        if (allowed.includes(previous)) select.value = previous;
      }
      const weekCards = $('#weekCards') || $('[data-lg="weekCards"]');
      if (weekCards) {
        weekCards.innerHTML = allowed
          .map((day) => {
            const dStops = stops.filter((s) => s.service_date === day);
            const people = assignments.filter((a) => a.service_date === day);
            const driver = people
              .filter((a) => a.assignment_kind === 'driver')
              .map((a) => a.display_name || a.user_email)
              .join(', ');
            const summary = {};
            dStops.forEach((s) => {
              const k = s.chemical + ' ' + s.uom;
              summary[k] = (summary[k] || 0) + Number(s.quantity);
            });
            return `<div class="day-card"><b>${dateAt(day).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })}</b><div class="subtle">Driver: <span class="${driver ? 'ok' : 'warning'}">${esc(driver || 'Not assigned')}</span></div>${
              dStops
                .map(
                  (s, i) =>
                    `<div class="stop"><strong>${esc(s.site)}</strong>${esc(s.customer || '')}<div>${esc(s.chemical)} · ${esc(s.quantity)} ${esc(s.uom)}${
                      !published && editable
                        ? ` <button type="button" class="remove" data-date="${day}" data-idx="${i}" aria-label="Remove delivery">Remove</button>`
                        : ''
                    }</div></div>`
                )
                .join('') || '<div class="empty">No scheduled stops</div>'
            }<div class="subtle">Loadout: ${esc(Object.entries(summary).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'None')}</div></div>`;
          })
          .join('');
      }
      const planStatus = $('#planStatus') || $('[data-lg="planStatus"]');
      if (planStatus) planStatus.textContent = published ? 'Published · locked' : `Draft · revision ${version}`;
      const statStops = $('#statStops') || $('[data-lg="statStops"]');
      if (statStops) statStops.textContent = String(stops.length);
      const emailBtn = $('#email') || $('[data-lg="email"]');
      const xlsxBtn = $('#xlsx') || $('[data-lg="xlsx"]');
      if (emailBtn) emailBtn.disabled = !published;
      if (xlsxBtn) xlsxBtn.disabled = !published;
      setWrite(editable && !published);
      for (const id of ['save', 'publish', 'assignSave', 'assignClear']) {
        const el = $('#' + id) || $(`[data-lg="${id}"]`);
        if (el) el.disabled = !editable || published;
      }
      const roster = $('#roster') || $('[data-lg="roster"]');
      if (roster) {
        roster.innerHTML =
          allowed
            .map((day) => {
              const a = assignments.filter((x) => x.service_date === day);
              return a.length
                ? `<div class="row">${day}: ${a
                    .map((x) => `${esc(x.display_name || x.user_email)} <span class="pill">${esc(x.assignment_kind)}</span>`)
                    .join(' · ')}</div>`
                : '';
            })
            .join('') || '<div class="empty">No roster assignments for the week</div>';
      }
    }

    function confirmDiscard() {
      if (!dirty) return true;
      return confirm('Discard unsaved delivery plan changes?');
    }

    async function loadWeek() {
      if (dirty && !confirmDiscard()) return;
      currentWeek = monday((($('#week') || $('[data-lg="week"]') || {}).value) || dayString(new Date()));
      const weekEl = $('#week') || $('[data-lg="week"]');
      if (weekEl) weekEl.value = currentWeek;
      try {
        const result = await api('/plan', 'GET', null, { week: currentWeek });
        stops = result.stops || [];
        assignments = result.assignments || [];
        version = result.plan.version;
        published = result.plan.status === 'published';
        markDirty(false);
        renderWeek();
        msg('Week loaded');
      } catch (e) {
        msg(e.message, true);
      }
    }

    async function refresh() {
      if (dirty && !confirmDiscard()) return;
      try {
        const [state, result] = await Promise.all([api('/status'), api('/sites')]);
        const schema = $('#schema') || $('[data-lg="schema"]');
        const setup = $('#setup') || $('[data-lg="setup"]');
        if (schema) {
          schema.textContent = state.logistics_ready ? 'Database ready' : 'Migration required';
          schema.className = 'badge ' + (state.logistics_ready ? 'watch' : 'critical');
        }
        if (setup) {
          setup.hidden = !!state.logistics_ready;
          if (!state.logistics_ready) {
            setup.textContent =
              'Logistics unavailable — ask an administrator to apply migration 020_ops_logistics.sql.';
          }
        }
        sites = result.sites || [];
        sitePage = 0;
        renderSites();
        await loadWeek();
      } catch (e) {
        const schema = $('#schema') || $('[data-lg="schema"]');
        const setup = $('#setup') || $('[data-lg="setup"]');
        if (schema) schema.textContent = 'Logistics unavailable — Retry';
        if (setup) {
          setup.hidden = false;
          setup.textContent = `Readiness failure: ${e.message}. Check migrations, database connectivity, and session permissions.`;
        }
        msg(e.message, true);
      }
    }

    function bind() {
      on($('#search') || $('[data-lg="search"]'), 'input', () => {
        sitePage = 0;
        renderSites();
      });
      on($('#risk') || $('[data-lg="risk"]'), 'change', () => {
        sitePage = 0;
        renderSites();
      });
      on($('#chemical') || $('[data-lg="chemical"]'), 'change', () => {
        sitePage = 0;
        renderSites();
      });
      on($('#sitesPager') || $('[data-lg="sitesPager"]'), 'click', (e) => {
        const btn = e.target.closest('[data-lg-page]');
        if (!btn) return;
        if (btn.dataset.lgPage === 'prev') sitePage = Math.max(0, sitePage - 1);
        if (btn.dataset.lgPage === 'next') sitePage += 1;
        renderSites();
      });
      on($('#loadWeek') || $('[data-lg="loadWeek"]'), 'click', () => loadWeek());
      on($('#refresh') || $('[data-lg="refresh"]'), 'click', () => refresh());
      on($('#source') || $('[data-lg="source"]'), 'change', () => {
        validatedCsv = null;
        const imp = $('#import') || $('[data-lg="import"]');
        if (imp) imp.disabled = true;
        const pd = $('#previewDetails') || $('[data-lg="previewDetails"]');
        if (pd) pd.textContent = 'File selected; validate before importing.';
      });
      on($('#preview') || $('[data-lg="preview"]'), 'click', async () => {
        const f = ($('#source') || $('[data-lg="source"]'))?.files?.[0];
        if (!f) {
          msg('Choose a CSV file first', true);
          return;
        }
        if (f.size > 2_000_000) {
          msg('Maximum CSV size is 2 MB', true);
          return;
        }
        const csv = await f.text();
        try {
          const p = await api('/import/preview', 'POST', { csv });
          const pd = $('#previewDetails') || $('[data-lg="previewDetails"]');
          if (pd) {
            pd.textContent = p.ok
              ? `${p.row_count} valid site readings. ${p.warnings.length} warning(s): ${p.warnings.slice(0, 3).join('; ')}`
              : `Validation failed: ${p.errors.slice(0, 8).join('; ')}`;
          }
          validatedCsv = p.ok ? { csv, file_name: f.name } : null;
          const imp = $('#import') || $('[data-lg="import"]');
          if (imp) imp.disabled = !editable || !validatedCsv;
          msg(p.ok ? 'CSV validation passed' : 'CSV validation failed', !p.ok);
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#import') || $('[data-lg="import"]'), 'click', async () => {
        if (!validatedCsv) return;
        try {
          const r = await api('/imports', 'POST', validatedCsv);
          msg(
            r.duplicate
              ? 'This exact snapshot was already imported'
              : `Imported ${r.import.row_count} measurements`
          );
          validatedCsv = null;
          const imp = $('#import') || $('[data-lg="import"]');
          if (imp) imp.disabled = true;
          markDirty(false);
          await refresh();
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#stopChemical') || $('[data-lg="stopChemical"]'), 'change', () => {
        const chem = ($('#stopChemical') || $('[data-lg="stopChemical"]')).value;
        if (chem === 'MEDIA') {
          const u = $('#stopUnit') || $('[data-lg="stopUnit"]');
          if (u) u.value = 'pallet';
        }
      });
      on($('#stopSite') || $('[data-lg="stopSite"]'), 'change', () => {
        const siteInput = $('#stopSite') || $('[data-lg="stopSite"]');
        const chemSel = $('#stopChemical') || $('[data-lg="stopChemical"]');
        const preferred = chemSel?.value;
        let site =
          sites.find(
            (s) =>
              s.site.toLowerCase() === siteInput.value.toLowerCase() &&
              (!preferred || s.chemical === preferred)
          ) || sites.find((s) => s.site.toLowerCase() === siteInput.value.toLowerCase());
        if (site) {
          const cust = $('#stopCustomer') || $('[data-lg="stopCustomer"]');
          if (cust) cust.value = site.customer || '';
          if (chemSel) chemSel.value = site.chemical;
          if (site.chemical === 'MEDIA') {
            const u = $('#stopUnit') || $('[data-lg="stopUnit"]');
            if (u) u.value = 'pallet';
          }
        }
      });
      on($('#addStop') || $('[data-lg="addStop"]'), 'submit', (e) => {
        e.preventDefault();
        if (published || !editable) return;
        const site = (($('#stopSite') || $('[data-lg="stopSite"]') || {}).value || '').trim();
        const day = ($('#stopDate') || $('[data-lg="stopDate"]')).value;
        const product = ($('#stopChemical') || $('[data-lg="stopChemical"]')).value;
        const quantity = Number(($('#stopQty') || $('[data-lg="stopQty"]')).value);
        const uom = ($('#stopUnit') || $('[data-lg="stopUnit"]')).value;
        if (!PRODUCTS.includes(product)) {
          msg('Select an approved product (N100, S200, S300, PC, MEDIA)', true);
          return;
        }
        if (
          !site ||
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          quantity > 1000 ||
          (product === 'MEDIA' && uom !== 'pallet')
        ) {
          msg('Check stop quantity and product/container compatibility', true);
          return;
        }
        const match = sites.find(
          (s) => s.site.toLowerCase() === site.toLowerCase() && s.chemical === product
        );
        stops.push({
          service_date: day,
          site,
          site_key: match?.site_key || siteProductKey(site, product),
          customer: (($('#stopCustomer') || $('[data-lg="stopCustomer"]') || {}).value || '').trim(),
          chemical: product,
          quantity,
          uom,
          note: (($('#stopNote') || $('[data-lg="stopNote"]') || {}).value || '').trim(),
        });
        markDirty(true);
        renderWeek();
        msg('Unsaved changes');
      });
      on($('#weekCards') || $('[data-lg="weekCards"]'), 'click', (e) => {
        const btn = e.target.closest('.remove');
        if (!btn || published || !editable) return;
        const day = btn.dataset.date;
        const index = Number(btn.dataset.idx);
        const entry = stops.filter((s) => s.service_date === day)[index];
        stops = stops.filter((s) => s !== entry);
        markDirty(true);
        renderWeek();
        msg('Unsaved changes');
      });
      on($('#save') || $('[data-lg="save"]'), 'click', async () => {
        if (!editable || published) return;
        try {
          const r = await api('/plan', 'PUT', {
            week_start: currentWeek,
            stops,
            expected_version: version,
          });
          version = r.version;
          markDirty(false);
          renderWeek();
          msg(`Saved revision ${version}`);
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#assignSave') || $('[data-lg="assignSave"]'), 'click', async () => {
        if (!editable || published) return;
        if (dirty && !confirm('Save unsaved stops before updating roster? Cancel keeps local draft.')) {
          /* continue with roster only */
        }
        const day = ($('#assignDate') || $('[data-lg="assignDate"]')).value;
        const kind = ($('#assignKind') || $('[data-lg="assignKind"]')).value;
        const email = (($('#assignEmail') || $('[data-lg="assignEmail"]') || {}).value || '').trim();
        const name = (($('#assignName') || $('[data-lg="assignName"]') || {}).value || '').trim();
        if (!email || !email.includes('@')) {
          msg('Enter an employee email', true);
          return;
        }
        const others = assignments
          .filter((a) => a.service_date === day && a.assignment_kind === kind)
          .map((a) => ({ user_email: a.user_email, display_name: a.display_name }));
        if (!others.some((a) => a.user_email === email.toLowerCase())) {
          others.push({ user_email: email.toLowerCase(), display_name: name });
        }
        try {
          await api('/assignments', 'PUT', {
            service_date: day,
            assignment_kind: kind,
            people: others,
          });
          // Preserve local dirty stops when reloading week assignments.
          const keepStops = dirty ? stops.slice() : null;
          const keepDirty = dirty;
          await loadWeek();
          if (keepStops) {
            stops = keepStops;
            markDirty(keepDirty);
            renderWeek();
          }
          msg('Roster updated');
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#assignClear') || $('[data-lg="assignClear"]'), 'click', async () => {
        if (!editable || published) return;
        const day = ($('#assignDate') || $('[data-lg="assignDate"]')).value;
        const kind = ($('#assignKind') || $('[data-lg="assignKind"]')).value;
        if (!confirm(`Clear all ${kind}s for ${day}?`)) return;
        try {
          await api('/assignments', 'PUT', {
            service_date: day,
            assignment_kind: kind,
            people: [],
          });
          const keepStops = dirty ? stops.slice() : null;
          await loadWeek();
          if (keepStops) {
            stops = keepStops;
            markDirty(true);
            renderWeek();
          }
          msg('Roster cleared');
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#publish') || $('[data-lg="publish"]'), 'click', async () => {
        if (!editable || published) return;
        if (dirty) {
          try {
            const r = await api('/plan', 'PUT', {
              week_start: currentWeek,
              stops,
              expected_version: version,
            });
            version = r.version;
            markDirty(false);
          } catch (e) {
            msg('Save draft before publish failed: ' + e.message, true);
            return;
          }
        }
        if (!confirm('Publish and lock this plan? All loadout dates require a driver.')) return;
        try {
          await api('/publish', 'POST', { week_start: currentWeek, expected_version: version });
          await loadWeek();
          msg('Plan published');
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#email') || $('[data-lg="email"]'), 'click', async () => {
        try {
          const r = await api('/export/email', 'GET', null, { week: currentWeek });
          const data = `Subject: ${r.subject}\n\n${r.body}`;
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(data);
            msg('Loadout email copied to clipboard');
          } else {
            const win = window.open();
            if (win) {
              const pre = win.document.createElement('pre');
              pre.textContent = data;
              win.document.body.appendChild(pre);
            }
            msg('Email opened for copying');
          }
        } catch (e) {
          msg(e.message, true);
        }
      });
      on($('#xlsx') || $('[data-lg="xlsx"]'), 'click', async () => {
        try {
          const r = await api('/export/xlsx', 'GET', null, { week: currentWeek });
          const data = atob(r.data_base64);
          const bytes = Uint8Array.from(data, (c) => c.charCodeAt(0));
          const blob = new Blob([bytes], { type: r.media_type });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = r.filename;
          document.body.append(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          msg('Excel schedule exported');
        } catch (e) {
          msg(e.message, true);
        }
      });
    }

    async function initSession() {
      const perms =
        (w.RbacClient && w.RbacClient.getPermissions && w.RbacClient.getPermissions()) ||
        (w.HubUI && w.HubUI.getPermissions && w.HubUI.getPermissions()) ||
        [];
      const list = Array.isArray(perms) ? perms : [];
      editable =
        list.includes('admin') ||
        list.includes('hub_admin') ||
        list.includes('ops_logistics.manage');
      // Standalone page may still resolve /me when Hub session helpers are absent.
      if (!list.length) {
        try {
          const u = new URL('./api/maintainx', location.href);
          u.searchParams.set('path', '/me');
          const r = await fetch(u, { credentials: 'same-origin', signal: abort.signal });
          const user = await r.json();
          if (!user.authenticated) {
            if (options.requireAuthRedirect !== false && !options.embedded) {
              location.href = './index.html';
              return false;
            }
            msg('Sign in required', true);
            return false;
          }
          if (identityEl) identityEl.textContent = user.name || user.email;
          const p = user.permissions || [];
          editable =
            p.includes('admin') || p.includes('hub_admin') || p.includes('ops_logistics.manage');
        } catch (e) {
          msg('Login / API unavailable: ' + e.message, true);
          return false;
        }
      }
      setWrite(editable);
      if (!editable) {
        const imp = $('#import') || $('[data-lg="import"]');
        if (imp) imp.disabled = true;
      }
      return true;
    }

    function unmount() {
      if (!mounted) return;
      mounted = false;
      abort.abort();
      listeners.forEach((off) => {
        try {
          off();
        } catch {
          /* ignore */
        }
      });
      listeners.length = 0;
    }

    return {
      async mount() {
        bind();
        const weekEl = $('#week') || $('[data-lg="week"]');
        if (weekEl && !weekEl.value) weekEl.value = monday(dayString(new Date()));
        const ok = await initSession();
        if (!ok || !mounted) return;
        await refresh();
      },
      unmount,
      isDirty: () => dirty,
      refresh,
    };
  }

  let active = null;

  function mount(rootOrSelector, options = {}) {
    const root =
      typeof rootOrSelector === 'string'
        ? document.querySelector(rootOrSelector)
        : rootOrSelector;
    if (!root) {
      console.warn('[ops-logistics] mount root not found');
      return null;
    }
    if (active) {
      active.unmount();
      active = null;
    }
    active = createController(root, options);
    active.mount();
    return active;
  }

  function unmount() {
    if (active) {
      active.unmount();
      active = null;
    }
  }

  w.HubOpsLogistics = { mount, unmount, createController };
})(window);
