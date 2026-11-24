'use strict';
/** SSM/EC2 read-only readiness check; never creates stations, users, or production records. */
const {Client}=require('pg');
const {resolvePgSsl}=require('../../api/lib/hub/db/pg-ssl');
const REQUIRED=['cr_stations','cr_units','cr_shifts','cr_shift_logs','cr_board_items','cr_tasks','cr_handovers','cr_schedule_assignments','ops_log_imports','ops_log_site_readings','ops_log_plans','ops_log_assignments','ops_platform_events','cr_log_categories','cr_shift_swap_requests','cr_sop_documents','cr_handover_attachments','ops_platform_decisions'];
async function main(){
  if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL not configured');
  const c=new Client({connectionString:process.env.DATABASE_URL,ssl:resolvePgSsl(process.env.DATABASE_URL),application_name:'wos_ops_readonly_preflight'});
  await c.connect();
  try{
    await c.query('BEGIN READ ONLY');
    const schema={};for(const table of REQUIRED){const r=await c.query('SELECT to_regclass($1) IS NOT NULL AS present',[`public.${table}`]);schema[table]=!!r.rows[0].present;}
    let stationCount=null,unitCount=null,emptyTasks=null,grants=null;
    if(schema.cr_stations){const r=await c.query('SELECT count(*)::int AS c FROM cr_stations WHERE active');stationCount=r.rows[0].c;}
    if(schema.cr_units){const r=await c.query('SELECT count(*)::int AS c FROM cr_units WHERE active');unitCount=r.rows[0].c;}
    if(schema.cr_tasks){const r=await c.query('SELECT count(*)::int AS c FROM cr_tasks');emptyTasks=r.rows[0].c===0;}
    if(schema.cr_stations){
      const r=await c.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
      if(r.rows[0].present){const m=await c.query('SELECT id FROM schema_migrations WHERE id = ANY($1::text[]) ORDER BY id',[['015_control_room.sql','020_ops_logistics.sql','021_wos_unified_operations.sql']]);grants=m.rows.map(x=>x.id);}
    }
    await c.query('COMMIT');
    const errors=[];
    if(!schema.cr_stations)errors.push('Missing Control Room schema 015; do not create a parallel store');
    else if(!stationCount)errors.push('No active real stations; Controlled station bootstrap required');
    if(schema.cr_stations&&!unitCount)errors.push('No active units; verify whether units are expected for configured stations');
    if(!schema.ops_log_imports)errors.push('Migration 020 not applied for logistics');
    if(!schema.ops_platform_events)errors.push('Migration 021 not applied for unified operations');
    const out={status:errors.length?'NO_GO':'SCHEMA_READY_ONLY',checked_at:new Date().toISOString(),tables:schema,active_stations:stationCount,active_units:unitCount,control_room_tasks_table_empty:emptyTasks,applied_selected_migrations:grants,blockers:errors,notes:['Zero tasks may be a legitimate empty state; only a missing table is a schema bootstrap failure','Role grants, end-user session refresh, signature evidence, and real operator acceptance must be verified separately','This is read-only and does not confirm production readiness']};
    console.log(JSON.stringify(out,null,2));if(errors.length)process.exitCode=2;
  }catch(e){try{await c.query('ROLLBACK');}catch{}throw e;}finally{await c.end();}
}
if(require.main===module)main().catch(e=>{console.error('Readiness failed:',e.message);process.exitCode=1});
module.exports={REQUIRED};
