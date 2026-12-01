'use strict';

/**
 * Read-only integration backlog diagnostics.
 * Never replays, deletes, or dispatches historical pending events.
 */

const hubPg = require('./db/postgres');
const { sanitizeIntegrationPayload } = require('./integration-events');

const { pool, nowIso } = hubPg;

const WRITE_CAPABLE_HINTS = new Set([
  'work_order.sent_to_maintainx',
  'document.signed',
  'document.approved',
  'document.uploaded',
]);

function classifySideEffects(eventType) {
  const type = String(eventType || '');
  if (WRITE_CAPABLE_HINTS.has(type) || type.startsWith('work_order.')) {
    return {
      class: 'external_write_capable',
      summary: 'May create or modify external records depending on n8n workflow configuration.',
      dispatch_eligible_without_review: false,
    };
  }
  if (type.startsWith('notification.')) {
    return {
      class: 'notification',
      summary: 'Likely notification fan-out; confirm n8n destinations before dispatch.',
      dispatch_eligible_without_review: false,
    };
  }
  if (type.startsWith('workflow_step.') || type.startsWith('request.')) {
    return {
      class: 'lifecycle_informational',
      summary: 'Workflow lifecycle signal. Downstream effects depend on n8n webhook configuration and are not established from WOS alone.',
      dispatch_eligible_without_review: false,
    };
  }
  return {
    class: 'unknown',
    summary: 'Side effects cannot be established from WOS alone. Inspect n8n workflows before any dispatch.',
    dispatch_eligible_without_review: false,
  };
}

function redactPayload(payload) {
  const safe = sanitizeIntegrationPayload(payload || {});
  // Keep classification fields only; strip large/sensitive blobs.
  return {
    event_type: safe.event_type || null,
    request_id: safe.request_id || null,
    request_number: safe.request_number || null,
    request_type: safe.request_type || null,
    status: safe.status || null,
    has_maintainx_id: Boolean(safe.maintainx_id),
    keys: Object.keys(safe).slice(0, 40),
  };
}

async function assessIntegrationBacklog({ limit = 100, status = 'pending' } = {}) {
  const statuses = String(status || 'pending')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const summary = await pool.query(
    `SELECT event_type, status, COUNT(*)::int AS count
     FROM integration_events
     WHERE status = ANY($1::text[])
     GROUP BY event_type, status
     ORDER BY count DESC, event_type ASC`,
    [statuses]
  );

  const rows = await pool.query(
    `SELECT id, event_type, status, attempts, dedupe_key, last_error,
            created_at, next_attempt_at, destination_system, source_system, payload
     FROM integration_events
     WHERE status = ANY($1::text[])
     ORDER BY created_at ASC
     LIMIT $2`,
    [statuses, Math.min(Math.max(Number(limit) || 100, 1), 500)]
  );

  const now = Date.now();
  const events = rows.rows.map((ev) => {
    const side = classifySideEffects(ev.event_type);
    const ageMs = now - new Date(ev.created_at).getTime();
    return {
      id: ev.id,
      event_type: ev.event_type,
      status: ev.status,
      attempts: ev.attempts,
      age_hours: Number.isFinite(ageMs) ? +(ageMs / 3600000).toFixed(2) : null,
      destination_system: ev.destination_system || 'n8n',
      source_system: ev.source_system || 'wos',
      dedupe_key: ev.dedupe_key,
      failure_reason: ev.last_error || null,
      next_attempt_at: ev.next_attempt_at || null,
      payload_classification: redactPayload(ev.payload),
      potential_external_side_effects: side.summary,
      side_effect_class: side.class,
      dispatch_eligible: false,
      recommended_disposition: side.class === 'lifecycle_informational'
        ? 'review_then_hold_or_discard_after_n8n_inspection'
        : 'hold_until_n8n_workflow_review',
    };
  });

  return {
    generated_at: nowIso(),
    read_only: true,
    historical_dispatch_blocked: true,
    note: 'This assessment never replays, deletes, or dispatches events. Downstream n8n inspection is required before any controlled release.',
    summary: summary.rows,
    total_listed: events.length,
    events,
    new_event_guidance: {
      recommendation: 'Process only newly created events after a cutover watermark; keep historical pending events quarantined until reviewed.',
      suggested_watermark_field: 'created_at',
    },
  };
}

module.exports = {
  assessIntegrationBacklog,
  classifySideEffects,
  redactPayload,
};
