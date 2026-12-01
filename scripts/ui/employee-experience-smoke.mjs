#!/usr/bin/env node
/**
 * Static + optional Playwright smoke for employee-experience release.
 * Does not touch live auth, Appgate, or production data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'hub-ops-unified.css'), 'utf8');
const opsJs = fs.readFileSync(path.join(root, 'hub-ops-unified.js'), 'utf8');
const crJs = fs.readFileSync(path.join(root, 'hub-control-room-unified.js'), 'utf8');

const checks = [];
function check( Cond, msg) {
  checks.push({ ok: !!Cond, msg });
  if (!Cond) console.error('FAIL', msg);
  else console.log('PASS', msg);
}

check(html.includes('>Operations</span>') || html.includes('<h1>Operations</h1>'), 'Operations rename present');
check(!html.includes('<h1>Unified Operations</h1>'), 'Unified Operations heading removed');
check(html.includes('id="opsCalendarGrid"'), 'Interactive calendar grid markup');
check(html.includes('id="opsImportScheduleBtn"'), 'Import Schedule action');
check(html.includes('id="crBoardKanban"'), 'Working Board kanban');
check(css.includes('wos-cr-board-kanban') && crJs.includes('Lessons Learned'), 'Board kanban styles + columns');
check(css.includes('wos-cal-grid') && css.includes('wos-cr-board-kanban'), 'Calendar + board CSS');
check(opsJs.includes('wos-cal-day') && opsJs.includes('runMxSyncAssets'), 'Calendar render + assets-only sync');
check(opsJs.includes('searchMxLocations') && opsJs.includes('opsSetupStationSelect'), 'Guided Station Setup selectors');
check(!html.includes('id="opsHandoverId" required'), 'Handover UUID not required free-text');
check(html.includes('id="opsHandoverLabel"'), 'Handover attachment uses selected record label');
check(crJs.includes('crBoardKanban') && crJs.includes('Configure stations.'), 'CR board + copy fixes');
check(html.includes('Start shift</button>') && !html.includes('Start real shift'), 'Start shift copy');

let playwrightResult = 'NOT RUN';
try {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const fileUrl = 'file:///' + path.join(root, 'index.html').replace(/\\/g, '/');
  await page.goto(fileUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  const ops = await page.locator('h1').filter({ hasText: 'Operations' }).count();
  const cal = await page.locator('#opsCalendarGrid').count();
  const board = await page.locator('#crBoardKanban').count();
  check(ops >= 1, 'Playwright: Operations heading visible');
  check(cal === 1, 'Playwright: calendar grid present');
  check(board === 1, 'Playwright: board kanban present');
  const shotDir = path.join(root, 'docs/employee-experience/screenshots');
  fs.mkdirSync(shotDir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(shotDir, 'ops-shell-desktop.png'), fullPage: false });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: path.join(shotDir, 'ops-shell-laptop.png'), fullPage: false });
  await browser.close();
  playwrightResult = 'PASS (DOM + screenshots; no authenticated session)';
} catch (err) {
  playwrightResult = `NOT RUN: ${err.message}`;
  console.warn('Playwright:', playwrightResult);
  console.warn('Runnable: npx playwright install chromium && node scripts/ui/employee-experience-smoke.mjs');
}

const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({
  checks: checks.length,
  passed: checks.filter((c) => c.ok).length,
  failed: failed.map((f) => f.msg),
  playwright: playwrightResult,
}, null, 2));
if (failed.length) process.exitCode = 1;
