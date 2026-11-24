'use strict';
const { Pool } = require('pg');
const { resolvePgSsl } = require('../hub/db/pg-ssl');
const { sha, classifySite, assertPlan, validDay, mondayOf, importPreview, rosterConflicts } = require('./logic');
let pool;
function db() {
  if(!process.env.DATABASE_URL)throw Object.assign(new Error('DATABASE_URL required'),{status:503,code:'POSTGRES_REQUIRED'});
  if(!pool)pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:resolvePgSsl(process.env.DATABASE_URL)});
  return pool;
}
async function tx(fn){const c=await db().connect();try{await c.query('BEGIN');const v=await fn(c);await c.query('COMMIT');return v;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
function apiError(code,message,status=400){return Object.assign(new Error(message),{code,status});}
async function status(){
  const r=await db().query(`SELECT to_regclass('public.ops_log_imports') IS NOT NULL AS logistics,
    to_regclass('public.cr_stations') IS NOT NULL AS cr_stations,
    to_regclass('public.cr_tasks') IS NOT NULL AS cr_tasks,
    to_regclass('public.cr_schedule_assignments') IS NOT NULL AS cr_schedule`);
  const readiness=r.rows[0];
  return {logistics_ready:readiness.logistics,control_room:{stations_schema:readiness.cr_stations,tasks_schema:readiness.cr_tasks,schedule_schema:readiness.cr_schedule},needs_migration:readiness.logistics?null:'020_ops_logistics.sql',control_room_setup_required:!readiness.cr_stations};
}
function safeDay(d){if(!validDay(d))throw apiError('INVALID_DATE','Use YYYY-MM-DD date');return d;}
async function sites(){
  const rows=await db().query(`SELECT DISTINCT ON (r.site_key,r.chemical) r.*, i.source_name, i.imported_at
    FROM ops_log_site_readings r JOIN ops_log_imports i ON i.id=r.import_id
    ORDER BY r.site_key,r.chemical,i.imported_at DESC,r.id DESC LIMIT 2000`);
  return rows.rows.map(r=>classifySite(r));
}
async function ingestCsv(csv,name,actor){
  const preview=importPreview(csv);
  if(!preview.ok)throw apiError('INVALID_IMPORT','CSV validation failed: '+preview.errors.slice(0,15).join('; '),422);
  const digest=sha(csv);
  return tx(async c=>{
    const existing=await c.query('SELECT id,row_count,source_name FROM ops_log_imports WHERE sha256=$1',[digest]);
    if(existing.rowCount)return {duplicate:true,import:existing.rows[0],warnings:preview.warnings};
    const ins=await c.query(`INSERT INTO ops_log_imports(sha256,source_name,imported_by,row_count,warnings)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (sha256) DO NOTHING RETURNING *`,[digest,name,actor,preview.row_count,JSON.stringify(preview.warnings)]);
    if(!ins.rowCount){
      const previous=await c.query('SELECT id,row_count,source_name FROM ops_log_imports WHERE sha256=$1',[digest]);
      return {duplicate:true,import:previous.rows[0],warnings:preview.warnings};
    }
    const id=ins.rows[0].id;
    for(const r of preview.rows){
      await c.query(`INSERT INTO ops_log_site_readings(import_id,site_key,site,customer,state,chemical,capacity_gal,current_gal,avg_daily_gal,measured_at,latitude,longitude)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[id,r.site_key,r.site,r.customer,r.state,r.chemical,r.capacity_gal,r.current_gal,r.avg_daily_gal,r.measured_at,r.latitude,r.longitude]);
    }
    await c.query('INSERT INTO ops_log_audit(event_type,actor_email,details) VALUES($1,$2,$3)', ['import.created',actor,JSON.stringify({import_id:id,row_count:preview.row_count,sha256:digest})]);
    return {duplicate:false,import:ins.rows[0],warnings:preview.warnings};
  });
}
async function assignments(from,to,client=db()){
  // Read the established Control Room schedule where present, but do not create
  // fabricated shifts or write to CR scheduling without a station/time context.
  const a=await client.query(`SELECT service_date::text AS service_date,assignment_kind,user_email,display_name FROM ops_log_assignments WHERE service_date BETWEEN $1 AND $2 ORDER BY service_date,assignment_kind,user_email`,[safeDay(from),safeDay(to)]);
  const seen=new Set(a.rows.map(r=>r.service_date+'|'+r.assignment_kind+'|'+r.user_email));
  const out=a.rows.map(r=>({...r,source:'logistics-roster'}));
  const hasCr=await client.query("SELECT to_regclass('public.cr_schedule_assignments') IS NOT NULL AS available");
  if(hasCr.rows[0].available){
    const cr=await client.query(`SELECT work_date::text AS service_date,lower(role_context) AS assignment_kind,lower(operator_email) AS user_email,
      NULL::text AS display_name
      FROM cr_schedule_assignments WHERE work_date BETWEEN $1 AND $2 AND lower(role_context) IN ('driver','operator')
      ORDER BY work_date,role_context,operator_email`,[from,to]);
    for(const r of cr.rows){const k=r.service_date+'|'+r.assignment_kind+'|'+r.user_email;
      if(!seen.has(k)){out.push({...r,source:'control-room-schedule'});seen.add(k);}
    }
  }
  return out;
}
async function setAssignments(day,kind,people,actor){
  safeDay(day);
  if(!['driver','operator'].includes(kind))throw apiError('INVALID_KIND','Expected driver or operator');
  if(!Array.isArray(people)||people.length>60)throw apiError('INVALID_PEOPLE','People must be an array with at most 60 individuals');
  const cleaned=people.map(p=>({email:String(p.user_email||'').trim().toLowerCase(),name:String(p.display_name||'').trim().slice(0,120)}));
  if(cleaned.some(p=>!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) || new Set(cleaned.map(p=>p.email)).size!==cleaned.length)throw apiError('INVALID_PERSON','Each assigned employee must have a unique valid email');
  return tx(async c=>{
    // Advisory transaction lock avoids concurrent roster replacement on an initially empty day.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`ops-roster:${day}:${kind}`]);
    const published=await c.query(`SELECT 1 FROM ops_log_plans p JOIN ops_log_stops s ON p.week_start=s.week_start WHERE s.service_date=$1 AND p.status='published' LIMIT 1`,[day]);
    if(published.rowCount)throw apiError('PLAN_PUBLISHED','Published plan roster cannot be edited without a revision workflow',409);
    await c.query('DELETE FROM ops_log_assignments WHERE service_date=$1 AND assignment_kind=$2',[day,kind]);
    for(const p of cleaned)await c.query(`INSERT INTO ops_log_assignments(service_date,assignment_kind,user_email,display_name,assigned_by) VALUES($1,$2,$3,$4,$5)`,[day,kind,p.email,p.name,actor]);
    await c.query('INSERT INTO ops_log_audit(event_type,actor_email,details) VALUES($1,$2,$3)', ['roster.changed',actor,JSON.stringify({day,kind,emails:cleaned.map(p=>p.email)})]);
    return {service_date:day,assignment_kind:kind,people:cleaned};
  });
}
async function getPlan(week){
  if(!validDay(week)||mondayOf(week)!==week)throw apiError('INVALID_WEEK','Expected Monday week_start');
  const p=await db().query('SELECT week_start::text AS week_start,status,version,created_by,updated_by,updated_at,published_at,published_by,publication_manifest FROM ops_log_plans WHERE week_start=$1',[week]);
  const s=await db().query('SELECT service_date::text AS service_date,site_key,site,customer,chemical,quantity,uom,note FROM ops_log_stops WHERE week_start=$1 ORDER BY service_date,site,chemical',[week]);
  const end=new Date(week+'T12:00:00Z');end.setUTCDate(end.getUTCDate()+6);
  const a=await assignments(week,end.toISOString().slice(0,10));
  const plan=p.rows[0]||{week_start:week,status:'draft',version:0};
  const frozen=plan.status==='published' ? plan.publication_manifest : null;
  delete plan.publication_manifest;
  return {plan,stops:frozen?.stops||s.rows,assignments:frozen?.assignments||a};
}
async function savePlan(week,rawStops,expectedVersion,actor){
  const stops=assertPlan(rawStops,week);
  if(!Number.isInteger(expectedVersion)||expectedVersion<0)throw apiError('INVALID_VERSION','expected_version must be a nonnegative integer');
  return tx(async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`ops-plan:${week}`]);
    const r=await c.query('SELECT status,version FROM ops_log_plans WHERE week_start=$1 FOR UPDATE',[week]);
    const current=r.rows[0],actual=current?current.version:0;
    if(current?.status==='published')throw apiError('PLAN_PUBLISHED','Published plan is immutable; use controlled revision process',409);
    if(actual!==expectedVersion)throw apiError('REVISION_CONFLICT',`Plan changed (expected v${expectedVersion}, current v${actual}); reload`,409);
    if(!current)await c.query(`INSERT INTO ops_log_plans(week_start,created_by,updated_by,version) VALUES($1,$2,$2,1)`,[week,actor]);
    else await c.query('UPDATE ops_log_plans SET version=version+1,updated_by=$2,updated_at=now() WHERE week_start=$1',[week,actor]);
    await c.query('DELETE FROM ops_log_stops WHERE week_start=$1',[week]);
    for(const s of stops)await c.query(`INSERT INTO ops_log_stops(week_start,service_date,site_key,site,customer,chemical,quantity,uom,note) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[week,s.service_date,s.site_key,s.site,s.customer,s.chemical,s.quantity,s.uom,s.note]);
    await c.query('INSERT INTO ops_log_audit(event_type,actor_email,week_start,details) VALUES($1,$2,$3,$4)',['plan.saved',actor,week,JSON.stringify({stop_count:stops.length,version:actual+1})]);
    return {week_start:week,version:actual+1,stop_count:stops.length};
  });
}
async function publish(week,expectedVersion,actor){
  if(!validDay(week)||mondayOf(week)!==week)throw apiError('INVALID_WEEK','Expected Monday week_start');
  if(!Number.isInteger(expectedVersion)||expectedVersion<1)throw apiError('INVALID_VERSION','expected_version required');
  return tx(async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`ops-plan:${week}`]);
    const r=await c.query('SELECT status,version FROM ops_log_plans WHERE week_start=$1 FOR UPDATE',[week]);
    if(!r.rowCount)throw apiError('NO_PLAN','No plan for week',404);
    const p=r.rows[0];if(p.status==='published')return {already_published:true,week_start:week};
    if(p.version!==expectedVersion)throw apiError('REVISION_CONFLICT','Plan changed; reload before publishing',409);
    const s=await c.query('SELECT DISTINCT service_date::text AS day FROM ops_log_stops WHERE week_start=$1 ORDER BY day',[week]);
    if(!s.rowCount)throw apiError('EMPTY_PLAN','Cannot publish an empty plan',422);
    // Lock the per-day roster while freezing the publication evidence.
    for(const {day} of s.rows){
      for(const kind of ['driver','operator'])await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`ops-roster:${day}:${kind}`]);
    }
    const last=new Date(week+'T12:00:00Z');last.setUTCDate(last.getUTCDate()+6);
    const frozenAssignments=await assignments(week,last.toISOString().slice(0,10),c);
    const conflicts=rosterConflicts(frozenAssignments);
    if(conflicts.length)throw apiError('DRIVER_ROSTER_CONFLICT','Control Room driver schedule differs from the manual logistics roster on '+conflicts.map(x=>x.service_date).join(', ')+'. Reconcile before publishing.',409);

    for(const {day} of s.rows){if(!frozenAssignments.some(a=>a.service_date===day&&a.assignment_kind==='driver'))throw apiError('DRIVER_UNASSIGNED',`Assign a real driver for ${day} before publishing`,422);}
    const stops=await c.query('SELECT service_date::text AS service_date,site_key,site,customer,chemical,quantity,uom,note FROM ops_log_stops WHERE week_start=$1 ORDER BY service_date,site,chemical',[week]);
    const frozen={stops:stops.rows,assignments:frozenAssignments,version:p.version+1,frozen_at:new Date().toISOString()};
    await c.query(`UPDATE ops_log_plans SET status='published',version=version+1,published_at=now(),published_by=$2,updated_by=$2,updated_at=now(),publication_manifest=$3 WHERE week_start=$1`,[week,actor,JSON.stringify(frozen)]);
    await c.query('INSERT INTO ops_log_audit(event_type,actor_email,week_start,details) VALUES($1,$2,$3,$4)',['plan.published',actor,week,JSON.stringify({day_count:s.rowCount,revision:p.version+1})]);
    return {published:true,week_start:week,version:p.version+1};
  });
}
module.exports={db,status,sites,ingestCsv,assignments,setAssignments,getPlan,savePlan,publish,apiError};
