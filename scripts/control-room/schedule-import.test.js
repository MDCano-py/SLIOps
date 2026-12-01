'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const {
  parseCsv,
  parseXlsxBuffer,
  rowsToObjects,
  parseMatrixRecords,
  parseFlexibleDate,
  excelSerialToIsoDate,
  detectDateRange,
} = require('../../api/lib/control-room/schedule-import/parse');
const { validateMatchedRows } = require('../../api/lib/control-room/schedule-import/validate');
const { buildLocalRange, hoursBetween } = require('../../api/lib/control-room/schedule-import/match');
const { setEmployeeDirectoryForTests } = require('../../api/lib/user-directory');

test('parses valid CSV with quoted commas', () => {
  const rows = parseCsv('name,note\n"Doe, Jane",ok\n');
  assert.equal(rows[1][0], 'Doe, Jane');
});

test('rejects empty CSV', () => {
  assert.throws(() => parseCsv('   '), /Empty/);
});

test('excel serial date converts', () => {
  const iso = excelSerialToIsoDate(44927); // ~2023-01-01 family
  assert.match(iso, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(iso >= '2022-12-01' && iso <= '2023-02-01', iso);
});

test('flexible dates accept ISO and MDY', () => {
  assert.equal(parseFlexibleDate('2026-12-08'), '2026-12-08');
  assert.equal(parseFlexibleDate('12/8/2026'), '2026-12-08');
});

test('row objects use configurable header row', () => {
  const { records } = rowsToObjects(
    [
      ['ignore'],
      ['employee_email', 'work_date', 'shift_start', 'shift_end', 'station_key'],
      ['a@example.com', '2026-12-08', '06:00', '18:00', 'plant-a'],
    ],
    2
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].employee_email, 'a@example.com');
});

test('matrix layout expands date columns', () => {
  const { records } = parseMatrixRecords(
    [
      ['Employee', '12/8/2026', '12/9/2026'],
      ['Ada Lovelace', 'Day', 'Off'],
    ],
    { header_row: 1, employee_column_index: 0 }
  );
  assert.equal(records.length, 2);
  assert.equal(records[0].shift_code, 'Day');
  assert.equal(records[1].shift_code, 'Off');
});

test('unknown shift codes are validation errors when unmatched times', () => {
  const result = validateMatchedRows([
    {
      source_row: 3,
      match_status: 'error',
      errors: [{ code: 'UNRECOGNIZED_SHIFT_CODE', message: 'Unrecognized shift code "XYZ"' }],
      normalized: null,
    },
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.blocking_errors.length >= 1);
});

test('overnight local range crosses midnight', () => {
  const r = buildLocalRange('2026-12-08', '18:00', '06:00', true, 'UTC');
  assert.equal(r.starts_at.slice(0, 10), '2026-12-08');
  assert.equal(r.ends_at.slice(0, 10), '2026-12-09');
  assert.equal(hoursBetween(r.starts_at, r.ends_at), 12);
});

test('duplicate natural keys blocked', () => {
  const n = {
    station_id: 's1',
    operator_email: 'a@x.com',
    work_date: '2026-12-08',
    starts_at: '2026-12-08T06:00:00Z',
    ends_at: '2026-12-08T18:00:00Z',
    role_context: 'operator',
    natural_key: 'k1',
  };
  const result = validateMatchedRows([
    { source_row: 1, normalized: n, errors: [], match_status: 'matched' },
    { source_row: 2, normalized: { ...n }, errors: [], match_status: 'matched' },
  ]);
  assert.equal(result.ok, false);
});

test('xlsx round-trip parse with JSZip sheet', async () => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  );
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Roster" sheetId="1" r:id="rId1"/></sheets></workbook>`
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="inlineStr"><is><t>employee_email</t></is></c><c r="B1" t="inlineStr"><is><t>work_date</t></is></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>a@example.com</t></is></c><c r="B2" t="inlineStr"><is><t>2026-12-08</t></is></c></row>
    </sheetData></worksheet>`
  );
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const parsed = await parseXlsxBuffer(buf);
  assert.deepEqual(parsed.worksheet_names, ['Roster']);
  assert.equal(parsed.worksheets[0].rows[1][0], 'a@example.com');
  const range = detectDateRange([{ service_date: '2026-12-08' }, { service_date: '2026-12-10' }]);
  assert.equal(range.from, '2026-12-08');
  assert.equal(range.to, '2026-12-10');
});

test('directory test override available for identity fixtures', async () => {
  setEmployeeDirectoryForTests(() => [{ id: '1', email: 'a@example.com', name: 'Ada' }]);
  const { listEmployees } = require('../../api/lib/user-directory');
  const list = await listEmployees({ q: 'ada' });
  assert.equal(list[0].email, 'a@example.com');
  setEmployeeDirectoryForTests(null);
});
