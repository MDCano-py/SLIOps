/**
 * Isolated browser harness for Chemical Logistics mount + Control Room smoke.
 *
 * Usage (no Appgate required — stubs network):
 *   node scripts/integrity/browser-harness.mjs
 *
 * Requires: npm i -D playwright  (or use system chromium via PLAYWRIGHT_CHROMIUM)
 * If Playwright is unavailable, exits 2 with NOT RUN and prints the runnable command.
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '../..');

const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
};

function serveStatic(port) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (url.pathname.startsWith('/api/maintainx')) {
        const path = url.searchParams.get('path') || '';
        if (path === '/me') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              authenticated: true,
              email: 'harness@example.test',
              name: 'Harness',
              permissions: ['admin', 'ops_logistics.manage'],
            })
          );
          return;
        }
        if (path === '/hub/ops-intel/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ logistics_ready: true }));
          return;
        }
        if (path === '/hub/ops-intel/sites') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              sites: [
                {
                  site: 'Alpha',
                  chemical: 'N100',
                  customer: 'Cust',
                  current_gal: 100,
                  capacity_gal: 500,
                  deliverable_gal: 400,
                  days_until_empty: 4,
                  risk: 'schedule',
                  reason: ['low'],
                  site_key: 'alpha::n100',
                },
              ],
            })
          );
          return;
        }
        if (path.startsWith('/hub/ops-intel/plan')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              plan: { version: 1, status: 'draft' },
              stops: [],
              assignments: [],
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      let filePath = join(ROOT, url.pathname === '/' ? 'ops-logistics.html' : url.pathname);
      if (!existsSync(filePath)) {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      const body = readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
      res.end(body);
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    console.error('NOT RUN: playwright not installed');
    console.error('Install with: npm i -D playwright && npx playwright install chromium');
    console.error('Then: node scripts/integrity/browser-harness.mjs');
    process.exit(2);
  }

  const port = 34567;
  const server = await serveStatic(port);
  const browser = await playwright.chromium.launch({ headless: true });
  const page = await browser.newPage();
  const apiHits = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/maintainx')) apiHits.push(req.url());
  });

  try {
    await page.goto(`http://127.0.0.1:${port}/ops-logistics.html`, {
      waitUntil: 'networkidle',
    });
    await page.click('#refresh');
    await page.waitForTimeout(500);
    const schema = await page.textContent('#schema');
    const refreshHit = apiHits.some((u) => u.includes('ops-intel/status') || u.includes('ops-intel/sites'));
    console.log(refreshHit ? 'PASS A17_refresh_calls_api' : 'FAIL A17_refresh_calls_api');
    console.log(
      schema && /ready|Database/i.test(schema)
        ? `PASS A17_schema_status (${schema})`
        : `FAIL A17_schema_status (${schema})`
    );

    // Mount module present
    const hasMount = await page.evaluate(() => !!window.HubOpsLogistics?.mount);
    console.log(hasMount ? 'PASS A17_mount_export' : 'FAIL A17_mount_export');

    const failed = !refreshHit || !hasMount;
    process.exit(failed ? 1 : 0);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
