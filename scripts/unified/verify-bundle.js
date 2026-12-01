#!/usr/bin/env node
'use strict';
/** Static release verification. Do not substitute this for staging acceptance. */
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..');const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const required=['index.html','hub.js','hub-ops-unified.js','hub-control-room-unified.js','hub-ops-unified.css',
 'ops-logistics-mount.js','ops-logistics.js','hub-schedule-import.js','legal-console.html','legal-console.js','legal-sign.html','legal-sign.js',
 'api/lib/hub/routes.js','api/lib/control-room/routes.js','api/lib/ops-platform/routes.js','api/lib/ops-intel/routes.js',
 'api/lib/legal-signing/routes.js','api/lib/legal-signing/service.js','api/lib/ops-platform/decisions.js',
 'api/lib/ops-platform/ignition.js','kie/decision-models/chemical-risk.dmn',
 'migrations/015_control_room.sql','migrations/016_template_action_links.sql','migrations/017_vendor_identity.sql','migrations/018_vendor_login_codes.sql','migrations/020_ops_logistics.sql','migrations/021_wos_unified_operations.sql',
 'migrations/022_legal_signing.sql','migrations/023_control_room_unified_fields.sql','migrations/024_legal_mail_outbox.sql'];
let failures=[];for(const item of required){if(!fs.existsSync(path.join(root,item)))failures.push('Missing '+item)}
const check=(condition,message)=>{if(!condition)failures.push(message);};
const html=read('index.html'),hub=read('api/lib/hub/routes.js'),proxy=read('api/maintainx.js'),pkg=JSON.parse(read('package.json')),lock=JSON.parse(read('package-lock.json'));
check(html.includes('hubPageOperations')&&html.includes('data-ops-view="control-room"'),'Control Room not rendered in Unified Operations shell');
check(html.includes('hub-control-room-unified.js'),'Unified Control Room frontend not loaded');
check(html.includes('data-ops-tab="logistics"')&&html.includes('data-ops-tab="calendar"'),'Missing calendar or logistics tab');
check(html.includes('data-cr-tab="handover"')&&html.includes('data-cr-tab="tasks"'),'Missing handovers or tasks tab');
check(/handleControlRoomRoutes\(\s*path,\s*req,\s*res,\s*\w+\s*\)/.test(hub),'Control Room API not mounted');
check(/handleLegalSigningRoutes\(\s*path,\s*req,\s*res,\s*\w+\s*\)/.test(hub),'Legal signing API not mounted');
check(/handlePlatformRoutes\(\s*path,\s*req,\s*res,\s*\w+\s*\)/.test(hub),'Operations API not mounted');
check(/handleOpsIntelRoutes\(\s*path,\s*req,\s*res,\s*\w+\s*\)/.test(hub),'Logistics API not mounted');
check(proxy.includes('assertSignedVendorEvidence'),'Vendor NDA/MSA evidence gate absent');
check(!html.includes('id="hubDevToolsPanel"'),'Demo UI must not ship in unified portal');
// Demo seed may remain for local-only tooling, but must stay fail-closed outside explicit admin+dev allow.
check(hub.includes('isDevDemoAllowed') && hub.includes("NODE_ENV === 'production'"),'Demo seed must stay gated for production');
// Staging test login is a security-gated staging aid; keep it fail-closed rather than deleting the module.
check(proxy.includes('/auth/staging-test-login'),'Staging test login route must remain explicitly wired for gated staging use');
check(fs.existsSync(path.join(root,'api/lib/staging-test-login.js')),'Staging test login module must remain for gated staging tests');
check(!read('api/lib/logout.js').includes("path === '/auth/staging-test-login'"),'Logout must not invoke staging bypass as a sign-in path');
check(fs.existsSync(path.join(root,'api/lib/legal-signing/outbox.js')),'Durable legal mail outbox missing');
check(pkg.dependencies?.['pdf-lib']==='1.17.1','PDF generation version missing');
check(lock.packages?.['node_modules/pdf-lib']?.version==='1.17.1','PDF package not represented in lockfile');
check(pkg.engines?.node==='>=24.22.1 <25','Runtime must use patched Node 24 baseline');
const nums=fs.readdirSync(path.join(root,'migrations')).filter(x=>/^\d+.*\.sql$/.test(x));const dups=Object.entries(nums.reduce((m,n)=>{let k=n.match(/^\d+/)[0];m[k]=(m[k]||0)+1;return m;},{})).filter(([,c])=>c>1);check(!dups.length,'Conflicting migration numbers '+JSON.stringify(dups));
const evidence={checked_at:new Date().toISOString(),source:'consolidated bundled WOS application',required_files_checked:required.length,migrations:nums,checks_passed:failures.length===0,failures,scope:'Static source-level assertions only; no real database, AuthBridge, KIE, Ignition, S3, email or user browser validation'};
console.log(JSON.stringify(evidence,null,2));if(failures.length)process.exitCode=1;
