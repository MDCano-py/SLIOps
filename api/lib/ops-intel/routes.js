'use strict';
const store=require('./store');
const logic=require('./logic');
const {workbook}=require('./xlsx');
const {recordSecurityAudit}=require('../security-audit');
const PREFIX='/hub/ops-intel';
function role(ctx,perm){return Array.isArray(ctx.permissions)&& (ctx.permissions.includes(perm)||ctx.permissions.includes('admin')||ctx.permissions.includes('hub_admin'));}
function authz(ctx,kind){
  if(!ctx.actorEmail)return {status:401,error:'Authentication required'};
  if(kind==='read'){if(role(ctx,'ops_logistics.view')||role(ctx,'ops_logistics.manage'))return null;}
  else if(role(ctx,'ops_logistics.manage'))return null;
  return {status:403,error:'Explicit logistics permission required',code:'LOGISTICS_FORBIDDEN'};
}
function body(req){if(typeof req.body==='string'){try{return JSON.parse(req.body);}catch{throw store.apiError('INVALID_JSON','Invalid JSON');}}return req.body||{};}
function json(res,status,data){return res.status(status).json(data);}
async function handleOpsIntelRoutes(path,req,res,ctx){
  if(!path.startsWith(PREFIX))return false;
  const rest=path.slice(PREFIX.length).split('?')[0],method=req.method;
  const canRead=authz(ctx,'read');if(canRead){json(res,canRead.status,canRead);return true;}
  const isWrite=method!=='GET'&&(rest!=='/import/preview');
  const denied=isWrite?authz(ctx,'write'):null;if(denied){json(res,denied.status,denied);return true;}
  try{
    let result=null;
    if(rest==='/status'&&method==='GET')result=await store.status();
    else if(rest==='/sites'&&method==='GET')result={sites:await store.sites()};
    else if(rest==='/import/preview'&&method==='POST'){
      const b=body(req);result=logic.importPreview(b.csv);result={...result,rows:result.rows.slice(0,15),preview_only:true};
    }
    else if(rest==='/imports'&&method==='POST'){
      const b=body(req);if(!role(ctx,'ops_logistics.import')&&!role(ctx,'hub_admin')&&!role(ctx,'admin'))throw store.apiError('IMPORT_FORBIDDEN','Additional import permission required',403);
      const name=String(b.file_name||'').trim().slice(0,150);
      if(!/\.csv$/i.test(name))throw store.apiError('FILE_TYPE','Only validated CSV snapshots accepted');
      result=await store.ingestCsv(String(b.csv||''),name,ctx.actorEmail);
      recordSecurityAudit('ops_logistics.import',{actor:ctx.actorEmail,row_count:result.import.row_count});
    }
    else if(rest==='/plan'&&method==='GET')result=await store.getPlan(String(req.query?.week||''));
    else if(rest==='/plan'&&method==='PUT'){
      const b=body(req);result=await store.savePlan(String(b.week_start||''),b.stops,b.expected_version,ctx.actorEmail);
      recordSecurityAudit('ops_logistics.plan_changed',{actor:ctx.actorEmail,week:result.week_start});
    }
    else if(rest==='/assignments'&&method==='PUT'){
      const b=body(req);
      if(!Array.isArray(b.people))throw store.apiError('INVALID_PEOPLE','Supply an array of assigned users');
      if(!ctx.lookupUserPermissions)throw store.apiError('DIRECTORY_UNAVAILABLE','User directory lookup is not configured',503);
      // A syntactically valid email is not evidence of an authorized employee.
      // Resolve each requested assignee against the existing WOS user directory.
      const verified=[];
      for(const person of b.people){
        const email=String(person?.user_email||'').trim().toLowerCase();
        if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw store.apiError('INVALID_PERSON','Valid employee email required',422);
        const directory=await ctx.lookupUserPermissions(email);
        if(!directory||String(directory.email||'').toLowerCase()!==email)throw store.apiError('UNKNOWN_ASSIGNEE',`User ${email} is not provisioned in WOS; onboard before scheduling`,422);
        const directoryName=String(directory.displayName||[directory.firstName,directory.lastName].filter(Boolean).join(' ')||'').trim();
        verified.push({user_email:email,display_name:directoryName||String(person.display_name||'').trim()});
      }
      result=await store.setAssignments(String(b.service_date||''),String(b.assignment_kind||''),verified,ctx.actorEmail);
      recordSecurityAudit('ops_logistics.roster_changed',{actor:ctx.actorEmail,date:result.service_date,kind:result.assignment_kind});
    }
    else if(rest==='/publish'&&method==='POST'){
      const b=body(req);result=await store.publish(String(b.week_start||''),b.expected_version,ctx.actorEmail);
      recordSecurityAudit('ops_logistics.published',{actor:ctx.actorEmail,week:result.week_start});
    }
    else if((rest==='/export/email'||rest==='/export/xlsx')&&method==='GET'){
      const week=String(req.query?.week||'');const plan=await store.getPlan(week);
      if(plan.plan.status!=='published')throw store.apiError('UNPUBLISHED','Publish and review plan before exporting',409);
      if(rest==='/export/email')result={week_start:week,subject:`Operations loadout · ${week}`,body:logic.emailForWeek(week,plan.stops,plan.assignments)};
      else{const data=await workbook(week,plan.stops,plan.assignments);result={filename:`operations-loadout-${week}.xlsx`,media_type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',data_base64:data.toString('base64')};}
    }
    else return json(res,405,{error:'Unknown logistics route or method'}),true;
    json(res,200,result);return true;
  }catch(e){
    const isMissingTable=e.code==='42P01';
    const status=isMissingTable?503:e.status||500;
    if(status>=500)console.error('[ops-intel]',e);
    json(res,status,{error:isMissingTable?'Logistics schema has not been initialized':status>=500?'Logistics operation failed':e.message,code:isMissingTable?'NOT_BOOTSTRAPPED':e.code||'ERROR'});
    return true;
  }
}
module.exports={handleOpsIntelRoutes,authz};
