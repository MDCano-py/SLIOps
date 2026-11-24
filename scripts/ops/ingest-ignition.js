'use strict';
/** Run as an authenticated host-local scheduled job, never exposed as an HTTP write endpoint. */
const {pullIgnition}=require('../../api/lib/ops-platform/ignition');
const {ingestCsv}=require('../../api/lib/ops-intel/store');
async function main(){const feed=await pullIgnition();
 const output={source:feed.source_id,sha256:feed.sha256,rows:feed.preview.row_count,warnings:feed.preview.warnings};
 if(process.argv.includes('--dry-run')){console.log(JSON.stringify({...output,dry_run:true}));return;}
 if(process.env.IGNITION_SYNC_ENABLED!=='on')throw Error('IGNITION_SYNC_ENABLED=on required for database ingestion');
 const result=await ingestCsv(feed.csv,`ignition-${feed.source_id}.csv`,'service:ignition-readonly');
 console.log(JSON.stringify({...output,duplicate:result.duplicate,import_id:result.import.id}));}
main().catch(e=>{console.error(JSON.stringify({error:e.code||'IGNITION_JOB_FAILED',message:e.message}));process.exitCode=1;});
