#!/usr/bin/env node
'use strict';
/** Read-only infrastructure preflight. No writes, no dummy identities or secrets in output. */
const fs=require('node:fs'),path=require('node:path');
const {loadDbEnv}=require('../db/env');loadDbEnv();
const needed=['015_control_room.sql','016_template_action_links.sql','017_vendor_identity.sql','018_vendor_login_codes.sql','020_ops_logistics.sql','021_wos_unified_operations.sql','022_legal_signing.sql','023_control_room_unified_fields.sql','024_legal_mail_outbox.sql'];
const check=[];
function result(id,passed,detail){check.push({id,status:passed?'PASS':'BLOCKED',detail});}
const [major,minor,patch]=process.versions.node.split('.').map(Number);
result('node_24_patched',major===24&&(minor>22||(minor===22&&patch>=1)),'Node.js '+process.versions.node+'; expected >=24.22.1 <25');
const env=String(process.env.NODE_ENV||'');
result('runtime_environment',['staging','production'].includes(env),'NODE_ENV must be staging or production for acceptance');
result('postgres_mode',process.env.HUB_STORE_MODE==='postgres','HUB_STORE_MODE=postgres');
result('sso_enforced',process.env.SSO_ENFORCEMENT==='on','SSO_ENFORCEMENT=on');
result('database_url',!!process.env.DATABASE_URL,'DATABASE_URL must be provided through protected environment');
result('no_demo_flags',!['DEMO_BYPASS','STAGING_DEMO_DATA_ENABLED','STAGING_TEST_LOGIN_ENABLED','WOS_LOCAL_AUTH_TEST'].some(k=>['1','yes','true','on'].includes(String(process.env[k]||'').toLowerCase())),'No demo or bypass switches permitted');
result('legal_signing',String(process.env.WOS_LEGAL_SIGNING_ENABLED).toLowerCase()==='true','Native signing must be explicitly enabled');
result('encrypted_legal_outbox',/^[0-9a-f]{64}$/i.test(String(process.env.WOS_LEGAL_OUTBOX_KEY||'')),'Outbox AES-256-GCM encryption key set');
result('legal_otp_pepper',String(process.env.WOS_LEGAL_OTP_PEPPER||'').length>=32,'OTP pepper >=32 characters');
result('session_secret',String(process.env.SESSION_SECRET||'').length>=32,'Session secret >=32 characters');
result('legal_s3_config',!!(process.env.S3_BUCKET||process.env.AWS_S3_BUCKET||process.env.OBJECT_STORAGE_BUCKET),'Verify WOS private S3 storage adapter config in runtime');
async function live(){let pg;try{pg=require('pg');}catch{result('pg_dependency',false,'Run npm ci with approved Node version');return;}
 const {getPgClientConfig}=require('../db/env');const c=new pg.Client(getPgClientConfig(process.env.DATABASE_URL));
 try{await c.connect();await c.query('BEGIN READ ONLY');
   const mig=await c.query('SELECT id FROM schema_migrations');const applied=new Set(mig.rows.map(r=>r.id));
   for(const name of needed)result('migration_'+name,applied.has(name),applied.has(name)?'applied':'missing');
   const reg=await c.query("SELECT to_regclass('public.cr_stations') AS stations,to_regclass('public.cr_units') AS units,to_regclass('public.wos_legal_envelopes') AS signing,to_regclass('public.wos_legal_mail_outbox') AS outbox");
   result('core_tables',Object.values(reg.rows[0]).every(Boolean),'Control Room and legal tables exist');
   if(reg.rows[0].stations){const s=await c.query('SELECT count(*)::int AS n FROM cr_stations WHERE active=true');result('real_stations',s.rows[0].n>0,'active configured stations: '+s.rows[0].n);}
   if(reg.rows[0].units){const u=await c.query('SELECT count(*)::int AS n FROM cr_units WHERE active=true');result('real_units',u.rows[0].n>0,'active configured units: '+u.rows[0].n);}
   await c.query('ROLLBACK');
 }catch(e){await c.query('ROLLBACK').catch(()=>{});result('live_postgres',false,'Read-only DB check failed: '+String(e.code||e.message).slice(0,100));}
 finally{await c.end().catch(()=>{});}}
(async()=>{if(process.argv.includes('--live')&&process.env.DATABASE_URL)await live();
 const failed=check.filter(x=>x.status!=='PASS');console.log(JSON.stringify({preflight:'WOS unified platform',mode:process.argv.includes('--live')?'read_only_live':'environment_only',checked_at:new Date().toISOString(),checks:check,blocked:failed.length,approval:'Not a substitute for user-journey staging acceptance'},null,2));if(failed.length)process.exitCode=1;
})().catch(e=>{console.error('Preflight failed:',e.code||e.message);process.exitCode=1;});
