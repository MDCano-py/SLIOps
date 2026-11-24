'use strict';
const crypto=require('crypto');
const ISO_DAY=/^\d{4}-\d{2}-\d{2}$/;
function validDay(v){if(typeof v!=='string'||!ISO_DAY.test(v))return false; const d=new Date(v+'T00:00:00Z');return !Number.isNaN(+d)&&d.toISOString().slice(0,10)===v;}
function err(code,message,status=422){return Object.assign(new Error(message),{code,status});}
function email(v){const e=String(v||'').trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)||e.length>254)throw err('INVALID_EMAIL','Valid provisioned identity email required');return e;}
function slug(v){const s=String(v||'').trim().toLowerCase();if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)||s.length>80)throw err('INVALID_KEY','Key must be lowercase alphanumeric words separated by dashes');return s;}
function requiredText(v,name,max=250){const s=String(v||'').trim();if(!s||s.length>max)throw err('INVALID_TEXT',`${name} must be 1-${max} characters`);return s;}
function digest(v){return crypto.createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');}
function has(permissions,perm){const a=Array.isArray(permissions)?permissions:[];return a.includes('admin')||a.includes('hub_admin')||a.includes(perm);}
function mayRead(ctx){return !!ctx.actorEmail&&(has(ctx.permissions,'control_room_view')||has(ctx.permissions,'ops_logistics.view')||has(ctx.permissions,'control_room_supervisor'));}
function maySchedule(ctx){return !!ctx.actorEmail&&has(ctx.permissions,'control_room_schedule_manage');}
function mayAdmin(ctx){return !!ctx.actorEmail&&(has(ctx.permissions,'control_room_setup_manage')||has(ctx.permissions,'admin')||has(ctx.permissions,'hub_admin'));}
function parseDateRange(from,to){if(!validDay(from)||!validDay(to)||from>to)throw err('INVALID_DATES','Provide ordered ISO local dates'); const days=(Date.parse(to+'T12:00:00Z')-Date.parse(from+'T12:00:00Z'))/86400000; if(days>62)throw err('DATE_RANGE','Maximum calendar window is 63 days');return {from,to};}
function assertNewSwap({actor,assignee,proposed}){const from=email(assignee),to=email(proposed); if(email(actor)!==from)throw err('SWAP_NOT_OWNER','Only assigned operator can request a swap',403);if(from===to)throw err('SAME_PERSON','Swap requires a different operator');return {from,to};}
function detectOverlaps(assignments,proposed){const start=new Date(proposed.starts_at).getTime(),end=new Date(proposed.ends_at).getTime();if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)throw err('INVALID_WINDOW','Shift window is invalid');return assignments.filter(x=>{const s=new Date(x.starts_at).getTime(),e=new Date(x.ends_at).getTime();return s<end&&e>start&&x.id!==proposed.id;});}
function keywords(v){return new Set(String(v||'').toLowerCase().replace(/[^a-z0-9\s]/g,' ').split(/\s+/).filter(x=>x.length>=3&&!['with','from','that','this','unit','the','and','for'].includes(x)));}
function similarity(a,b){const A=keywords(a),B=keywords(b);if(!A.size||!B.size)return 0;const same=[...A].filter(k=>B.has(k)).length;return +((2*same)/(A.size+B.size)).toFixed(3);}
function recurrenceCandidates(target,historical,{threshold=.55,maxAgeDays=120,now=new Date()}={}){
 const t=new Date(target.event_at||target.created_at||now);return (historical||[]).filter(x=>x.id!==target.id).map(x=>{
 const age= (+t-new Date(x.event_at||x.created_at||0))/86400000;
 if(!Number.isFinite(age)||age<0||age>maxAgeDays)return null;
 const textScore=similarity([target.summary,target.details].filter(Boolean).join(' '),[x.summary,x.details].filter(Boolean).join(' '));
 const sameStation=!!target.station_id&&target.station_id===x.station_id;
 const sameUnit=!!target.unit_id&&target.unit_id===x.unit_id;
 const asset=!!target.maintainx_asset_id&&target.maintainx_asset_id===x.maintainx_asset_id;
 const score= Math.min(1,textScore*.70+(sameStation ? 0.10 : 0)+(sameUnit ? 0.10 : 0)+(asset ? 0.20 : 0));
 return {id:x.id,score:+score.toFixed(3),similarity:textScore,age_days:Math.round(age),evidence:{same_station:sameStation,same_unit:sameUnit,same_asset:asset}};
 }).filter(x=>x&&x.score>=threshold).sort((a,b)=>b.score-a.score).slice(0,8);
}
function evidenceWarning(record){return (!record||!record.measured_at)?['Missing observation timestamp']:(Date.now()-new Date(record.measured_at).getTime()>2*86400000?['Observation older than 48 hours']:[]);}
module.exports={err,email,slug,requiredText,digest,has,mayRead,maySchedule,mayAdmin,validDay,parseDateRange,assertNewSwap,detectOverlaps,similarity,recurrenceCandidates,evidenceWarning};
