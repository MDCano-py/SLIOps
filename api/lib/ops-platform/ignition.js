'use strict';
const {importPreview,sha}=require('../ops-intel/logic');
const {err}=require('./domain');
const HEADERS=['site','site_key','customer','state','chemical','capacity_gal','current_gal','avg_daily_gal','measured_at','latitude','longitude'];
const CSV_HEADERS=HEADERS.map(k=>k==='current_gal'?'current volume gal':k);
function csvCell(value){const s=String(value??'');return /[",\r\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;}
function feedToCsv(feed){
 if(!feed||!Array.isArray(feed.rows)||feed.rows.length<1||feed.rows.length>10000)throw err('BAD_IGNITION_FEED','Expected nonempty rows[] (maximum 10,000)');
 const seen=new Set(),rows=[];
 for(const r of feed.rows){if(!r||typeof r!=='object')throw err('BAD_IGNITION_ROW','Row is not an object');
   if(!r.measured_at)throw err('MISSING_TIMESTAMP','Every live-source observation needs measured_at');
   if(!r.site_key)throw err('MISSING_SITE_KEY','Every observation needs a stable site_key');
   const key=`${String(r.site_key).toLowerCase()}|${String(r.chemical||'').toUpperCase()}`;
   if(seen.has(key))throw err('DUPLICATE_SITE_PRODUCT',`Duplicate observation ${key}`);seen.add(key);
   rows.push(HEADERS.map(k=>csvCell(r[k])).join(','));
 }
 rows.sort();const csv=[CSV_HEADERS.join(','),...rows].join('\r\n')+'\r\n';const checked=importPreview(csv);
 if(!checked.ok)throw err('INVALID_IGNITION_OBSERVATIONS',`Incoming observations did not pass WOS CSV validation: ${checked.errors.slice(0,5).join('; ')}`);
 if(checked.warnings.length)throw err('IGNITION_MISSING_EVIDENCE',`Ignition source lacks expected evidence: ${checked.warnings.slice(0,3).join('; ')}`);
 return {csv,preview:checked,sha256:sha(csv)};
}
async function pullIgnition({fetchImpl=global.fetch}={}){
 const url=String(process.env.IGNITION_EXPORT_URL||'').trim();
 if(!url)throw err('IGNITION_NOT_CONFIGURED','Approved read-only Ignition export URL is required',503);
 let u;try{u=new URL(url);}catch{throw err('INVALID_IGNITION_URL','Configured export URL invalid',503);}
 const isLocal=['127.0.0.1','localhost','::1'].includes(u.hostname);
 if(u.protocol!=='https:'&&!(isLocal&&u.protocol==='http:'))throw err('INSECURE_IGNITION_URL','Ignition export requires HTTPS',503);
 if(!process.env.IGNITION_EXPORT_TOKEN)throw err('IGNITION_TOKEN_MISSING','Ignition export requires a service token',503);
 let res;try{res=await fetchImpl(u.toString(),{headers:{Authorization:`Bearer ${process.env.IGNITION_EXPORT_TOKEN}`,Accept:'application/json'},signal:AbortSignal.timeout(8000),redirect:'error'});}
 catch{throw err('IGNITION_READ_FAILED','Ignition export timed out or was unreachable',503);}
 if(!res.ok)throw err('IGNITION_READ_FAILED',`Read-only source returned HTTP ${res.status}`,503);
 const type=String(res.headers?.get?.('content-type')||'');if(!type.includes('json'))throw err('BAD_IGNITION_CONTENT_TYPE','Source must supply application/json',502);
 const body=await res.text();if(Buffer.byteLength(body)>3_000_000)throw err('IGNITION_FEED_TOO_LARGE','Source response exceeds 3MB',413);
 let feed;try{feed=JSON.parse(body);}catch{throw err('BAD_IGNITION_JSON','Invalid source JSON',502);}
 const output=feedToCsv(feed);return {...output,source_id:String(feed.source_id||'ignition-export').slice(0,80)};
}
module.exports={feedToCsv,pullIgnition};
