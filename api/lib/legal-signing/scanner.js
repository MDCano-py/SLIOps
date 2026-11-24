'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { fail } = require('./core');

/**
 * Build a scanner with an explicit process runner. The application uses only the
 * default, real child_process.spawn runner. Tests inject a fake runner so they
 * don't require Unix /bin/true, /bin/false or an installed ClamAV binary.
 *
 * Production and staging remain fail-closed without a configured local AV.
 */
function createPdfScanner(spawnCommand = spawn) {
  return async function scanPdf(bytes) {
    const environment = String(process.env.NODE_ENV || 'development').toLowerCase();
    const mode = String(process.env.WOS_LEGAL_AV_MODE || '').toLowerCase();
    if (mode === 'off' && environment === 'development') {
      return { scanned: false, development_only: true };
    }
    if (mode !== 'clamav') fail(503, 'LOCAL_AV_SCANNING_REQUIRED');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wos-contract-'));
    const documentPath = path.join(dir, 'document.pdf');
    try {
      await fs.writeFile(documentPath, bytes, { mode: 0o600, flag: 'wx' });
      const command = process.env.WOS_LEGAL_CLAMSCAN_PATH || '/usr/bin/clamscan';
      const exitCode = await new Promise((resolve, reject) => {
        const child = spawnCommand(command, ['--no-summary', documentPath], {
          stdio: ['ignore', 'ignore', 'pipe'],
          shell: false,
          timeout: 30000,
        });
        child.on('error', () => reject(Object.assign(new Error('ClamAV unavailable'), {
          code: 'AV_UNAVAILABLE', status: 503,
        })));
        child.on('close', (code, signal) => {
          if (signal) {
            reject(Object.assign(new Error('ClamAV timed out'), {
              code: 'AV_TIMEOUT', status: 503,
            }));
          } else {
            resolve(code);
          }
        });
      });
      if (exitCode === 1) fail(422, 'DOCUMENT_MALWARE_DETECTED');
      if (exitCode !== 0) fail(503, 'DOCUMENT_MALWARE_SCAN_FAILED');
      return { scanned: true };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
}

const scanPdf = createPdfScanner();
module.exports = { scanPdf, createPdfScanner };
