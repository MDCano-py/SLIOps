'use strict';

/**
 * CSV / XLSX schedule workbook parsing.
 * Does not evaluate formulas, macros, or external links.
 */

const JSZip = require('jszip');

const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);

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
  // MM/DD/YYYY or M/D/YY
  let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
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

async function parseXlsxBuffer(buffer) {
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    const err = new Error('Invalid or unsupported XLSX workbook');
    err.code = 'INVALID_WORKBOOK';
    err.status = 400;
    throw err;
  }
  // Refuse VBA / macro parts.
  const names = Object.keys(zip.files);
  if (names.some((n) => /vbaProject|macroEnabled|xl\/activeX/i.test(n))) {
    const err = new Error('Macro-enabled or active workbooks are not allowed');
    err.code = 'UNSUPPORTED_ACTIVE_CONTENT';
    err.status = 400;
    throw err;
  }

  const workbookXml = await zip.file('xl/workbook.xml')?.async('string');
  if (!workbookXml) {
    const err = new Error('Workbook missing xl/workbook.xml');
    err.code = 'INVALID_WORKBOOK';
    err.status = 400;
    throw err;
  }
  const relsXml = (await zip.file('xl/_rels/workbook.xml.rels')?.async('string')) || '';
  const relMap = {};
  for (const m of relsXml.matchAll(/Id="(rId\d+)"[^>]*Target="([^"]+)"/g)) {
    relMap[m[1]] = m[2].replace(/^\//, '').replace(/^\.\.\//, '');
  }
  const sheets = [];
  for (const m of workbookXml.matchAll(/<sheet[^>]*name="([^"]+)"[^>]*r:id="(rId\d+)"[^/]*\/>/g)) {
    const target = relMap[m[2]] || `worksheets/sheet${sheets.length + 1}.xml`;
    const part = target.startsWith('xl/') ? target : `xl/${target}`;
    sheets.push({ name: decodeXmlEntities(m[1]), part });
  }
  if (!sheets.length) {
    const err = new Error('No worksheets found');
    err.code = 'INVALID_WORKBOOK';
    err.status = 400;
    throw err;
  }

  let shared = [];
  const sst = zip.file('xl/sharedStrings.xml');
  if (sst) {
    const sstXml = await sst.async('string');
    shared = [...sstXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((block) => {
      const texts = [...block[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXmlEntities(t[1]));
      return texts.join('');
    });
  }

  const worksheets = [];
  for (const sheet of sheets) {
    const file = zip.file(sheet.part);
    if (!file) continue;
    const xml = await file.async('string');
    const grid = [];
    for (const rowMatch of xml.matchAll(/<row[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
      const rIdx = Number(rowMatch[1]) - 1;
      while (grid.length <= rIdx) grid.push([]);
      const rowXml = rowMatch[2];
      for (const cMatch of rowXml.matchAll(/<c r="([A-Z]+)(\d+)"([^>]*)>([\s\S]*?)<\/c>/g)) {
        const cIdx = colLettersToIndex(cMatch[1]);
        const attrs = cMatch[3] || '';
        const inner = cMatch[4] || '';
        let value = '';
        if (/\bt="inlineStr"/.test(attrs)) {
          const t = inner.match(/<t[^>]*>([\s\S]*?)<\/t>/);
          value = t ? decodeXmlEntities(t[1]) : '';
        } else if (/\bt="s"/.test(attrs)) {
          const v = inner.match(/<v>([\s\S]*?)<\/v>/);
          const idx = v ? Number(v[1]) : -1;
          value = idx >= 0 ? shared[idx] ?? '' : '';
        } else {
          const v = inner.match(/<v>([\s\S]*?)<\/v>/);
          value = v ? decodeXmlEntities(v[1]) : '';
          if (value && !Number.isNaN(Number(value)) && /\./.test(value) === false) {
            // keep numeric string; caller may treat as serial
          }
        }
        while (grid[rIdx].length <= cIdx) grid[rIdx].push('');
        grid[rIdx][cIdx] = value;
      }
    }
    worksheets.push({ name: sheet.name, rows: grid, row_count: grid.length });
  }

  return {
    kind: 'xlsx',
    worksheets,
    worksheet_names: worksheets.map((w) => w.name),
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
};
