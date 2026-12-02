'use strict';

const { listEmployees } = require('../../user-directory');
const { normalizeHeader, parseFlexibleDate, parseFlexibleTime } = require('./parse');

function normName(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

async function loadAliases(pool) {
  try {
    const [emp, st] = await Promise.all([
      pool.query(`SELECT * FROM cr_employee_aliases`),
      pool.query(`SELECT * FROM cr_station_aliases`),
    ]);
    return {
      employees: new Map(emp.rows.map((r) => [r.alias_normalized, r])),
      stations: new Map(st.rows.map((r) => [r.alias_normalized, r])),
    };
  } catch {
    return { employees: new Map(), stations: new Map() };
  }
}

async function loadStations(pool) {
  const r = await pool.query(`SELECT id, key, name, active FROM cr_stations ORDER BY name`);
  return r.rows;
}

async function loadShiftTemplates(pool) {
  try {
    const r = await pool.query(`SELECT * FROM cr_shift_templates WHERE active=true`);
    return r.rows;
  } catch {
    return [
      { key: 'day', name: 'Day', role_context: 'operator', local_start: '06:00:00', local_end: '18:00:00', overnight: false },
      { key: 'night', name: 'Night', role_context: 'operator', local_start: '18:00:00', local_end: '06:00:00', overnight: true },
      { key: 'driver', name: 'Driver', role_context: 'driver', local_start: '06:00:00', local_end: '18:00:00', overnight: false },
      { key: 'off', name: 'Off', role_context: null },
      { key: 'pto', name: 'PTO', role_context: null },
    ];
  }
}

function resolveField(raw, mapping, keys) {
  for (const k of keys) {
    const mapped = mapping[k];
    if (mapped && raw[normalizeHeader(mapped)] != null && String(raw[normalizeHeader(mapped)]).trim() !== '') {
      return String(raw[normalizeHeader(mapped)]).trim();
    }
    if (raw[k] != null && String(raw[k]).trim() !== '') return String(raw[k]).trim();
  }
  return '';
}

function buildLocalRange(dateIso, startHHMM, endHHMM, overnight, timezone) {
  // Store as timestamptz using explicit offset approximation via Date parsing in local wall clock.
  // Prefer constructing ISO with timezone label left to publisher; here we emit UTC-equivalent wall times
  // by appending Z only when timezone is UTC; otherwise keep as local ISO without Z and let PG cast.
  const start = `${dateIso}T${startHHMM}:00`;
  let endDate = dateIso;
  if (overnight || endHHMM <= startHHMM) {
    const d = new Date(`${dateIso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    endDate = d.toISOString().slice(0, 10);
  }
  const end = `${endDate}T${endHHMM}:00`;
  // Convert assuming America/Chicago offset is handled by storing timestamptz from ISO with offset.
  // For deterministic tests without luxon, interpret as UTC wall clock when timezone is UTC;
  // otherwise append -06:00 as operational default (CST) — documented limitation until zone lib added.
  const offset =
    timezone === 'UTC' ? 'Z' : timezone === 'America/Chicago' || !timezone ? '-06:00' : '-06:00';
  return {
    starts_at: `${start}${offset === 'Z' ? 'Z' : offset}`,
    ends_at: `${end}${offset === 'Z' ? 'Z' : offset}`,
  };
}

function hoursBetween(startsAt, endsAt, unpaidBreakMinutes = 0) {
  const a = new Date(startsAt).getTime();
  const b = new Date(endsAt).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return null;
  const hrs = (b - a) / 3600000 - (Number(unpaidBreakMinutes) || 0) / 60;
  return Math.round(hrs * 100) / 100;
}

async function matchRecords({ pool, records, mapping, timezone = 'America/Chicago', defaultStationId = null }) {
  const aliases = await loadAliases(pool);
  const stations = await loadStations(pool);
  const templates = await loadShiftTemplates(pool);
  const templateByKey = new Map(
    templates.map((t) => [String(t.key).toLowerCase(), t]).concat(templates.map((t) => [String(t.name).toLowerCase(), t]))
  );
  // OFF / PTO (and similar) are non-assignment codes.
  // Do NOT treat empty string as a skip code: row-based records often have
  // explicit shift_start/shift_end with no shift code (see schedule-import harness CSV).
  // Empty matrix cells are already omitted in parseMatrixRecords (!code → continue).
  const skipCodes = new Set(['off', 'pto', 'n/a', 'na', '-', 'x']);

  let directory = [];
  try {
    directory = await listEmployees({ q: '' });
  } catch {
    directory = [];
  }
  const byEmail = new Map(directory.map((e) => [String(e.email).toLowerCase(), e]));
  const byId = new Map(directory.filter((e) => e.id || e.external_id).map((e) => [String(e.id || e.external_id), e]));
  const byName = new Map();
  for (const e of directory) {
    const n = normName(e.name);
    if (!n) continue;
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(e);
  }

  const stationById = new Map(stations.map((s) => [s.id, s]));
  const stationByKey = new Map(stations.map((s) => [String(s.key).toLowerCase(), s]));
  const stationByName = new Map();
  for (const s of stations) {
    const n = normName(s.name);
    if (!stationByName.has(n)) stationByName.set(n, []);
    stationByName.get(n).push(s);
  }

  const codeMap = mapping.shift_code_map || {};
  const out = [];

  for (const raw of records) {
    const row = {
      source_row: raw.__source_row || null,
      source_col: raw.__source_col || null,
      raw,
      match_status: 'pending',
      validation_status: 'pending',
      errors: [],
      warnings: [],
      normalized: null,
    };

    const shiftCodeRaw = resolveField(raw, mapping, ['shift_code', 'code', 'shift', 'assignment']) || raw.shift_code || '';
    const shiftCode = String(shiftCodeRaw).trim();
    // Only skip explicit non-assignment codes (Off/PTO/…). Blank code is allowed when
    // explicit start/end times are present; otherwise MISSING_SHIFT_TIMES is reported below.
    if (shiftCode && skipCodes.has(shiftCode.toLowerCase())) {
      row.match_status = 'skipped';
      row.validation_status = 'skipped';
      row.warnings.push('Non-assignment code (Off/PTO)');
      out.push(row);
      continue;
    }

    // Employee
    const emailRaw = resolveField(raw, mapping, ['employee_email', 'email', 'operator_email', 'user_email']);
    const idRaw = resolveField(raw, mapping, ['employee_id', 'employee_identifier', 'id']);
    const nameRaw =
      resolveField(raw, mapping, ['employee_name', 'employee', 'name', 'operator']) || raw.employee_name || '';

    let employee = null;
    let matchMethod = null;
    if (idRaw && byId.has(idRaw)) {
      employee = byId.get(idRaw);
      matchMethod = 'employee_id';
    } else if (emailRaw && byEmail.has(emailRaw.toLowerCase())) {
      employee = byEmail.get(emailRaw.toLowerCase());
      matchMethod = 'exact_email';
    } else if (nameRaw && aliases.employees.has(normName(nameRaw))) {
      const a = aliases.employees.get(normName(nameRaw));
      employee = byEmail.get(String(a.employee_email).toLowerCase()) || {
        email: a.employee_email,
        id: a.employee_user_id,
        name: nameRaw,
      };
      matchMethod = 'approved_alias';
    } else if (nameRaw) {
      const candidates = byName.get(normName(nameRaw)) || [];
      if (candidates.length === 1) {
        employee = candidates[0];
        matchMethod = 'exact_unique_name';
      } else if (candidates.length > 1) {
        row.errors.push({
          code: 'AMBIGUOUS_EMPLOYEE',
          message: `Ambiguous employee name "${nameRaw}"`,
          candidates: candidates.map((c) => ({ email: c.email, name: c.name })),
        });
        row.match_status = 'ambiguous';
      } else if (nameRaw.includes('@') && byEmail.has(nameRaw.toLowerCase())) {
        employee = byEmail.get(nameRaw.toLowerCase());
        matchMethod = 'exact_email';
      } else {
        row.errors.push({ code: 'UNKNOWN_EMPLOYEE', message: `Unknown employee "${nameRaw || emailRaw || idRaw}"` });
        row.match_status = 'unmatched';
      }
    } else {
      row.errors.push({ code: 'MISSING_EMPLOYEE', message: 'Employee name/email/id required' });
      row.match_status = 'unmatched';
    }

    // Station
    const stationRaw =
      resolveField(raw, mapping, ['station', 'station_name', 'station_key', 'station_id']) || mapping.default_station_name || '';
    let station = null;
    if (defaultStationId && stationById.has(defaultStationId) && !stationRaw) {
      station = stationById.get(defaultStationId);
    } else if (stationRaw) {
      if (stationById.has(stationRaw)) station = stationById.get(stationRaw);
      else if (stationByKey.has(stationRaw.toLowerCase())) station = stationByKey.get(stationRaw.toLowerCase());
      else if (aliases.stations.has(normName(stationRaw))) {
        const a = aliases.stations.get(normName(stationRaw));
        station = stationById.get(a.station_id);
      } else {
        const cands = stationByName.get(normName(stationRaw)) || [];
        if (cands.length === 1) station = cands[0];
        else if (cands.length > 1) {
          row.errors.push({
            code: 'AMBIGUOUS_STATION',
            message: `Ambiguous station "${stationRaw}"`,
            candidates: cands.map((s) => ({ id: s.id, name: s.name })),
          });
        } else {
          row.errors.push({ code: 'UNKNOWN_STATION', message: `Unknown station "${stationRaw}"` });
        }
      }
    } else if (mapping.default_station_id && stationById.has(mapping.default_station_id)) {
      station = stationById.get(mapping.default_station_id);
    } else {
      row.errors.push({ code: 'MISSING_STATION', message: 'Station required' });
    }
    if (station && station.active === false) {
      row.errors.push({ code: 'INACTIVE_STATION', message: `Station "${station.name}" is inactive` });
    }

    // Date / times
    const dateRaw =
      resolveField(raw, mapping, ['service_date', 'work_date', 'date']) || raw.service_date || raw.work_date || '';
    const serviceDate = parseFlexibleDate(dateRaw, mapping.date_formats || []);
    if (!serviceDate) {
      row.errors.push({ code: 'INVALID_DATE', message: `Invalid date "${dateRaw}"` });
    }

    let roleContext =
      resolveField(raw, mapping, ['assignment_category', 'role_context', 'role', 'category']) ||
      mapping.default_role_context ||
      'operator';
    let shiftLabel = resolveField(raw, mapping, ['shift_label', 'label']) || '';
    let start = parseFlexibleTime(resolveField(raw, mapping, ['shift_start', 'starts_at', 'start', 'start_time']));
    let end = parseFlexibleTime(resolveField(raw, mapping, ['shift_end', 'ends_at', 'end', 'end_time']));
    let overnight = false;
    let unpaidBreak = 0;

    if (shiftCode) {
      const mappedKey = codeMap[shiftCode] || codeMap[shiftCode.toLowerCase()] || shiftCode.toLowerCase();
      const tmpl = templateByKey.get(String(mappedKey).toLowerCase());
      if (!tmpl && !start) {
        row.errors.push({
          code: 'UNRECOGNIZED_SHIFT_CODE',
          message: `Unrecognized shift code "${shiftCode}"`,
        });
      } else if (tmpl) {
        shiftLabel = shiftLabel || tmpl.name || tmpl.key;
        roleContext = tmpl.role_context || roleContext;
        if (!start && tmpl.local_start) start = String(tmpl.local_start).slice(0, 5);
        if (!end && tmpl.local_end) end = String(tmpl.local_end).slice(0, 5);
        overnight = !!tmpl.overnight;
        unpaidBreak = Number(tmpl.unpaid_break_minutes || 0);
      }
    }

    if (serviceDate && start && end) {
      const range = buildLocalRange(serviceDate, start, end, overnight, timezone);
      const scheduledHours = hoursBetween(range.starts_at, range.ends_at, unpaidBreak);
      if (employee && station) {
        row.normalized = {
          station_id: station.id,
          station_name: station.name,
          operator_email: employee.email,
          operator_name: employee.name || employee.email,
          operator_user_id: employee.id || null,
          work_date: serviceDate,
          starts_at: range.starts_at,
          ends_at: range.ends_at,
          role_context: String(roleContext || 'operator').toLowerCase(),
          shift_label: shiftLabel || null,
          scheduled_hours: scheduledHours,
          notes: resolveField(raw, mapping, ['notes', 'note', 'comments']) || null,
          match_method: matchMethod,
          natural_key: `${station.id}|${employee.email}|${serviceDate}|${range.starts_at}|${String(roleContext || 'operator').toLowerCase()}`,
        };
        row.match_status = 'matched';
      }
    } else if (!start || !end) {
      if (!row.errors.some((e) => e.code === 'UNRECOGNIZED_SHIFT_CODE')) {
        row.errors.push({ code: 'MISSING_SHIFT_TIMES', message: 'Shift start/end required (or approved template)' });
      }
    }

    if (row.errors.length && row.match_status === 'pending') row.match_status = 'error';
    out.push(row);
  }

  return { rows: out, templates, stations, directory_count: directory.length };
}

module.exports = {
  matchRecords,
  normName,
  loadAliases,
  loadStations,
  loadShiftTemplates,
  buildLocalRange,
  hoursBetween,
};
