'use strict';
/** The WOS hub mounts these routes after server-side session resolution. */
const crypto=require('crypto');
const store=require('./store');
const decision=require('./decisions');
const d=require('./domain');
const {recordSecurityAudit}=require('../security-audit');
const PREFIX='/hub/ops-platform';
function respond(res,status,obj){res.status(status).json(obj);return true;}
function parseBody(req){if(req.body==null)return {};if(typeof req.body==='object')return req.body;
 try{const obj=JSON.parse(req.body);return obj&&typeof obj==='object'?obj:{};}catch{throw d.err('INVALID_JSON','JSON body invalid',400);}}
function check(ctx,kind){if(!ctx.actorEmail)throw d.err('AUTH_REQUIRED','Login required',401);
 const granted=kind==='read'?d.mayRead(ctx):kind==='admin'?d.mayAdmin(ctx):kind==='schedule'?d.maySchedule(ctx):kind==='log'?
 d.has(ctx.permissions,'control_room_log'):kind==='sop'?(d.has(ctx.permissions,'control_room_supervisor')||d.mayAdmin(ctx)):
 kind==='handover'?d.has(ctx.permissions,'control_room_handover'):false;
 if(!granted)throw d.err('PERMISSION_DENIED',`Access to ${kind} operation denied`,403);}
function p(r){return String(r||'').trim();}
async function verifyEmployee(ctx,raw){const target=d.email(raw);
 if(typeof ctx.lookupUserPermissions!=='function')throw d.err('DIRECTORY_UNAVAILABLE','WOS directory lookup unavailable',503);
 const user=await ctx.lookupUserPermissions(target);
 if(!user||d.email(user.email||'missing@example.invalid')!==target)throw d.err('ASSIGNEE_NOT_PROVISIONED','Recipient must be an existing provisioned WOS user',422);
 return target;}
function hasStationScope(ctx,station){if(String(process.env.CONTROL_ROOM_STATION_SCOPE||'').toLowerCase()!=='on')return true;
 return Array.isArray(ctx.allowedStationIds)&&ctx.allowedStationIds.includes(String(station));}
async function uploadHandover(handoverId,req,ctx){const storage=require('../storage');const input=parseBody(req);
 const name=storage.sanitizeFilename(d.requiredText(input.filename,'Filename',110));
 const allowed={'application/pdf':{ext:'.pdf',check:b=>b.subarray(0,5).toString('latin1')==='%PDF-'},
   'image/jpeg':{ext:'.jpg',check:b=>b[0]===0xff&&b[1]===0xd8&&b[2]===0xff},
   'image/png':{ext:'.png',check:b=>b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))}};
 const kind=String(input.media_type||'').toLowerCase();if(!allowed[kind])throw d.err('INVALID_FILE','Only PDF, JPEG or PNG handover files are allowed');
 if(!String(name).toLowerCase().endsWith(allowed[kind].ext)&&!(kind==='image/jpeg'&&name.toLowerCase().endsWith('.jpeg')))throw d.err('INVALID_EXTENSION','Filename extension does not match supplied media type');
 if(typeof input.data_base64!=='string'||input.data_base64.length>7_000_000||!/^[a-zA-Z0-9+/]+={0,2}$/.test(input.data_base64))throw d.err('INVALID_FILE','Invalid or oversized file');
 const buf=Buffer.from(input.data_base64,'base64');if(!buf.length||buf.length>5*1024*1024||!allowed[kind].check(buf))throw d.err('INVALID_FILE','File size, signature or media type does not match');
 const q=await store.db().query(`SELECT h.id,h.station_id FROM cr_handovers h WHERE h.id=$1`,[handoverId]);
 if(!q.rowCount)throw d.err('NOT_FOUND','Handover not found',404);
 const sid=q.rows[0].station_id;if(!hasStationScope(ctx,sid))throw d.err('STATION_FORBIDDEN','Station not authorized',403);
 const checksum=crypto.createHash('sha256').update(buf).digest('hex'); const key=`archive/handovers/${sid}/${handoverId}/${crypto.randomUUID()}${allowed[kind].ext}`;
 storage.assertAllowedObjectKey(key);
 await storage.putObject({key,body:buf,contentType:kind,metadata:{sha256:checksum,station_id:String(sid)}});
 try{const inserted=await store.tx(async c=>{const r=await c.query(`INSERT INTO cr_handover_attachments(handover_id,station_id,object_key,filename,media_type,size_bytes,sha256,uploaded_by)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,filename,size_bytes,sha256,scan_status,uploaded_at`,[handoverId,sid,key,name,kind,buf.length,checksum,d.email(ctx.actorEmail)]);
 await store.event(c,'handover.attachment_uploaded','handover',handoverId,ctx.actorEmail,{attachment_id:r.rows[0].id,checksum});return r.rows[0];});return inserted;}
 catch(e){try{await storage.deleteObject({key});}catch{}throw e;}}
async function handlePlatformRoutes(path,req,res,ctx){if(!path.startsWith(PREFIX))return false;
 const rest=path.slice(PREFIX.length).split('?')[0],method=String(req.method||'GET').toUpperCase();
 try{
 if(rest==='/readiness'&&method==='GET'){check(ctx,'read');return respond(res,200,await store.readiness());}
 if(rest==='/stations'&&method==='GET'){check(ctx,'read');return respond(res,200,{stations:await store.listStations()});}
 if(rest==='/stations'&&method==='POST'){check(ctx,'admin');const r=await store.putStation(parseBody(req),ctx.actorEmail);recordSecurityAudit('ops_platform.station_configured',{actor:ctx.actorEmail,station_id:r.id});return respond(res,201,{station:r});}
 if(rest==='/units'&&method==='POST'){check(ctx,'admin');const r=await store.putUnit(parseBody(req),ctx.actorEmail);recordSecurityAudit('ops_platform.unit_configured',{actor:ctx.actorEmail,unit_id:r.id});return respond(res,201,{unit:r});}
 if(rest==='/categories'&&method==='GET'){check(ctx,'read');return respond(res,200,{categories:await store.categories()});}
 if(rest==='/categories'&&method==='PUT'){check(ctx,'sop');const r=await store.setCategory(parseBody(req),ctx.actorEmail);recordSecurityAudit('ops_platform.category_updated',{actor:ctx.actorEmail,key:r.key});return respond(res,200,{category:r});}
 if(rest==='/calendar'&&method==='GET'){check(ctx,'read');return respond(res,200,await store.calendar(p(req.query?.from),p(req.query?.to),ctx.actorEmail,d.maySchedule(ctx)));}
 if(rest==='/tasks'&&method==='GET'){check(ctx,'read');return respond(res,200,await store.tasks(ctx.actorEmail,d.has(ctx.permissions,'control_room_supervisor')));}
 if(rest==='/swap-requests'&&method==='GET'){check(ctx,'read');return respond(res,200,{swaps:await store.swaps(ctx.actorEmail,d.maySchedule(ctx))});}
 if(rest==='/swap-requests'&&method==='POST'){check(ctx,'read');const b=parseBody(req);await verifyEmployee(ctx,b.proposed_operator_email);
 const r=await store.requestSwap(b,ctx.actorEmail);recordSecurityAudit('ops_platform.swap_requested',{actor:ctx.actorEmail,id:r.id});return respond(res,201,{swap:r});}
 const swap=rest.match(/^\/swap-requests\/([0-9a-f-]{36})\/(accept|decline|approve|reject|cancel)$/i);
 if(swap&&method==='POST'){
   check(ctx,swap[2]==='approve'||swap[2]==='reject'?'schedule':'read');const b=parseBody(req);
   const r=await store.swapAction(swap[1],swap[2],ctx.actorEmail,b.expected_version,String(b.note||''));
   recordSecurityAudit('ops_platform.swap_action',{actor:ctx.actorEmail,id:swap[1],action:swap[2]});return respond(res,200,{swap:r});}
 if(rest==='/sops'&&method==='GET'){check(ctx,'read');return respond(res,200,{sops:await store.listSops(ctx.actorEmail,d.has(ctx.permissions,'control_room_supervisor'))});}
 if(rest==='/sops'&&method==='POST'){check(ctx,'sop');const r=await store.createSop(parseBody(req),ctx.actorEmail);recordSecurityAudit('ops_platform.sop_created',{actor:ctx.actorEmail,id:r.id});return respond(res,201,{sop:r});}
 const sop=rest.match(/^\/sops\/([0-9a-f-]{36})\/(publish|ack)$/i);
 if(sop&&method==='POST'){check(ctx,sop[2]==='publish'?'sop':'read');const r=sop[2]==='publish'?await store.publishSop(sop[1],ctx.actorEmail):await store.ackSop(sop[1],ctx.actorEmail);
 recordSecurityAudit(`ops_platform.sop_${sop[2]}`,{actor:ctx.actorEmail,id:sop[1]});return respond(res,200,r);}
 const attach=rest.match(/^\/handovers\/([0-9a-f-]{36})\/attachments$/i);
 if(attach&&method==='POST'){check(ctx,'handover');const result=await uploadHandover(attach[1],req,ctx);recordSecurityAudit('ops_platform.handover_attachment',{actor:ctx.actorEmail,id:attach[1]});return respond(res,201,{attachment:result});}
 const download=rest.match(/^\/handovers\/([0-9a-f-]{36})\/attachments\/([0-9a-f-]{36})\/download$/i);
 if(download&&method==='GET'){
   check(ctx,'handover');const r=await store.db().query(`SELECT a.* FROM cr_handover_attachments a WHERE a.handover_id=$1 AND a.id=$2`,[download[1],download[2]]);
   if(!r.rowCount)throw d.err('NOT_FOUND','Attachment not found',404);
   const a=r.rows[0];if(!hasStationScope(ctx,a.station_id))throw d.err('STATION_FORBIDDEN','Station access denied',403);
   if(a.scan_status!=='clean')throw d.err('NOT_CLEARED','Attachment pending antivirus clearance',409);
   const storage=require('../storage');const link=await storage.getPresignedGetUrl({key:a.object_key,expiresIn:120});return respond(res,200,{filename:a.filename,sha256:a.sha256,url:link.url,expires_in:120});}
 if(rest==='/decisions/risk'&&method==='POST'){check(ctx,'read');const b=parseBody(req);
   // Non-authoritative ad-hoc evaluation; never auto-updates an operating plan.
   const calc=await decision.decideRisk({daysUntilEmpty:b.days_until_empty??null,measurementAgeDays:b.measurement_age_days??null});
   const stored=await store.recordDecision({case_type:'chemical-depletion',source_type:'operator-evaluation',source_id:null,engine:calc.engine,ruleset_version:calc.ruleset_version,inputs_hash:calc.inputs_hash,conclusion:{band:calc.band,explanation:calc.explanation},evidence:{fallback_from:calc.fallback_from||null}},ctx.actorEmail);
   return respond(res,200,{...calc,decision_id:stored.id});}
 const recurring=rest.match(/^\/decisions\/recurring-log\/([0-9a-f-]{36})$/i);
 if(recurring&&method==='POST'){check(ctx,'read');const r=await store.db().query('SELECT * FROM cr_shift_logs WHERE id=$1',[recurring[1]]);
   if(!r.rowCount)throw d.err('NOT_FOUND','Shift log not found',404);const source=r.rows[0];if(!hasStationScope(ctx,source.station_id))throw d.err('STATION_FORBIDDEN','Station access denied',403);
   const history=await store.historicalLogs(source.station_id,source.id);const result=decision.decideRecurrence(source,history);
   const stored=await store.recordDecision({case_type:'recurrence',source_type:'shift_log',source_id:String(source.id),engine:result.engine,ruleset_version:result.ruleset_version,inputs_hash:result.inputs_hash,conclusion:{repeated:result.repeated,explanation:result.explanation},evidence:{matches:result.matches}},ctx.actorEmail);
   return respond(res,200,{...result,decision_id:stored.id});}
 return respond(res,404,{error:'Unknown unified operations endpoint'});
 }catch(e){const status=e.status||e.statusCode||(e.code==='42P01'?503:500);
 if(status>=500)console.error('[ops-platform]',e.code||e.name,e.message);
 return respond(res,status,{error:status>=500?'Unified operations unavailable':e.message,code:e.code==='42P01'?'PLATFORM_NOT_BOOTSTRAPPED':e.code||'PLATFORM_ERROR'});}
}
module.exports={handlePlatformRoutes,parseBody};
