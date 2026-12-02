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
  parseFlexibleTime,
  excelSerialToIsoDate,
  detectDateRange,
  resolveRelationshipTarget,
} = require('../../api/lib/control-room/schedule-import/parse');
const { validateMatchedRows } = require('../../api/lib/control-room/schedule-import/validate');
const { buildLocalRange, hoursBetween, matchRecords } = require('../../api/lib/control-room/schedule-import/match');
const { buildScheduleExportWorkbook } = require('../../api/lib/control-room/schedule-import/routes');
const { setEmployeeDirectoryForTests } = require('../../api/lib/user-directory');

function mockMatchPool({ stations = [], templates = null } = {}) {
  return {
    query: async (sql) => {
      if (/cr_employee_aliases|cr_station_aliases/i.test(sql)) return { rows: [] };
      if (/FROM cr_stations/i.test(sql)) return { rows: stations };
      if (/cr_shift_templates/i.test(sql)) {
        if (templates === null) {
          const err = new Error('relation "cr_shift_templates" does not exist');
          err.code = '42P01';
          throw err;
        }
        return { rows: templates };
      }
      return { rows: [] };
    },
  };
}

async function packXlsx(parts) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(parts)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('parses valid CSV with quoted commas', () => {
  const rows = parseCsv('name,note\n"Doe, Jane",ok\n');
  assert.equal(rows[1][0], 'Doe, Jane');
});

test('rejects empty CSV', () => {
  assert.throws(() => parseCsv('   '), /Empty/);
});

test('CSV schedule rows convert independently of XLSX', () => {
  const rows = parseCsv(
    'employee_email,work_date,shift_start,shift_end,station_key\n' +
      'a@example.com,2026-12-08,06:00,18:00,plant-a\n' +
      'b@example.com,2026-12-08,18:00,06:00,plant-a\n'
  );
  const { records } = rowsToObjects(rows, 1);
  assert.equal(records.length, 2);
  assert.equal(records[0].employee_email, 'a@example.com');
  assert.equal(records[1].shift_start, '18:00');
  assert.equal(records[1].shift_end, '06:00');
});

test('excel serial date converts', () => {
  const iso = excelSerialToIsoDate(44927); // ~2023-01-01 family
  assert.match(iso, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(iso >= '2022-12-01' && iso <= '2023-02-01', iso);
});

test('flexible dates accept ISO, MDY, and ISO timestamps', () => {
  assert.equal(parseFlexibleDate('2026-12-08'), '2026-12-08');
  assert.equal(parseFlexibleDate('12/8/2026'), '2026-12-08');
  assert.equal(parseFlexibleDate('2026-12-08T18:00:00-06:00'), '2026-12-08');
  assert.equal(parseFlexibleDate('2026-12-09 06:00:00'), '2026-12-09');
});

test('flexible times accept clock labels and ISO timestamps', () => {
  assert.equal(parseFlexibleTime('6:00 pm'), '18:00');
  assert.equal(parseFlexibleTime('2026-12-08T18:30:00Z'), '18:30');
  assert.equal(parseFlexibleTime(0.5), '12:00');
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

test('overnight inferred when end clock is before start', () => {
  const r = buildLocalRange('2026-12-08', '22:00', '06:00', false, 'UTC');
  assert.equal(r.ends_at.slice(0, 10), '2026-12-09');
  assert.equal(hoursBetween(r.starts_at, r.ends_at), 8);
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

test('relationship targets resolve absolute and relative paths', () => {
  assert.equal(resolveRelationshipTarget('worksheets/sheet1.xml', 'xl'), 'xl/worksheets/sheet1.xml');
  assert.equal(resolveRelationshipTarget('/xl/worksheets/sheet1.xml', 'xl'), 'xl/worksheets/sheet1.xml');
  assert.equal(resolveRelationshipTarget('../worksheets/sheet1.xml', 'xl'), 'xl/worksheets/sheet1.xml');
});

test('xlsx round-trip parse with JSZip sheet', async () => {
  const buf = await packXlsx({
    '[Content_Types].xml':
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels':
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Roster" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml':
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="inlineStr"><is><t>employee_email</t></is></c><c r="B1" t="inlineStr"><is><t>work_date</t></is></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>a@example.com</t></is></c><c r="B2" t="inlineStr"><is><t>2026-12-08</t></is></c></row>
    </sheetData></worksheet>`,
  });
  const parsed = await parseXlsxBuffer(buf);
  assert.deepEqual(parsed.worksheet_names, ['Roster']);
  assert.equal(parsed.worksheets[0].rows[1][0], 'a@example.com');
  const range = detectDateRange([{ service_date: '2026-12-08' }, { service_date: '2026-12-10' }]);
  assert.equal(range.from, '2026-12-08');
  assert.equal(range.to, '2026-12-10');
});

test('xlsx supports Excel-like attribute order and absolute relationship targets', async () => {
  const buf = await packXlsx({
    'xl/workbook.xml':
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet r:id="rId1" name="ExcelSheet" sheetId="1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/xl/worksheets/sheet1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Id="rId1"/></Relationships>`,
    'xl/worksheets/sheet1.xml':
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row>
    </sheetData></worksheet>`,
  });
  const parsed = await parseXlsxBuffer(buf);
  assert.deepEqual(parsed.worksheet_names, ['ExcelSheet']);
  assert.equal(parsed.worksheets[0].rows[0][0], 'ok');
});

test('xlsx supports namespaced SpreadsheetML sheet/cell/sharedStrings', async () => {
  const buf = await packXlsx({
    'xl/workbook.xml':
      `<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="NS" sheetId="1" r:id="rId1"></x:sheet></x:sheets></x:workbook>`,
    'xl/_rels/workbook.xml.rels':
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml':
      `<?xml version="1.0"?><x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2"><x:si><x:t>employee_email</x:t></x:si><x:si><x:t>night.op@example.com</x:t></x:si></x:sst>`,
    'xl/worksheets/sheet1.xml':
      `<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>
      <x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>work_date</x:t></x:is></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>shift_start</x:t></x:is></x:c><x:c r="D1" t="inlineStr"><x:is><x:t>shift_end</x:t></x:is></x:c></x:row>
      <x:row r="2"><x:c r="A2" t="s"><x:v>1</x:v></x:c><x:c r="B2"><x:v>45334</x:v></x:c><x:c r="C2"><x:v>0.75</x:v></x:c><x:c r="D2"><x:v>0.25</x:v></x:c></x:row>
    </x:sheetData></x:worksheet>`,
  });
  const parsed = await parseXlsxBuffer(buf);
  assert.deepEqual(parsed.worksheet_names, ['NS']);
  const row = parsed.worksheets[0].rows[1];
  assert.equal(row[0], 'night.op@example.com');
  assert.equal(parseFlexibleDate(row[1]), '2024-02-12');
  assert.equal(parseFlexibleTime(Number(row[2])), '18:00');
  assert.equal(parseFlexibleTime(Number(row[3])), '06:00');
});

test('WOS schedule export workbook reimports', async () => {
  const buf = await buildScheduleExportWorkbook([
    {
      operator_name: 'Night Op',
      operator_email: 'night.op@example.com',
      station_id: 'plant-a',
      work_date: '2026-12-08',
      starts_at: '2026-12-08T18:00:00-06:00',
      ends_at: '2026-12-09T06:00:00-06:00',
      role_context: 'operator',
      shift_label: 'Night',
      scheduled_hours: 12,
      source: 'import',
      status: 'published',
    },
  ]);
  const parsed = await parseXlsxBuffer(buf);
  assert.deepEqual(parsed.worksheet_names, ['Schedule']);
  const { records } = rowsToObjects(parsed.worksheets[0].rows, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].email, 'night.op@example.com');
  assert.equal(records[0].work_date, '2026-12-08');
  assert.equal(parseFlexibleDate(records[0].starts_at), '2026-12-08');
  assert.equal(parseFlexibleTime(records[0].starts_at), '18:00');
  assert.equal(parseFlexibleDate(records[0].ends_at), '2026-12-09');
  assert.equal(parseFlexibleTime(records[0].ends_at), '06:00');
});

test('xlsx missing worksheets returns actionable error details', async () => {
  const buf = await packXlsx({
    'xl/workbook.xml':
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/></workbook>`,
  });
  await assert.rejects(
    () => parseXlsxBuffer(buf),
    (err) => {
      assert.match(err.message, /no usable worksheets|No worksheets found/i);
      assert.equal(err.code, 'INVALID_WORKBOOK');
      assert.equal(err.details.reason, 'no_sheets_discovered');
      return true;
    }
  );
});

test('directory test override available for identity fixtures', async () => {
  setEmployeeDirectoryForTests(() => [{ id: '1', email: 'a@example.com', name: 'Ada' }]);
  const { listEmployees } = require('../../api/lib/user-directory');
  const list = await listEmployees({ q: 'ada' });
  assert.equal(list[0].email, 'a@example.com');
  setEmployeeDirectoryForTests(null);
});

test('harness CSV row with start/end and no shift code is matched (not skipped)', async () => {
  // Exact CSV shape from scripts/control-room/schedule-import-pg-harness.js
  const stationKey = 'import-harness-test';
  const stationId = '11111111-1111-4111-8111-111111111111';
  setEmployeeDirectoryForTests(() => [
    { id: 'e1', email: 'sched.import@example.test', name: 'Sched Import' },
  ]);
  try {
    const csv =
      `employee_email,station_key,work_date,shift_start,shift_end,assignment_category\n` +
      `sched.import@example.test,${stationKey},2099-01-06,06:00,18:00,operator\n`;
    const { records } = rowsToObjects(parseCsv(csv), 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].shift_code, undefined);

    const { rows } = await matchRecords({
      pool: mockMatchPool({
        stations: [{ id: stationId, key: stationKey, name: 'Import Harness Station', active: true }],
      }),
      records,
      mapping: {
        employee_email: 'employee_email',
        station: 'station_key',
        work_date: 'work_date',
        shift_start: 'shift_start',
        shift_end: 'shift_end',
        assignment_category: 'assignment_category',
        default_station_id: stationId,
      },
      timezone: 'UTC',
      defaultStationId: stationId,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].match_status, 'matched');
    assert.notEqual(rows[0].validation_status, 'skipped');
    assert.equal(rows[0].normalized.operator_email, 'sched.import@example.test');
    assert.equal(rows[0].normalized.work_date, '2099-01-06');
    assert.equal(rows[0].normalized.role_context, 'operator');
    assert.match(rows[0].normalized.starts_at, /T06:00:00/);
    assert.match(rows[0].normalized.ends_at, /T18:00:00/);
  } finally {
    setEmployeeDirectoryForTests(null);
  }
});

test('OFF/PTO codes remain skipped; missing times yield MISSING_SHIFT_TIMES', async () => {
  setEmployeeDirectoryForTests(() => [
    { id: 'e1', email: 'sched.import@example.test', name: 'Sched Import' },
  ]);
  try {
    const stationId = '22222222-2222-4222-8222-222222222222';
    const pool = mockMatchPool({
      stations: [{ id: stationId, key: 'plant-a', name: 'Plant A', active: true }],
    });
    const mapping = {
      employee_email: 'employee_email',
      station: 'station_key',
      work_date: 'work_date',
      shift_start: 'shift_start',
      shift_end: 'shift_end',
      shift_code: 'shift_code',
      default_station_id: stationId,
    };
    const off = await matchRecords({
      pool,
      records: [
        {
          employee_email: 'sched.import@example.test',
          station_key: 'plant-a',
          work_date: '2099-01-07',
          shift_code: 'Off',
        },
      ],
      mapping,
      timezone: 'UTC',
      defaultStationId: stationId,
    });
    assert.equal(off.rows[0].match_status, 'skipped');

    const missing = await matchRecords({
      pool,
      records: [
        {
          employee_email: 'sched.import@example.test',
          station_key: 'plant-a',
          work_date: '2099-01-07',
        },
      ],
      mapping,
      timezone: 'UTC',
      defaultStationId: stationId,
    });
    assert.notEqual(missing.rows[0].match_status, 'skipped');
    assert.ok(missing.rows[0].errors.some((e) => e.code === 'MISSING_SHIFT_TIMES'));
  } finally {
    setEmployeeDirectoryForTests(null);
  }
});
