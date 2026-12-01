#!/usr/bin/env node
'use strict';

/**
 * READ-ONLY integration backlog assessment.
 * Never replays, deletes, or dispatches events.
 */

const { loadDbEnv } = require('../db/env');
loadDbEnv();

async function main() {
  const { assessIntegrationBacklog } = require('../../api/lib/hub/integration-backlog');
  const limitArg = process.argv.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : 100;
  const result = await assessIntegrationBacklog({ limit, status: 'pending' });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
