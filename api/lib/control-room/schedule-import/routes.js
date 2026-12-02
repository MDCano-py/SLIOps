'use strict';

const authErrors = require('../../auth-errors');
const { recordSecurityAudit } = require('../../security-audit');
const { CONTROL_ROOM_PERMS, hasCrPerm, canViewControlRoom } = require('../permissions');
const service = require('./service');
const store = require('./store');
const { hoursBetween } = require('./match');
const JSZip = require('jszip');
const { safeText } = require('../../ops-intel/xlsx');

function json(res, status, body) {
  res.status(status).json(body);
  return true;
}

function parseBody(req) {
  if (!req.body) return null;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return typeof req.body === 'object' ? req.body : null;
}

function canImport(permissions) {
  return (
    hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleManage) ||
    hasCrPerm(permissions, 'control_room_schedule_import') ||
    hasCrPerm(permissions, CONTROL_ROOM_PERMS.supervisor)
  );
}

function canPublishImport(permissions) {
  return (
    hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleManage) ||
    hasCrPerm(permissions, 'control_room_schedule_import_publish') ||
    hasCrPerm(permissions, CONTROL_ROOM_PERMS.supervisor)
  );
}

function canViewImportHistory(permissions) {
  return (
    canImport(permissions) ||
    hasCrPerm(permissions, 'control_room_schedule_import_history') ||
    canViewControlRoom(permissions)
  );
}

function decodeUpload(body) {
  const filename = String(body.filename || body.file_name || 'schedule.xlsx');
  const contentType = body.content_type || body.media_type || null;
  const b64 = body.data_base64 || body.content_base64;
  if (!b64) {
    const err = new Error('data_base64 required');
    err.status = 400;
    throw err;
  }
  const buffer = Buffer.from(String(b64), 'base64');
  return { filename, contentType, buffer };
}

async function buildScheduleExportWorkbook(assignments) {
  const zip = new JSZip();
  const headers = [
    'Employee',
    'Email',
    'Station ID',
    'Work Date',
    'Starts At',
    'Ends At',
    'Category',
    'Shift Label',
    'Scheduled Hours',
    'Source',
    'Status',
  ];
  const rows = [
    headers,
    ...assignments.map((a) => [
      a.operator_name || a.operator_email,
      a.operator_email,
      a.station_id,
      String(a.work_date).slice(0, 10),
      a.starts_at,
      a.ends_at,
      a.role_context || '',
      a.shift_label || '',
      a.scheduled_hours != null
        ? a.scheduled_hours
        : hoursBetween(a.starts_at, a.ends_at) ?? '',
      a.source || 'manual',
      a.status || 'published',
    ]),
  ];
  function xml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function column(n) {
    let s = '';
    while (n) {
      n--;
      s = String.fromCharCode(65 + (n % 26)) + s;
      n = Math.floor(n / 26);
    }
    return s;
  }
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
    .map(
      (row, ri) =>
        `<row r="${ri + 1}">${row
          .map(
            (v, ci) =>
              `<c r="${column(ci + 1)}${ri + 1}" t="inlineStr"><is><t xml:space="preserve">${xml(safeText(v))}</t></is></c>`
          )
          .join('')}</row>`
    )
    .join('')}</sheetData></worksheet>`;
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  );
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Schedule" sheetId="1" r:id="rId1"/></sheets></workbook>`
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  );
  zip.file('xl/worksheets/sheet1.xml', sheet);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function handleScheduleImportRoutes(path, req, res, ctx) {
  if (!path.startsWith('/hub/control-room/schedule-import') && path !== '/hub/control-room/schedule-export' && path !== '/hub/control-room/schedule-hours' && !path.startsWith('/hub/control-room/shift-templates')) {
    return false;
  }

  const method = req.method || 'GET';
  const actorEmail = ctx.actorEmail;
  const permissions = ctx.permissions || [];
  const q = req.query || {};

  if (!actorEmail) return json(res, 401, authErrors.wosUnauthorizedBody());

  try {
    // ----- Templates download (static content) -----
    if (path === '/hub/control-room/schedule-import/template' && method === 'GET') {
      if (!canViewImportHistory(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const format = String(q.format || 'csv').toLowerCase();
      if (format === 'csv') {
        const csv =
          'employee_email,employee_name,station_key,work_date,shift_start,shift_end,assignment_category,shift_label,notes\n' +
          'jane.doe@example.com,Jane Doe,plant-a,2026-12-08,06:00,18:00,operator,Day,\n';
        return json(res, 200, {
          filename: 'wos-schedule-import-template.csv',
          media_type: 'text/csv',
          data_base64: Buffer.from(csv, 'utf8').toString('base64'),
        });
      }
      const xlsx = await buildScheduleExportWorkbook([]);
      return json(res, 200, {
        filename: 'wos-schedule-import-template.xlsx',
        media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        data_base64: xlsx.toString('base64'),
        note: 'Empty workbook shell; prefer CSV template for row-based imports. Streamline-specific workbook mapping is configurable after inspection.',
      });
    }

    if (path === '/hub/control-room/schedule-import/upload' && method === 'POST') {
      if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const body = parseBody(req) || {};
      const { filename, contentType, buffer } = decodeUpload(body);
      const result = await service.uploadWorkbook({
        buffer,
        filename,
        contentType,
        actorEmail,
      });
      recordSecurityAudit('control_room.schedule_import_upload', {
        actor: actorEmail,
        batch_id: result.batch?.id,
        duplicate: !!result.duplicate,
        sha256: result.batch?.sha256,
      });
      return json(res, result.duplicate ? 200 : 201, result);
    }

    const batchMatch = path.match(/^\/hub\/control-room\/schedule-import\/batches\/([^/]+)(?:\/(configure|validate|preview|publish|source))?$/);
    if (batchMatch) {
      const batchId = decodeURIComponent(batchMatch[1]);
      const action = batchMatch[2];

      if (!action && method === 'GET') {
        if (!canViewImportHistory(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
        const batch = await store.getBatch(batchId);
        if (!batch) return json(res, 404, { error: 'Batch not found' });
        // Never return full grid to unauthorized; strip _grids for viewers without import.
        const safe = { ...batch };
        if (safe.preview_json && !canImport(permissions)) {
          const { _grids, ...rest } = safe.preview_json;
          safe.preview_json = rest;
        }
        return json(res, 200, { batch: safe });
      }

      if (action === 'configure' && method === 'POST') {
        if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
        const body = parseBody(req) || {};
        const result = await service.configureBatch(batchId, body, actorEmail);
        if (body.save_template_name) {
          await store.saveImportTemplate({
            name: body.save_template_name,
            schedule_format: body.schedule_format || result.batch.schedule_format,
            mapping_json: body.mapping || body.mapping_json || result.batch.mapping_json,
            timezone: body.timezone || result.batch.timezone,
            created_by: actorEmail,
          });
        }
        return json(res, 200, result);
      }

      if (action === 'validate' && method === 'POST') {
        if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
        const result = await service.validateBatch(batchId);
        return json(res, 200, result);
      }

      if (action === 'preview' && method === 'GET') {
        if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
        const batch = await store.getBatch(batchId);
        if (!batch) return json(res, 404, { error: 'Batch not found' });
        // Preview never writes operational schedule rows.
        const result = await service.validateBatch(batchId);
        await store.updateBatch(batchId, { status: result.validation.ok ? 'previewed' : 'configured' });
        return json(res, 200, {
          preview_only: true,
          writes_schedule: false,
          ...result,
        });
      }

      if (action === 'publish' && method === 'POST') {
        if (!canPublishImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
        const body = parseBody(req) || {};
        const result = await service.publish(batchId, actorEmail, { confirm: !!body.confirm });
        recordSecurityAudit('control_room.schedule_import_publish', {
          actor: actorEmail,
          batch_id: batchId,
          summary: result.summary,
        });
        return json(res, 200, result);
      }

      if (action === 'source' && method === 'GET') {
        if (!canViewImportHistory(permissions) || !canImport(permissions)) {
          return json(res, 403, authErrors.wosForbiddenBody());
        }
        const batch = await store.getBatch(batchId);
        if (!batch) return json(res, 404, { error: 'Batch not found' });
        if (!batch.object_key) {
          return json(res, 404, {
            error: 'Original file not retained in object storage for this batch',
            code: 'SOURCE_UNAVAILABLE',
            sha256: batch.sha256,
          });
        }
        try {
          const storage = require('../../storage');
          const obj = await storage.getObject({ key: batch.object_key });
          const bodyBuf = Buffer.isBuffer(obj?.body) ? obj.body : Buffer.from(obj?.body || '');
          return json(res, 200, {
            filename: batch.original_filename,
            sha256: batch.sha256,
            media_type: batch.content_type,
            data_base64: bodyBuf.toString('base64'),
          });
        } catch (err) {
          return json(res, 503, { error: err.message, code: 'SOURCE_FETCH_FAILED' });
        }
      }
    }

    if (path === '/hub/control-room/schedule-import/batches' && method === 'GET') {
      if (!canViewImportHistory(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const batches = await store.listBatches({ limit: q.limit });
      return json(res, 200, { batches });
    }

    if (path === '/hub/control-room/schedule-import/mapping-templates' && method === 'GET') {
      if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      return json(res, 200, { templates: await store.listImportTemplates() });
    }

    if (path === '/hub/control-room/schedule-import/employee-aliases' && method === 'POST') {
      if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const body = parseBody(req) || {};
      const row = await store.saveEmployeeAlias({
        alias_display: body.alias || body.alias_display,
        employee_email: body.employee_email,
        employee_user_id: body.employee_user_id,
        approved_by: actorEmail,
      });
      return json(res, 201, { alias: row });
    }

    if (path === '/hub/control-room/schedule-import/station-aliases' && method === 'POST') {
      if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const body = parseBody(req) || {};
      const row = await store.saveStationAlias({
        alias_display: body.alias || body.alias_display,
        station_id: body.station_id,
        approved_by: actorEmail,
      });
      return json(res, 201, { alias: row });
    }

    if (path === '/hub/control-room/shift-templates' && method === 'GET') {
      if (!canViewControlRoom(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      return json(res, 200, { templates: await store.listShiftTemplates() });
    }

    if (path === '/hub/control-room/shift-templates' && method === 'POST') {
      if (!canImport(permissions)) return json(res, 403, authErrors.wosForbiddenBody());
      const body = parseBody(req) || {};
      const row = await store.upsertShiftTemplate({ ...body, created_by: actorEmail });
      return json(res, 201, { template: row });
    }

    if (path === '/hub/control-room/schedule-hours' && method === 'GET') {
      if (!canViewControlRoom(permissions) && !hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleView)) {
        return json(res, 403, authErrors.wosForbiddenBody());
      }
      const { getControlRoomStore } = require('../store');
      const cr = getControlRoomStore();
      const result = await cr.listSchedule({
        station_id: q.station_id,
        work_date_from: q.from || q.work_date_from,
        work_date_to: q.to || q.work_date_to,
        operator_email: q.operator_email,
      });
      const byEmployee = {};
      const byStation = {};
      const byCategory = {};
      for (const a of result.assignments || []) {
        if (a.status === 'cancelled' || a.status === 'superseded') continue;
        const hrs =
          a.scheduled_hours != null ? Number(a.scheduled_hours) : hoursBetween(a.starts_at, a.ends_at) || 0;
        const email = a.operator_email;
        byEmployee[email] = (byEmployee[email] || 0) + hrs;
        byStation[a.station_id] = (byStation[a.station_id] || 0) + hrs;
        const cat = a.role_context || 'operator';
        byCategory[cat] = (byCategory[cat] || 0) + hrs;
      }
      return json(res, 200, {
        disclaimer: 'Scheduled hours only — not payroll or timekeeping.',
        from: q.from || q.work_date_from || null,
        to: q.to || q.work_date_to || null,
        by_employee: byEmployee,
        by_station: byStation,
        by_category: byCategory,
        assignment_count: (result.assignments || []).length,
      });
    }

    if (path === '/hub/control-room/schedule-export' && method === 'GET') {
      if (!canViewControlRoom(permissions) && !hasCrPerm(permissions, CONTROL_ROOM_PERMS.scheduleView)) {
        return json(res, 403, authErrors.wosForbiddenBody());
      }
      const { getControlRoomStore } = require('../store');
      const cr = getControlRoomStore();
      const result = await cr.listSchedule({
        station_id: q.station_id,
        work_date_from: q.from || q.work_date_from,
        work_date_to: q.to || q.work_date_to,
        operator_email: q.operator_email,
      });
      const assignments = (result.assignments || []).filter(
        (a) => a.status !== 'cancelled' && a.status !== 'superseded'
      );
      const format = String(q.format || 'xlsx').toLowerCase();
      if (format === 'csv') {
        const lines = [
          'employee_email,station_id,work_date,starts_at,ends_at,assignment_category,shift_label,scheduled_hours,source,status',
        ];
        for (const a of assignments) {
          lines.push(
            [
              a.operator_email,
              a.station_id,
              String(a.work_date).slice(0, 10),
              a.starts_at,
              a.ends_at,
              a.role_context || '',
              a.shift_label || '',
              a.scheduled_hours != null ? a.scheduled_hours : hoursBetween(a.starts_at, a.ends_at) ?? '',
              a.source || 'manual',
              a.status || 'published',
            ]
              .map((v) => `"${String(v).replace(/"/g, '""')}"`)
              .join(',')
          );
        }
        return json(res, 200, {
          filename: 'wos-schedule-export.csv',
          media_type: 'text/csv',
          data_base64: Buffer.from(lines.join('\n'), 'utf8').toString('base64'),
          disclaimer: 'Scheduled hours from published WOS records — not payroll.',
        });
      }
      const buf = await buildScheduleExportWorkbook(assignments);
      return json(res, 200, {
        filename: 'wos-schedule-export.xlsx',
        media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        data_base64: buf.toString('base64'),
        disclaimer: 'Scheduled hours from published WOS records — not payroll.',
      });
    }
  } catch (err) {
    return json(res, err.status || 500, {
      error: err.message,
      code: err.code || 'SCHEDULE_IMPORT_ERROR',
      details: err.details || err.overlaps,
    });
  }

  return false;
}

module.exports = {
  handleScheduleImportRoutes,
  canImport,
  canPublishImport,
  buildScheduleExportWorkbook,
};
