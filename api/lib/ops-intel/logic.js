'use strict';
/** Pure, bounded logistics planning and risk logic. No fabricated site measurements. */
const crypto = require('crypto');
const ACCEPTED_CHEMICALS = new Set(['N100', 'S200', 'S300', 'PC', 'MEDIA']);
const HEADER_ALIASES = {
  site: ['site', 'site name', 'location', 'location name', 'well', 'well name'],
  site_key: ['site id', 'site key', 'location id', 'well id'],
  state: ['state', 'st'],
  customer: ['customer', 'operator', 'account'],
  chemical: ['chemical', 'product', 'chem', 'product name'],
  capacity_gal: ['tank capacity gal', 'tank cap', 'tank capacity', 'capacity gal', 'capacity', 'tank capacity (gal)'],
  current_gal: ['current vol', 'current volume', 'current volume gal', 'current gallons', 'volume', 'tank level gal'],
  avg_daily_gal: ['avg daily', 'daily usage', 'avg daily gal', 'avg daily (7-entry)', 'average daily injection', 'avg daily use'],
  measured_at: ['measured at', 'reading date', 'sample date', 'date', 'timestamp'],
  latitude: ['latitude', 'lat'], longitude: ['longitude', 'lon', 'lng'],
};
const REQUIRED = ['site', 'chemical', 'capacity_gal', 'current_gal'];
function cleanHeader(s) { return String(s || '').trim().toLowerCase().replace(/[_\s]+/g,' ').replace(/\s*\(gal\)\s*/g,' gal'); }
function columns(headers) {
  const output = {}, normalized = headers.map(cleanHeader);
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = normalized.findIndex(h => aliases.includes(h));
    if (idx !== -1) output[key] = idx;
  }
  return { mapped: output, missing: REQUIRED.filter(k => output[k] === undefined), unknown: headers.filter((_,i) => !Object.values(output).includes(i)) };
}
/** RFC 4180 parser: quoted commas, CRLF, doubled quotes; rejects malformed quotes. */
function parseCsv(data, maxRows = 10000) {
  const text = String(data || '').replace(/^\uFEFF/,'');
  if (Buffer.byteLength(text,'utf8') > 2_000_000) throw Object.assign(new Error('CSV maximum is 2 MB'),{status:413});
  const rows=[]; let row=[], field='', quoted=false, afterQuote=false;
  function endField(){row.push(field);field='';afterQuote=false;}
  function endRow(){endField(); if(row.some(c=>String(c).trim())) rows.push(row);row=[];if(rows.length>maxRows+1) throw Object.assign(new Error('CSV exceeds 10,000 rows'),{status:413});}
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){if(c==='"'){if(text[i+1]==='"'){field+='"';i++;}else{quoted=false;afterQuote=true;}}else field+=c;continue;}
    if(c==='"'){if(field===''&&!afterQuote)quoted=true;else throw new Error('Malformed quote in CSV');continue;}
    if(c===','){endField();continue;}
    if(c==='\r'||c==='\n'){if(c==='\r'&&text[i+1]==='\n')i++;endRow();continue;}
    if(afterQuote && c!==' ' && c!=='\t')throw new Error('Unexpected text after CSV quote');
    field+=c;
  }
  if(quoted) throw new Error('Unclosed quoted CSV field');
  if(row.length||field)endRow();
  return rows;
}
function numberOrNull(s) { if (s == null || String(s).trim()==='') return null; const n=Number(String(s).replace(/,/g,'')); return Number.isFinite(n)?n:NaN; }
function asDate(s) { if(!s) return null; const raw=String(s).trim(); const dt = new Date(raw); return Number.isFinite(dt.getTime())?dt.toISOString():null; }
function importPreview(csv) {
  const raw=parseCsv(csv);if(!raw.length)return {ok:false,errors:['CSV is empty'],rows:[],columns:null};
  const header=raw[0];const col=columns(header);if(col.missing.length) return {ok:false,errors:[`Missing required columns: ${col.missing.join(', ')}`],rows:[],columns:col};
  const errors=[],warnings=[],seen=new Set(),rows=[];
  for(let i=1;i<raw.length;i++){
    const cells=raw[i];if(cells.length!==header.length){errors.push(`Row ${i+1}: expected ${header.length} columns, received ${cells.length}`);continue;}
    const get=k=>col.mapped[k]===undefined?'':String(cells[col.mapped[k]]??'').trim();
    const site=get('site').slice(0,180),chemical=get('chemical').toUpperCase().replace(/\s+/g,' ');
    const siteKey=(get('site_key')||site).toLowerCase().replace(/\s+/g,' ').slice(0,180);
    const capacity=numberOrNull(get('capacity_gal')),current=numberOrNull(get('current_gal')),avg=numberOrNull(get('avg_daily_gal'));
    if(!site||!siteKey||!ACCEPTED_CHEMICALS.has(chemical)||!Number.isFinite(capacity)||capacity<=0||!Number.isFinite(current)||current<0||current>capacity || (avg!==null&&(!Number.isFinite(avg)||avg<0))){
      errors.push(`Row ${i+1}: invalid site/chemical/capacity/current volume/average usage (chemical must be N100, S200, S300, PC, or Media)`);continue;
    }
    const key=siteKey+'|'+chemical;
    if(seen.has(key)){errors.push(`Row ${i+1}: duplicate site/product ${key}; split historical readings into separate imports`);continue;}
    seen.add(key);
    const state=get('state').toUpperCase();if(state && !/^[A-Z]{2}$/.test(state)){errors.push(`Row ${i+1}: invalid state`);continue;}
    const latitude=numberOrNull(get('latitude')),longitude=numberOrNull(get('longitude'));
    if((latitude!==null && (!Number.isFinite(latitude)||latitude < -90||latitude>90))||(longitude!==null&&(!Number.isFinite(longitude)||longitude < -180||longitude>180))){errors.push(`Row ${i+1}: invalid coordinates`);continue;}
    const rawDate=get('measured_at'); const measured=asDate(rawDate);
    if(rawDate && !measured){errors.push(`Row ${i+1}: invalid reading date`);continue;}
    if(avg===null)warnings.push(`Row ${i+1}: daily usage missing; depletion estimate unavailable`);
    if(!measured)warnings.push(`Row ${i+1}: measured-at absent; ingestion date is not measurement date`);
    rows.push({site_key:siteKey,site,customer:get('customer').slice(0,180),state,chemical,capacity_gal:capacity,current_gal:current,avg_daily_gal:avg,measured_at:measured,latitude,longitude});
  }
  return {ok:errors.length===0&&rows.length>0,errors,warnings,columns:col,row_count:rows.length,rows};
}
function classifySite(r, asOf=new Date()){
  const capacity=Number(r.capacity_gal),vol=Number(r.current_gal),avg=r.avg_daily_gal==null?null:Number(r.avg_daily_gal);
  const days=avg>0 ? Math.round((vol/avg)*10)/10 : null;
  const deliverable=Number.isFinite(capacity)&&Number.isFinite(vol)?Math.max(0,Math.round((capacity-vol)*10)/10):null;
  const measured=r.measured_at?new Date(r.measured_at):null;
  const ageDays=measured&&Number.isFinite(measured.getTime())?Math.max(0,(+asOf-+measured)/86400000):null;
  const reasons=[];let severity='unknown';
  if(avg==null||avg===0)reasons.push('Daily usage not available or zero; days-until-empty cannot be estimated');
  if(ageDays===null)reasons.push('Measurement date missing');
  else if(ageDays>2)reasons.push(`Last observed reading ${Math.floor(ageDays)} days old`);
  if(measured && +measured > +asOf + 10*60000)reasons.push('Observation timestamp is in the future; check source clock');
  if(days!==null){severity=days<=2?'critical':days<=5?'schedule':days<=9?'watch':'ok';reasons.push(`Estimated ${days} days until empty at reported usage rate`);}
  if(ageDays===null||ageDays>2||(measured && +measured > +asOf + 10*60000))severity='stale';
  return {...r,deliverable_gal:deliverable,days_until_empty:days,risk:severity,reason:reasons,measurement_age_days:ageDays==null?null:Math.round(ageDays*10)/10};
}
const ISO_DAY=/^\d{4}-\d{2}-\d{2}$/;
function validDay(day){if(typeof day!=='string'||!ISO_DAY.test(day))return false;const dt=new Date(day+'T00:00:00Z');return !Number.isNaN(+dt)&&dt.toISOString().slice(0,10)===day;}
function mondayOf(day){if(!validDay(day))throw new Error('Invalid ISO date');const dt=new Date(day+'T12:00:00Z');dt.setUTCDate(dt.getUTCDate()-((dt.getUTCDay()+6)%7));return dt.toISOString().slice(0,10);}
function assertPlan(stops, weekStart){
  if(!Array.isArray(stops)||stops.length>400)throw new Error('Stops must be an array of at most 400');
  const w=mondayOf(weekStart);if(w!==weekStart)throw new Error('Week start must be a Monday');
  return stops.map((s,i)=>{
    if(!s||typeof s!=='object')throw new Error(`Stop ${i+1}: invalid`);
    const day=String(s.service_date||'');if(!validDay(day)||mondayOf(day)!==w)throw new Error(`Stop ${i+1}: date is outside selected Monday–Sunday week`);
    const chemical=String(s.chemical||'').trim().toUpperCase();if(!ACCEPTED_CHEMICALS.has(chemical))throw new Error(`Stop ${i+1}: unsupported chemical`);
    const site=String(s.site||'').trim().slice(0,180);if(!site)throw new Error(`Stop ${i+1}: site required`);
    const quantity=Number(s.quantity),uom=String(s.uom||'').toLowerCase();
    if(!Number.isInteger(quantity)||quantity<1||quantity>1000||!['tote','pallet','gallon'].includes(uom))throw new Error(`Stop ${i+1}: quantity must be whole units (tote/pallet/gallon)`);
    if(chemical==='MEDIA'&&uom!=='pallet')throw new Error(`Stop ${i+1}: media is tracked as pallets`);
    const label=String(s.customer||'').trim().slice(0,180);
    return {service_date:day,site,site_key:String(s.site_key||site).trim().toLowerCase().slice(0,180),customer:label,chemical,quantity,uom,note:String(s.note||'').trim().slice(0,500)};
  });
}
function totalsForDay(stops){
  const totals={};for(const s of stops){const k=`${s.chemical}|${s.uom}`;totals[k]=(totals[k]||0)+Number(s.quantity);}return totals;
}
/** Require a single, reviewed driver roster when Control Room and logistics overlap. */
function rosterConflicts(assignments){
 const byDay=new Map();for(const a of assignments){if(a.assignment_kind!=='driver')continue;
 const day=String(a.service_date||''),entry=byDay.get(day)||{control:new Set(),manual:new Set()};
 const email=String(a.user_email||'').toLowerCase();if(a.source==='control-room-schedule')entry.control.add(email);
 else if(a.source==='logistics-roster')entry.manual.add(email);byDay.set(day,entry);
 }
 const conflicts=[];for(const [day,{control,manual}] of byDay){if(control.size&&manual.size){
 const unscheduled=[...manual].filter(e=>!control.has(e));if(unscheduled.length)conflicts.push({service_date:day,unscheduled_drivers:unscheduled,authoritative:'control-room-schedule'});
 }}return conflicts;
}
function emailForWeek(weekStart,stops,assignments){
  if(!validDay(weekStart))throw new Error('Invalid week');
  const lines=[`Operations chemical loadout | Week of ${weekStart}`, 'Status: PUBLISHED (reviewed plan)', ''];
  const days=[...new Set(stops.map(s=>s.service_date))].sort();
  for(const day of days){const entries=stops.filter(s=>s.service_date===day);const date=new Date(day+'T12:00:00Z');
    lines.push(`${date.toLocaleDateString('en-US',{weekday:'long',month:'short',day:'numeric',timeZone:'UTC'})}`);
    const people=assignments.filter(a=>a.service_date===day);
    lines.push('Driver(s): '+(people.filter(a=>a.assignment_kind==='driver').map(a=>a.display_name||a.user_email).join(', ')||'UNASSIGNED'));
    lines.push('Operator(s): '+(people.filter(a=>a.assignment_kind==='operator').map(a=>a.display_name||a.user_email).join(', ')||'Unassigned'));
    for(const s of entries)lines.push(`${s.customer?`${s.customer} / `:''}${s.site}: ${s.chemical} ${s.quantity} ${s.uom}${s.quantity===1?'':'s'}${s.note?' | '+s.note:''}`);
    lines.push('Loadout:');
    for(const [k,v] of Object.entries(totalsForDay(entries)).sort()){const [chem,unit]=k.split('|');lines.push(`${chem}: ${v} ${unit}${v===1?'':'s'}`);}
    lines.push('');
  }
  lines.push('Generated from reviewed SLIOps plan; quantities are units, not assumed gallons.');
  return lines.join('\n');
}
function sha(csv){return crypto.createHash('sha256').update(String(csv)).digest('hex');}
module.exports={ACCEPTED_CHEMICALS,parseCsv,columns,importPreview,classifySite,validDay,mondayOf,assertPlan,totalsForDay,emailForWeek,rosterConflicts,sha};
