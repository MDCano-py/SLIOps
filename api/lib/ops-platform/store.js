'use strict';
const {randomUUID}=require('node:crypto');
const { resolvePgSsl }=require('../hub/db/pg-ssl');
const {err,email,slug,requiredText,parseDateRange,assertNewSwap,digest}=require('./domain');
let p;
function db(){if(!process.env.DATABASE_URL)throw err('POSTGRES_REQUIRED','PostgreSQL is required',503);
 if(!p){const {Pool}=require('pg');p=new Pool({connectionString:process.env.DATABASE_URL,ssl:resolvePgSsl(process.env.DATABASE_URL)});}return p;}
async function tx(fn){const c=await db().connect();try{await c.query('BEGIN');const v=await fn(c);await c.query('COMMIT');return v;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
async function event(c,type,resource,id,actor,payload){const eventKey=randomUUID(); // distinct state transitions must not collapse into one audit event
 await c.query(`INSERT INTO ops_platform_events(event_key,event_type,resource_type,resource_id,actor_email,payload)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(event_key) DO NOTHING`,[eventKey,type,resource,String(id),email(actor),JSON.stringify(payload)]);}
async function readiness(){const q=await db().query(`SELECT to_regclass('public.cr_stations') IS NOT NULL AS stations_schema,
 to_regclass('public.cr_units') IS NOT NULL AS units_schema,
 to_regclass('public.cr_tasks') IS NOT NULL AS tasks_schema,
 to_regclass('public.cr_schedule_assignments') IS NOT NULL AS schedule_schema,
 to_regclass('public.cr_log_categories') IS NOT NULL AS categories_schema,
 to_regclass('public.ops_log_plans') IS NOT NULL AS logistics_schema,
 to_regclass('public.ops_platform_events') IS NOT NULL AS platform_schema,
 to_regclass('public.wos_legal_envelopes') IS NOT NULL AS legal_schema,
 to_regclass('public.wos_legal_mail_outbox') IS NOT NULL AS legal_outbox_schema`);
 const m=q.rows[0], out={schemas:m,configuration:{station_count:null,unit_count:null},ready:false};
 if(!m.stations_schema||!m.units_schema){out.blockers=['Control Room migration 015 not applied'];return out;}
 const x=await db().query(`SELECT (SELECT count(*)::int FROM cr_stations WHERE active) AS stations,
 (SELECT count(*)::int FROM cr_units u JOIN cr_stations s ON s.id=u.station_id WHERE u.active AND s.active) AS units`);
 out.configuration={station_count:x.rows[0].stations,unit_count:x.rows[0].units};out.blockers=[];
 if(!x.rows[0].stations)out.blockers.push('No active real production stations configured');
 if(!x.rows[0].units)out.blockers.push('No active units assigned to production stations');
 if(!m.tasks_schema||!m.schedule_schema)out.blockers.push('Control Room task or schedule tables missing');
 if(!m.platform_schema||!m.categories_schema)out.blockers.push('Unified Operations migration 021 not applied');
 if(!m.logistics_schema)out.blockers.push('Logistics migration 020 not applied');
 if(!m.legal_schema||!m.legal_outbox_schema)out.blockers.push('Native NDA/MSA signing schema and mail outbox migrations 022/024 not applied');
 if(String(process.env.WOS_LEGAL_SIGNING_ENABLED||'').toLowerCase()!=='true')out.blockers.push('Native NDA/MSA legal signing is disabled');
 if(!/^[0-9a-f]{64}$/i.test(String(process.env.WOS_LEGAL_OUTBOX_KEY||'')))out.blockers.push('Encrypted legal invitation outbox key is not configured');
 out.ready=out.blockers.length===0;return out;}
async function listStations(){const r=await db().query(`SELECT s.id,s.key,s.name,s.active,count(u.id)::int AS active_units
 FROM cr_stations s LEFT JOIN cr_units u ON u.station_id=s.id AND u.active
 GROUP BY s.id ORDER BY s.name LIMIT 500`);return r.rows;}
async function putStation(data,actor){const key=slug(data.key),name=requiredText(data.name,'Station name',160);
 return tx(async c=>{const r=await c.query(`INSERT INTO cr_stations(key,name,active) VALUES($1,$2,true)
 ON CONFLICT(key) DO UPDATE SET name=EXCLUDED.name,active=true,updated_at=now()
 RETURNING *`,[key,name]);await event(c,'station.upsert','station',r.rows[0].id,actor,{key,name});return r.rows[0];});}
async function putUnit(data,actor){const stationId=requiredText(data.station_id,'station_id',80),key=slug(data.key),name=requiredText(data.name,'Unit name',160);
 return tx(async c=>{const parent=await c.query('SELECT id FROM cr_stations WHERE id=$1 AND active=true FOR UPDATE',[stationId]);if(!parent.rowCount)throw err('NO_STATION','Active station not found',404);
 const r=await c.query(`INSERT INTO cr_units(station_id,key,name,active) VALUES($1,$2,$3,true)
 ON CONFLICT(station_id,key) DO UPDATE SET name=EXCLUDED.name,active=true,updated_at=now() RETURNING *`,[stationId,key,name]);
 await event(c,'unit.upsert','unit',r.rows[0].id,actor,{station_id:stationId,key,name});return r.rows[0];});}
async function categories(){return (await db().query('SELECT key,label,active FROM cr_log_categories ORDER BY label')).rows;}
async function setCategory(data,actor){const key=slug(data.key),label=requiredText(data.label,'Category label',90);
 // The 023 FK uses the catalog as the single source of allowed operator categories.
 // Never rename an existing label: historic logs keep their original category.
 return tx(async c=>{const existing=(await c.query('SELECT label FROM cr_log_categories WHERE key=$1 FOR UPDATE',[key])).rows[0];
 if(existing&&existing.label!==label)throw err('CATEGORY_RENAME_FORBIDDEN','Create a new category instead of renaming logged history',409);
 const r=await c.query(`INSERT INTO cr_log_categories(key,label,active,created_by) VALUES($1,$2,$3,$4)
 ON CONFLICT(key) DO UPDATE SET active=EXCLUDED.active RETURNING *`,[key,label,data.active!==false,email(actor)]);
 await event(c,'category.upsert','category',key,actor,{label,active:r.rows[0].active});return r.rows[0];});}

async function calendar(from,to,actor,canSupervise){parseDateRange(from,to);
 const canAll=!!canSupervise;
 const shifts=await db().query(`SELECT id::text,station_id::text,operator_email,work_date::text AS service_date,starts_at,ends_at,role_context
 FROM cr_schedule_assignments WHERE work_date BETWEEN $1 AND $2 AND ($3::boolean OR lower(operator_email)=lower($4)) ORDER BY work_date,starts_at LIMIT 2000`,[from,to,canAll,email(actor)]);
 const entries=shifts.rows.map(s=>({...s,source:'control-room',kind:'shift'}));
 const logistics=await db().query(`SELECT service_date::text,assignment_kind,lower(user_email) AS operator_email,display_name
 FROM ops_log_assignments WHERE service_date BETWEEN $1 AND $2 AND ($3::boolean OR lower(user_email)=lower($4)) ORDER BY service_date LIMIT 2000`,[from,to,canAll,email(actor)]);
 return {from,to,entries:[...entries,...logistics.rows.map(a=>({...a,source:'logistics',kind:a.assignment_kind}))],meta:{canonical_shift_source:'cr_schedule_assignments',logistics_daily_roster:'ops_log_assignments',data_provenance_included:true}};}
async function tasks(actor,canSupervise){const user=email(actor);
 const cr=(await db().query(`SELECT id::text,station_id::text,title,status,priority,due_at,assignee_email
 FROM cr_tasks WHERE ($1::boolean OR lower(assignee_email)=lower($2)) ORDER BY due_at NULLS LAST LIMIT 500`,[!!canSupervise,user])).rows.map(x=>({...x,source:'control-room',resource_type:'cr_task'}));
 const cfg=(await db().query(`SELECT id::text,task_type AS title,status,due_at,assigned_user_email AS assignee_email
 FROM cfg_workflow_tasks WHERE lower(assigned_user_email)=lower($1) AND status='open' ORDER BY due_at NULLS LAST LIMIT 500`,[user])).rows.map(x=>({...x,source:'workflow',resource_type:'cfg_task'}));
 return {tasks:[...cr,...cfg],count:cr.length+cfg.length,note:'Original task records retained in their authoritative tables; unified feed contains references only'};}
async function requestSwap(data,actor){const assignmentId=requiredText(data.assignment_id,'assignment_id',80),reason=requiredText(data.reason,'Reason',1000),proposed=email(data.proposed_operator_email);
 return tx(async c=>{const r=await c.query(`SELECT * FROM cr_schedule_assignments WHERE id=$1 FOR UPDATE`,[assignmentId]);if(!r.rowCount)throw err('NO_ASSIGNMENT','Assignment not found',404);
 const a=r.rows[0];assertNewSwap({actor,assignee:a.operator_email,proposed});const ins=await c.query(`INSERT INTO cr_shift_swap_requests(assignment_id,requested_by,proposed_operator_email,reason)
 VALUES($1,$2,$3,$4) RETURNING *`,[a.id,email(actor),proposed,reason]);await event(c,'shift_swap.request','shift_swap',ins.rows[0].id,actor,{assignment_id:assignmentId,proposed});return ins.rows[0];});}
async function swapAction(id,action,actor,expectedVersion,note){if(!Number.isInteger(expectedVersion)||expectedVersion<0)throw err('INVALID_VERSION','Expected version must be a nonnegative integer');
 if(!['accept','decline','approve','reject','cancel'].includes(action))throw err('INVALID_ACTION','Unknown shift swap action');
 return tx(async c=>{const {rows}=await c.query(`SELECT r.*,a.operator_email AS current_operator,a.work_date,a.starts_at,a.ends_at,a.station_id
 FROM cr_shift_swap_requests r JOIN cr_schedule_assignments a ON a.id=r.assignment_id WHERE r.id=$1 FOR UPDATE OF r,a`,[id]);
 if(!rows.length)throw err('NOT_FOUND','Swap request not found',404);const r=rows[0];
 if(r.version!==expectedVersion)throw err('VERSION_CONFLICT','Swap was updated by another person; reload',409);
 const who=email(actor);let newState;
 if(action==='cancel'){if(who!==r.requested_by&&who!==r.proposed_operator_email)throw err('FORBIDDEN','Only participants can cancel a pending swap',403);if(!['requested','accepted'].includes(r.state))throw err('STATE_CONFLICT','Swap no longer pending',409);newState='cancelled';}
 if(action==='accept'||action==='decline'){if(who!==r.proposed_operator_email)throw err('FORBIDDEN','Only proposed recipient can accept or decline',403);if(r.state!=='requested')throw err('STATE_CONFLICT','Swap is not awaiting acceptance',409);newState=action==='accept'?'accepted':'declined';}
 if(action==='approve'||action==='reject'){if(r.state!=='accepted')throw err('STATE_CONFLICT','Swap needs recipient acceptance before supervisor review',409);newState=action==='approve'?'approved':'rejected';}
 if(action==='approve'){
   if(email(r.current_operator)!==r.requested_by)throw err('ASSIGNMENT_CHANGED','Original operator is no longer scheduled',409);
   await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`cr-swap:${r.proposed_operator_email}`]);
   const conflict=await c.query(`SELECT id FROM cr_schedule_assignments WHERE lower(operator_email)=lower($1) AND id<>$2
    AND starts_at<$4 AND ends_at>$3 LIMIT 1`,[r.proposed_operator_email,r.assignment_id,r.starts_at,r.ends_at]);
   if(conflict.rowCount)throw err('SCHEDULE_OVERLAP','Recipient has an overlapping shift; cannot approve',409);
   await c.query('UPDATE cr_schedule_assignments SET operator_email=$2,updated_by=$3,updated_at=now() WHERE id=$1',[r.assignment_id,r.proposed_operator_email,who]);
 }
 const reviewAction=['approve','reject'].includes(action);
 const result=await c.query(`UPDATE cr_shift_swap_requests SET state=$2,version=version+1,updated_at=now(),
 accepted_by=CASE WHEN $2='accepted' THEN $3 ELSE accepted_by END,
 accepted_at=CASE WHEN $2='accepted' THEN now() ELSE accepted_at END,
 reviewed_by=CASE WHEN $4::boolean THEN $3 ELSE reviewed_by END,
 reviewed_at=CASE WHEN $4::boolean THEN now() ELSE reviewed_at END,
 review_note=CASE WHEN $4::boolean THEN $5 ELSE review_note END WHERE id=$1 RETURNING *`,[id,newState,who,reviewAction,String(note||'').slice(0,1000)]);
 await event(c,`shift_swap.${action}`,'shift_swap',id,who,{old:r.state,new:newState,version:result.rows[0].version});return result.rows[0];});}
async function swaps(actor,canSupervise){const r=await db().query(`SELECT s.*,a.station_id,a.work_date,a.starts_at,a.ends_at,a.operator_email AS scheduled_operator
 FROM cr_shift_swap_requests s JOIN cr_schedule_assignments a ON a.id=s.assignment_id
 WHERE ($1::boolean OR lower(s.requested_by)=lower($2) OR lower(s.proposed_operator_email)=lower($2)) ORDER BY s.created_at DESC LIMIT 300`,[!!canSupervise,email(actor)]);return r.rows;}
async function listSops(actor,canSupervise){const r=await db().query(`SELECT d.id,d.station_id,d.title,d.category,d.status,d.current_version,v.body_text,v.published_at,
 EXISTS(SELECT 1 FROM cr_sop_acknowledgements a WHERE a.sop_id=d.id AND a.version=d.current_version AND lower(a.user_email)=lower($1)) AS acknowledged
 FROM cr_sop_documents d LEFT JOIN cr_sop_versions v ON v.sop_id=d.id AND v.version=d.current_version
 WHERE ($2::boolean OR d.status='published') ORDER BY d.title LIMIT 400`,[email(actor),!!canSupervise]);return r.rows;}
async function createSop(data,actor){const title=requiredText(data.title,'SOP title',200),body=requiredText(data.body_text,'SOP content',75000),station=data.station_id||null;
 return tx(async c=>{if(station){const check=await c.query('SELECT 1 FROM cr_stations WHERE id=$1 AND active',[station]);if(!check.rowCount)throw err('NO_STATION','Station not found',404);}
 const r=await c.query(`INSERT INTO cr_sop_documents(station_id,title,category,current_version,created_by)
 VALUES($1,$2,'Operations',1,$3) RETURNING *`,[station,title,email(actor)]);
 await c.query(`INSERT INTO cr_sop_versions(sop_id,version,body_text,checksum_sha256) VALUES($1,1,$2,$3)`,[r.rows[0].id,body,digest(body)]);
 await event(c,'sop.created','sop',r.rows[0].id,actor,{station,title,version:1});return r.rows[0];});}
async function publishSop(id,actor){return tx(async c=>{const q=await c.query(`SELECT * FROM cr_sop_documents WHERE id=$1 FOR UPDATE`,[id]);if(!q.rowCount)throw err('NOT_FOUND','SOP not found',404);if(q.rows[0].status==='published')return q.rows[0];
 if(q.rows[0].status==='retired')throw err('SOP_RETIRED','Retired SOP cannot be published without a new revision',409);
 await c.query('UPDATE cr_sop_versions SET published_at=now(),published_by=$2 WHERE sop_id=$1 AND version=$3',[id,email(actor),q.rows[0].current_version]);
 const r=await c.query("UPDATE cr_sop_documents SET status='published' WHERE id=$1 RETURNING *",[id]);await event(c,'sop.published','sop',id,actor,{version:r.rows[0].current_version});return r.rows[0];});}
async function ackSop(id,actor){return tx(async c=>{const r=await c.query(`SELECT id,current_version FROM cr_sop_documents WHERE id=$1 AND status='published'`,[id]);if(!r.rowCount)throw err('SOP_NOT_PUBLISHED','SOP unavailable for acknowledgement',409);
 await c.query(`INSERT INTO cr_sop_acknowledgements(sop_id,version,user_email) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[id,r.rows[0].current_version,email(actor)]);
 await event(c,'sop.ack','sop',id,actor,{version:r.rows[0].current_version});return {sop_id:id,version:r.rows[0].current_version,acknowledged:true};});}
async function recordDecision(record,actor){const r=await db().query(`INSERT INTO ops_platform_decisions(case_type,source_type,source_id,engine,ruleset_version,inputs_hash,conclusion,evidence,evaluated_by)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,created_at`,[record.case_type,record.source_type,record.source_id||null,record.engine,record.ruleset_version,record.inputs_hash,JSON.stringify(record.conclusion),JSON.stringify(record.evidence||{}),email(actor)]);return r.rows[0];}
async function historicalLogs(stationId,excludeId){return (await db().query(`SELECT id::text,station_id::text,unit_id::text,maintainx_asset_id,summary,details,event_at
 FROM cr_shift_logs WHERE station_id=$1 AND id<>$2 AND event_at>=now()-interval '120 days' ORDER BY event_at DESC LIMIT 300`,[stationId,excludeId])).rows;}
module.exports={db,tx,event,readiness,listStations,putStation,putUnit,categories,setCategory,calendar,tasks,requestSwap,swapAction,swaps,listSops,createSop,publishSop,ackSop,recordDecision,historicalLogs};
