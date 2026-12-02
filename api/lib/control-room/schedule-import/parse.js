'use strict';

/**
 * CSV / XLSX schedule workbook parsing.
 * Does not evaluate formulas, macros, or external links.
 *
 * XLSX notes:
 * - SpreadsheetML elements may be unprefixed or namespace-prefixed (e.g. x:sheet).
 * - Relationship Targets may be package-relative or absolute (/xl/...).
 * - Sheet / Relationship attribute order is not guaranteed.
 */

const JSZip = require('jszip');
const path = require('path');

const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const WORKSHEET_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';

function normalizeHeader(h) {
  return String(h || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  if (!src.trim()) {
    const err = new Error('Empty CSV file');
    err.code = 'EMPTY_FILE';
    err.status = 400;
    throw err;
  }
  const rows = [];
  let row = [];
  let cell = '';
  let i = 0;
  let inQuotes = false;
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(cell);
      cell = '';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
      continue;
    }
    cell += ch;
    i += 1;
  }
  row.push(cell);
  if (row.length > 1 || String(row[0] || '').trim()) rows.push(row);
  return rows;
}

function excelSerialToIsoDate(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return null;
  // Excel incorrectly treats 1900 as leap year; serials >= 60 include the mythic day.
  const ms = EXCEL_EPOCH_UTC + Math.round(n * 86400000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function excelSerialToTimeParts(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n)) return null;
  const fraction = n % 1;
  const totalMinutes = Math.round(fraction * 24 * 60);
  const hh = Math.floor(totalMinutes / 60) % 24;
  const mm = totalMinutes % 60;
  return {
    hours: hh,
    minutes: mm,
    label: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  };
}

function parseFlexibleDate(value, formats = []) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || (/^\d+(\.\d+)?$/.test(String(value).trim()) && Number(value) > 20000)) {
    return excelSerialToIsoDate(value);
  }
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // ISO timestamps -> calendar date portion
  const isoTs = s.match(/^(\d{4}-\d{2}-\d{2})(?:T|\s+)\d{1,2}:\d{2}/i);
  if (isoTs) return isoTs[1];
  // MM/DD/YYYY or M/D/YY
  let m = s.match(/^(\d{1,2})[/\-](\d{1,2})[/\-](\d{2,4})$/);
  if (m) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    const mo = String(m[1]).padStart(2, '0');
    const da = String(m[2]).padStart(2, '0');
    // Prefer MDY for US ops; formats array can force DMY later.
    if (formats.includes('DMY')) {
      return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
    }
    return `${y}-${mo}-${da}`;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

function parseFlexibleTime(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' || (/^\d*\.\d+$/.test(String(value).trim()) && Number(value) < 1.5)) {
    const t = excelSerialToTimeParts(value);
    return t ? t.label : null;
  }
  const s = String(value).trim();
  // ISO timestamps -> HH:MM
  const isoTime = s.match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
  if (/^\d{4}-\d{2}-\d{2}(?:T|\s)/.test(s) && isoTime) {
    return `${String(Number(isoTime[1])).padStart(2, '0')}:${isoTime[2]}`;
  }
  let m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?$/i);
  if (m) {
    let hh = Number(m[1]);
    const mm = Number(m[2]);
    const ap = (m[3] || '').toLowerCase();
    if (ap === 'pm' && hh < 12) hh += 12;
    if (ap === 'am' && hh === 12) hh = 0;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }
  return null;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function colLettersToIndex(letters) {
  let n = 0;
  for (const ch of String(letters || '').toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n - 1;
}

/** Local element/attr name, ignoring any XML prefix. */
function localName(qname) {
  const s = String(qname || '');
  const i = s.indexOf(':');
  return i >= 0 ? s.slice(i + 1) : s;
}

function attrMap(attrText) {
  const attrs = {};
  const src = String(attrText || '');
  for (const m of src.matchAll(/([:\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[localName(m[1]).toLowerCase()] = m[2] != null ? m[2] : m[3];
  }
  return attrs;
}

function matchElements(xml, elementLocalName) {
  const name = String(elementLocalName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Require optional prefix + exact local name, then attrs / self-close / body.
  const re = new RegExp(
    `<((?:[\\w.-]+:)?${name})(?=[\\s/>])(\\s[^>]*)?\\/\\s*>|<((?:[\\w.-]+:)?${name})(?=[\\s/>])(\\s[^>]*)?>([\\s\\S]*?)<\\/\\3\\s*>`,
    'gi'
  );
  const out = [];
  for (const m of String(xml || '').matchAll(re)) {
    if (m[1]) {
      out.push({ attrs: attrMap(m[2] || ''), inner: '' });
    } else if (m[3]) {
      out.push({ attrs: attrMap(m[4] || ''), inner: m[5] || '' });
    }
  }
  return out;
}

function findZipPart(zip, partPath) {
  const normalized = String(partPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!normalized) return null;
  const direct = zip.file(normalized);
  if (direct) return direct;
  const lower = normalized.toLowerCase();
  for (const name of Object.keys(zip.files)) {
    if (!zip.files[name].dir && name.replace(/\\/g, '/').toLowerCase() === lower) {
      return zip.file(name);
    }
  }
  return null;
}

/**
 * Resolve an OOXML relationship Target against the source part directory.
 * Supports absolute package paths (/xl/...) and relative targets.
 */
function resolveRelationshipTarget(target, baseDir = 'xl') {
  let t = String(target || '').trim().replace(/\\/g, '/');
  if (!t) return null;
  if (/^https?:\/\//i.test(t) || /^mailto:/i.test(t)) return null;
  if (t.startsWith('/')) {
    return t.replace(/^\/+/, '');
  }
  const root = baseDir.replace(/\\/g, '/').replace(/\/+$/, '') || 'xl';
  // OOXML Targets are relative to the source part (xl/workbook.xml → base xl/).
  // Some producers emit Targets relative to the .rels folder instead (../worksheets/...).
  const from = t.startsWith('../') ? `${root}/_rels` : root;
  const joined = path.posix.normalize(`${from}/${t}`);
  return joined.replace(/^(\.\.\/)+/, '').replace(/^\.\//, '');
}

function workbookParseError(message, details = {}) {
  const err = new Error(message);
  err.code = 'INVALID_WORKBOOK';
  err.status = 400;
  err.details = details;
  return err;
}

function extractSharedStrings(sstXml) {
  const shared = [];
  for (const si of matchElements(sstXml, 'si')) {
    const texts = [...si.inner.matchAll(/<(?:[\w.-]+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?t>/gi)].map((t) =>
      decodeXmlEntities(t[1])
    );
    shared.push(texts.join(''));
  }
  return shared;
}

function parseSheetGrid(xml, shared) {
  const grid = [];
  for (const rowEl of matchElements(xml, 'row')) {
    const rAttr = rowEl.attrs.r;
    const rIdx = rAttr ? Number(rAttr) - 1 : grid.length;
    if (!Number.isFinite(rIdx) || rIdx < 0) continue;
    while (grid.length <= rIdx) grid.push([]);
    for (const cEl of matchElements(rowEl.inner, 'c')) {
      const ref = cEl.attrs.r || '';
      const refMatch = ref.match(/^([A-Za-z]+)(\d+)$/);
      if (!refMatch) continue;
      const cIdx = colLettersToIndex(refMatch[1]);
      if (cIdx < 0) continue;
      const cellType = String(cEl.attrs.t || '').toLowerCase();
      const inner = cEl.inner || '';
      let value = '';
      if (cellType === 'inlinestr') {
        const t = inner.match(/<(?:[\w.-]+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?t>/i);
        value = t ? decodeXmlEntities(t[1]) : '';
      } else if (cellType === 's') {
        const v = inner.match(/<(?:[\w.-]+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?v>/i);
        const idx = v ? Number(v[1]) : -1;
        value = idx >= 0 ? shared[idx] ?? '' : '';
      } else if (cellType === 'str' || cellType === 'b' || cellType === 'e') {
        const v = inner.match(/<(?:[\w.-]+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?v>/i);
        value = v ? decodeXmlEntities(v[1]) : '';
      } else {
        const v = inner.match(/<(?:[\w.-]+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?v>/i);
        value = v ? decodeXmlEntities(v[1]) : '';
      }
      while (grid[rIdx].length <= cIdx) grid[rIdx].push('');
      grid[rIdx][cIdx] = value;
    }
  }
  return grid;
}

async function parseXlsxBuffer(buffer) {
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw workbookParseError('Invalid or unsupported XLSX workbook', { reason: 'zip_load_failed' });
  }
  // Refuse VBA / macro parts.
  const names = Object.keys(zip.files);
  if (names.some((n) => /vbaProject|macroEnabled|xl\/activeX/i.test(n))) {
    const err = new Error('Macro-enabled or active workbooks are not allowed');
    err.code = 'UNSUPPORTED_ACTIVE_CONTENT';
    err.status = 400;
    throw err;
  }

  const workbookFile = findZipPart(zip, 'xl/workbook.xml');
  if (!workbookFile) {
    throw workbookParseError('Workbook missing xl/workbook.xml', {
      reason: 'missing_workbook_part',
      hint: 'Ensure the file is a valid .xlsx (Office Open XML) workbook, not a renamed .xls or CSV.',
    });
  }
  const workbookXml = await workbookFile.async('string');

  const relsFile = findZipPart(zip, 'xl/_rels/workbook.xml.rels');
  const relsXml = relsFile ? await relsFile.async('string') : '';
  const relMap = {};
  for (const rel of matchElements(relsXml, 'Relationship')) {
    const id = rel.attrs.id;
    const target = rel.attrs.target;
    const type = rel.attrs.type || '';
    const mode = String(rel.attrs.targetmode || '').toLowerCase();
    if (!id || !target || mode === 'external') continue;
    // Prefer worksheet relationships; still index all internal targets for sheet r:id lookup.
    const resolved = resolveRelationshipTarget(target, 'xl');
    if (!resolved) continue;
    relMap[id] = { target: resolved, type };
  }

  const sheetEls = matchElements(workbookXml, 'sheet');
  const sheets = [];
  const sheetDiagnostics = [];
  for (let i = 0; i < sheetEls.length; i++) {
    const el = sheetEls[i];
    const name = decodeXmlEntities(el.attrs.name || '');
    const rid = el.attrs.id || el.attrs['r:id'] || '';
    // attrMap already localizes keys, so relationship id lands as "id"
    const rel = rid ? relMap[rid] : null;
    let part = rel && (!rel.type || rel.type === WORKSHEET_REL_TYPE || /\/worksheet$/i.test(rel.type))
      ? rel.target
      : rel
        ? rel.target
        : null;
    if (!part) {
      // Fallback for missing rels entry: conventional sheet path.
      part = `xl/worksheets/sheet${i + 1}.xml`;
      sheetDiagnostics.push({
        name: name || `(unnamed sheet ${i + 1})`,
        rid: rid || null,
        issue: rid ? `Relationship "${rid}" not found in workbook.xml.rels` : 'Sheet is missing relationship id',
        fallback_part: part,
      });
    }
    if (!name) {
      sheetDiagnostics.push({ name: null, rid: rid || null, issue: 'Sheet element is missing name attribute', part });
      continue;
    }
    sheets.push({ name, part, rid: rid || null });
  }

  if (!sheets.length) {
    const hasSheetsNode = /<(?:[\w.-]+:)?sheets[\s>]/i.test(workbookXml);
    throw workbookParseError(
      hasSheetsNode
        ? 'Workbook lists no usable worksheets (sheet entries missing name and/or relationship targets). Re-save as .xlsx from Excel or export CSV from WOS.'
        : 'No worksheets found in workbook.xml. The file may be corrupted, password-protected, or not a standard .xlsx workbook.',
      {
        reason: 'no_sheets_discovered',
        has_sheets_node: hasSheetsNode,
        relationship_count: Object.keys(relMap).length,
        diagnostics: sheetDiagnostics,
      }
    );
  }

  let shared = [];
  const sst = findZipPart(zip, 'xl/sharedStrings.xml');
  if (sst) {
    shared = extractSharedStrings(await sst.async('string'));
  }

  const worksheets = [];
  const missingParts = [];
  for (const sheet of sheets) {
    const file = findZipPart(zip, sheet.part);
    if (!file) {
      missingParts.push({ name: sheet.name, part: sheet.part, rid: sheet.rid });
      continue;
    }
    const xml = await file.async('string');
    const grid = parseSheetGrid(xml, shared);
    worksheets.push({ name: sheet.name, rows: grid, row_count: grid.length });
  }

  if (!worksheets.length) {
    throw workbookParseError(
      `Workbook declares ${sheets.length} worksheet(s) (${sheets.map((s) => s.name).join(', ')}), but none of the sheet parts could be read. Check workbook relationship paths.`,
      {
        reason: 'worksheet_parts_missing',
        declared_sheets: sheets,
        missing_parts: missingParts,
        diagnostics: sheetDiagnostics,
      }
    );
  }

  return {
    kind: 'xlsx',
    worksheets,
    worksheet_names: worksheets.map((w) => w.name),
    warnings: [...(sheetDiagnostics.length ? [{ code: 'SHEET_REL_FALLBACK', details: sheetDiagnostics }] : []), ...(missingParts.length ? [{ code: 'SHEET_PART_MISSING', details: missingParts }] : [])],
  };
}

function rowsToObjects(rows, headerRow = 1) {
  const idx = Math.max(0, Number(headerRow || 1) - 1);
  const headers = (rows[idx] || []).map((h, i) => normalizeHeader(h) || `col_${i + 1}`);
  const records = [];
  for (let r = idx + 1; r < rows.length; r++) {
    const line = rows[r] || [];
    if (!line.some((c) => String(c || '').trim())) continue;
    const obj = { __source_row: r + 1 };
    headers.forEach((h, i) => {
      obj[h] = line[i] == null ? '' : line[i];
    });
    records.push(obj);
  }
  return { headers, records };
}

/**
 * Calendar/matrix layout: first column employee, subsequent columns date headers.
 */
function parseMatrixRecords(rows, mapping = {}) {
  const headerRow = Math.max(0, Number(mapping.header_row || 1) - 1);
  const employeeCol = Math.max(0, Number(mapping.employee_column_index || 0));
  const header = rows[headerRow] || [];
  const dateCols = [];
  for (let c = 0; c < header.length; c++) {
    if (c === employeeCol) continue;
    const iso = parseFlexibleDate(header[c], mapping.date_formats || []);
    if (iso) dateCols.push({ col: c, date: iso, header: String(header[c] || '') });
  }
  const records = [];
  for (let r = headerRow + 1; r < rows.length; r++) {
    const line = rows[r] || [];
    const employee = String(line[employeeCol] || '').trim();
    if (!employee) continue;
    for (const dc of dateCols) {
      const code = String(line[dc.col] || '').trim();
      if (!code) continue;
      records.push({
        __source_row: r + 1,
        __source_col: dc.header || String(dc.col + 1),
        employee_name: employee,
        service_date: dc.date,
        shift_code: code,
      });
    }
  }
  return { date_columns: dateCols, records };
}

function detectDateRange(records) {
  const dates = records
    .map((r) => r.service_date || r.work_date || parseFlexibleDate(r.date || r.service_date))
    .filter(Boolean)
    .sort();
  if (!dates.length) return null;
  return { from: dates[0], to: dates[dates.length - 1] };
}

module.exports = {
  normalizeHeader,
  parseCsv,
  parseXlsxBuffer,
  rowsToObjects,
  parseMatrixRecords,
  parseFlexibleDate,
  parseFlexibleTime,
  excelSerialToIsoDate,
  excelSerialToTimeParts,
  detectDateRange,
  // Exported for focused unit tests
  resolveRelationshipTarget,
  matchElements,
};
