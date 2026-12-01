'use strict';

/**
 * MaintainX inventory HTTP client.
 * Server-side only. Never logs API keys or full bearer tokens.
 */

const MAINTAINX_ORIGIN = 'https://api.getmaintainx.com';
const MAINTAINX_BASE = `${MAINTAINX_ORIGIN}/v1`;
const ALLOWED_RESOURCE_PATHS = new Set(['/locations', '/assets', '/workorders']);

const DEFAULT_TIMEOUT_MS = Number(process.env.MAINTAINX_TIMEOUT_MS || 30_000);
const DEFAULT_MAX_RETRIES = Number(process.env.MAINTAINX_MAX_RETRIES || 4);
const DEFAULT_PAGE_LIMIT = Number(process.env.MAINTAINX_PAGE_LIMIT || 100);
/** Conservative shared pacing — raised after production 429s during asset sync. */
const DEFAULT_MIN_INTERVAL_MS = Number(process.env.MAINTAINX_MIN_INTERVAL_MS || 350);
const DEFAULT_COOLDOWN_CAP_MS = Number(process.env.MAINTAINX_COOLDOWN_CAP_MS || 120_000);

/** Process-wide request gate so parallel callers still honor pacing + Retry-After. */
let nextSlotAt = 0;
let sharedCooldownUntil = 0;
let paceChain = Promise.resolve();

function parseRetryAfterMs(headers, body) {
  const raw =
    headers?.retryAfter ||
    headers?.['retry-after'] ||
    headers?.['Retry-After'] ||
    null;
  if (raw != null && String(raw).trim() !== '') {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum >= 0) return Math.min(asNum * 1000, DEFAULT_COOLDOWN_CAP_MS);
    const asDate = Date.parse(String(raw));
    if (!Number.isNaN(asDate)) return Math.min(Math.max(asDate - Date.now(), 0), DEFAULT_COOLDOWN_CAP_MS);
  }
  const reset =
    headers?.rateLimitReset ||
    headers?.['x-ratelimit-reset'] ||
    headers?.['ratelimit-reset'] ||
    body?.retryAfter ||
    null;
  if (reset != null) {
    const n = Number(reset);
    if (Number.isFinite(n) && n > 1e9) return Math.min(Math.max(n * 1000 - Date.now(), 0), DEFAULT_COOLDOWN_CAP_MS);
    if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, DEFAULT_COOLDOWN_CAP_MS);
  }
  return null;
}

function noteRateLimitCooldown(ms) {
  if (!ms || ms <= 0) return;
  sharedCooldownUntil = Math.max(sharedCooldownUntil, Date.now() + Math.min(ms, DEFAULT_COOLDOWN_CAP_MS));
}

async function waitForSharedPace() {
  const run = async () => {
    const now = Date.now();
    const waitUntil = Math.max(nextSlotAt, sharedCooldownUntil, now);
    const delay = waitUntil - now;
    if (delay > 0) await sleep(delay);
    nextSlotAt = Date.now() + DEFAULT_MIN_INTERVAL_MS;
  };
  const queued = paceChain.then(run, run);
  paceChain = queued.catch(() => {});
  await queued;
}

/** Test helper — reset shared pacing state between unit tests. */
function resetSharedPaceForTests() {
  nextSlotAt = 0;
  sharedCooldownUntil = 0;
  paceChain = Promise.resolve();
}

function orgScope() {
  return String(process.env.MAINTAINX_ORG_ID || process.env.MAINTAINX_ORG_SCOPE || 'default');
}

function getApiKey() {
  const key = process.env.MAINTAINX_API_KEY;
  if (!key) {
    const err = new Error('MAINTAINX_API_KEY is not configured');
    err.code = 'MAINTAINX_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  return key;
}

function connectionStatus() {
  const configured = Boolean(process.env.MAINTAINX_API_KEY);
  return {
    configured,
    origin: MAINTAINX_ORIGIN,
    org_scope: orgScope(),
    org_header_configured: Boolean(process.env.MAINTAINX_ORG_ID),
    page_limit: DEFAULT_PAGE_LIMIT,
    min_interval_ms: DEFAULT_MIN_INTERVAL_MS,
    max_retries: DEFAULT_MAX_RETRIES,
    sync_interval_minutes: Number(process.env.MAINTAINX_SYNC_INTERVAL_MINUTES || 15),
    periodic_sync_enabled: String(process.env.MAINTAINX_PERIODIC_SYNC || '').toLowerCase() === 'true',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitter(baseMs) {
  const spread = Math.floor(baseMs * 0.3);
  return baseMs + Math.floor(Math.random() * (spread + 1));
}

/**
 * Restrict pagination URLs to MaintainX API origin + expected resource paths.
 * Accepts absolute URLs or relative /v1/... paths from nextPageUrl.
 */
function resolvePaginationUrl(nextPageUrl, resource) {
  if (!nextPageUrl) return null;
  const expectedPath = `/${resource}`;
  let url;
  try {
    url = new URL(nextPageUrl, MAINTAINX_BASE);
  } catch {
    const err = new Error('Invalid MaintainX pagination URL');
    err.code = 'MX_PAGINATION_URL_INVALID';
    throw err;
  }
  if (url.origin !== MAINTAINX_ORIGIN) {
    const err = new Error('MaintainX pagination URL origin rejected');
    err.code = 'MX_PAGINATION_ORIGIN_REJECTED';
    throw err;
  }
  if (!url.pathname.startsWith('/v1/')) {
    const err = new Error('MaintainX pagination path rejected');
    err.code = 'MX_PAGINATION_PATH_REJECTED';
    throw err;
  }
  const resourcePath = url.pathname.slice('/v1'.length).split('?')[0];
  const normalized = resourcePath.endsWith('/') ? resourcePath.slice(0, -1) : resourcePath;
  if (!ALLOWED_RESOURCE_PATHS.has(normalized) || normalized !== expectedPath) {
    const err = new Error(`MaintainX pagination resource mismatch for ${resource}`);
    err.code = 'MX_PAGINATION_RESOURCE_REJECTED';
    throw err;
  }
  return url.toString();
}

async function maintainxRequest(pathOrUrl, { method = 'GET', body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const apiKey = getApiKey();
  const url = pathOrUrl.startsWith('http')
    ? pathOrUrl
    : `${MAINTAINX_BASE}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`;

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };
  if (process.env.MAINTAINX_ORG_ID) {
    headers['x-organization-id'] = process.env.MAINTAINX_ORG_ID;
  }

  const opts = { method, headers };
  if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  opts.signal = controller.signal;

  try {
    const res = await fetch(url, opts);
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    return {
      ok: res.ok,
      status: res.status,
      json,
      headers: {
        retryAfter: res.headers.get('retry-after'),
        rateLimitReset: res.headers.get('x-ratelimit-reset') || res.headers.get('ratelimit-reset'),
        rateLimitRemaining: res.headers.get('x-ratelimit-remaining') || res.headers.get('ratelimit-remaining'),
        rateLimitLimit: res.headers.get('x-ratelimit-limit') || res.headers.get('ratelimit-limit'),
      },
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeout = new Error('MaintainX request timed out');
      timeout.code = 'MX_TIMEOUT';
      timeout.status = 504;
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function maintainxRequestWithRetry(pathOrUrl, options = {}) {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  let attempt = 0;
  let lastError;

  while (attempt <= maxRetries) {
    try {
      await waitForSharedPace();
      const result = await maintainxRequest(pathOrUrl, options);
      if (result.status === 429 || result.status >= 500) {
        const headerMs = parseRetryAfterMs(result.headers, result.json);
        const backoff = headerMs != null
          ? Math.max(headerMs, DEFAULT_MIN_INTERVAL_MS)
          : jitter(Math.min(1000 * 2 ** attempt, 30_000));
        noteRateLimitCooldown(backoff);
        if (attempt >= maxRetries) {
          const err = new Error(`MaintainX upstream error HTTP ${result.status}`);
          err.code = result.status === 429 ? 'MX_RATE_LIMITED' : 'MX_UPSTREAM_ERROR';
          err.status = result.status;
          err.detail = result.json;
          err.retry_after_ms = backoff;
          throw err;
        }
        await sleep(backoff);
        attempt += 1;
        continue;
      }
      const remaining = Number(result.headers.rateLimitRemaining);
      if (Number.isFinite(remaining) && remaining <= 2) {
        const resetMs = parseRetryAfterMs(result.headers, result.json) || DEFAULT_MIN_INTERVAL_MS * 4;
        noteRateLimitCooldown(resetMs);
      }
      return result;
    } catch (err) {
      lastError = err;
      if (err.code === 'MX_TIMEOUT' || err.code === 'MX_RATE_LIMITED' || err.code === 'MX_UPSTREAM_ERROR') {
        if (attempt >= maxRetries) throw err;
        const backoff = err.retry_after_ms || jitter(Math.min(1000 * 2 ** attempt, 30_000));
        noteRateLimitCooldown(backoff);
        await sleep(backoff);
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
  throw lastError || new Error('MaintainX request failed');
}

/**
 * Paginate a MaintainX collection using cursor / nextPageUrl.
 * @param {'locations'|'assets'|'workorders'} resource
 */
async function paginateResource(resource, {
  limit = DEFAULT_PAGE_LIMIT,
  maxPages = Number(process.env.MAINTAINX_MAX_PAGES || 500),
  query = {},
  onPage = null,
  signal = null,
} = {}) {
  if (!ALLOWED_RESOURCE_PATHS.has(`/${resource}`)) {
    const err = new Error(`Unsupported MaintainX resource: ${resource}`);
    err.code = 'MX_UNSUPPORTED_RESOURCE';
    throw err;
  }

  const collectionKey = resource;
  const seenCursors = new Set();
  const seenIds = new Set();
  const records = [];
  let cursor = query.cursor || null;
  let pages = 0;
  let nextPageUrl = null;
  let duplicates = 0;

  while (pages < maxPages) {
    if (signal?.aborted) {
      const err = new Error('MaintainX pagination aborted');
      err.code = 'MX_ABORTED';
      throw err;
    }

    let requestUrl;
    if (nextPageUrl) {
      requestUrl = resolvePaginationUrl(nextPageUrl, resource);
    } else {
      const params = new URLSearchParams();
      params.set('limit', String(limit));
      if (cursor) params.set('cursor', cursor);
      for (const [k, v] of Object.entries(query)) {
        if (k === 'cursor' || k === 'limit' || v == null || v === '') continue;
        params.set(k, String(v));
      }
      requestUrl = `/${resource}?${params.toString()}`;
    }

    if (cursor) {
      if (seenCursors.has(cursor)) {
        const err = new Error('MaintainX pagination cursor loop detected');
        err.code = 'MX_PAGINATION_LOOP';
        throw err;
      }
      seenCursors.add(cursor);
    }

    const result = await maintainxRequestWithRetry(requestUrl);
    if (!result.ok) {
      const err = new Error(`MaintainX ${resource} list failed`);
      err.code = 'MX_LIST_FAILED';
      err.status = result.status;
      err.detail = result.json;
      throw err;
    }

    if (!result.json || typeof result.json !== 'object' || Array.isArray(result.json)) {
      const err = new Error(`MaintainX ${resource} response envelope is invalid`);
      err.code = 'MX_MALFORMED_ENVELOPE';
      err.status = result.status;
      throw err;
    }
    if (!Object.prototype.hasOwnProperty.call(result.json, collectionKey)) {
      const err = new Error(`MaintainX ${resource} response missing collection "${collectionKey}"`);
      err.code = 'MX_MALFORMED_ENVELOPE';
      err.status = result.status;
      err.detail = { keys: Object.keys(result.json).slice(0, 40) };
      throw err;
    }
    if (!Array.isArray(result.json[collectionKey])) {
      const err = new Error(`MaintainX ${resource} collection is not an array`);
      err.code = 'MX_MALFORMED_ENVELOPE';
      err.status = result.status;
      throw err;
    }

    const pageRecords = result.json[collectionKey];
    pages += 1;
    let missingIds = 0;

    for (const row of pageRecords) {
      const id = row?.id != null ? String(row.id).trim() : '';
      if (!id) {
        missingIds += 1;
        continue;
      }
      if (seenIds.has(id)) {
        duplicates += 1;
        continue;
      }
      seenIds.add(id);
      records.push(row);
    }
    if (missingIds > 0) {
      const err = new Error(`MaintainX ${resource} page contains ${missingIds} record(s) without id`);
      err.code = 'MX_MALFORMED_RECORD';
      err.partial = { records, pages, duplicates };
      throw err;
    }

    if (typeof onPage === 'function') {
      await onPage({
        page: pages,
        pageCount: pageRecords.length,
        totalSoFar: records.length,
        nextCursor: result.json?.nextCursor || null,
      });
    }

    const nextCursor = result.json?.nextCursor || null;
    nextPageUrl = result.json?.nextPageUrl || null;
    if (!nextCursor && !nextPageUrl) break;

    if (pages >= maxPages) {
      const err = new Error(`MaintainX ${resource} pagination exceeded max pages (${maxPages})`);
      err.code = 'MX_PAGINATION_INCOMPLETE';
      err.partial = { records, pages, duplicates };
      throw err;
    }

    if (nextCursor) {
      cursor = String(nextCursor);
      nextPageUrl = null;
    } else {
      // Follow validated nextPageUrl directly (cursor optional on the URL).
      resolvePaginationUrl(nextPageUrl, resource);
      cursor = null;
    }

    await sleep(DEFAULT_MIN_INTERVAL_MS);
  }

  return {
    resource,
    records,
    pages,
    duplicates,
    complete: true,
    org_scope: orgScope(),
  };
}

module.exports = {
  MAINTAINX_ORIGIN,
  MAINTAINX_BASE,
  orgScope,
  connectionStatus,
  getApiKey,
  resolvePaginationUrl,
  maintainxRequest,
  maintainxRequestWithRetry,
  paginateResource,
  parseRetryAfterMs,
  resetSharedPaceForTests,
  waitForSharedPace,
  noteRateLimitCooldown,
};
