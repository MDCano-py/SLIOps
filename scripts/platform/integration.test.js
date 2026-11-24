'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const d=require('../../api/lib/ops-platform/domain');
const {localRisk,validRiskInputs,decideRisk,decideRecurrence,kieRiskDecision}=require('../../api/lib/ops-platform/decisions');
const {parseBody}=require('../../api/lib/ops-platform/routes');
test('Control Room operator and supervisor capabilities are distinct',()=>{
 const c={actorEmail:'operator@company.com',permissions:['control_room_view','control_room_log']};
 assert.equal(d.mayRead(c),true);assert.equal(d.maySchedule(c),false);assert.equal(d.mayAdmin(c),false);
 const supervisor={...c,permissions:['control_room_schedule_manage','control_room_view']};assert.equal(d.maySchedule(supervisor),true);assert.equal(d.mayAdmin(supervisor),false);
 assert.equal(d.mayAdmin({actorEmail:'admin@company.com',permissions:['hub_admin']}),true);
});
test('No anonymous operations access',()=>assert.equal(d.mayRead({actorEmail:null,permissions:['hub_admin']}),false));
test('Station keys and user identity are validated',()=>{
 assert.equal(d.slug('Pecos-1'),'pecos-1');assert.throws(()=>d.slug('plant/../../1'),/Key/);
 assert.equal(d.email('  ME@EXAMPLE.COM '),'me@example.com');assert.throws(()=>d.email('not-an-email'));
});
test('Shift swap requester cannot impersonate original operator',()=>{
 assert.deepEqual(d.assertNewSwap({actor:'A@EXAMPLE.COM',assignee:'a@example.com',proposed:'b@example.com'}),{from:'a@example.com',to:'b@example.com'});
 assert.throws(()=>d.assertNewSwap({actor:'c@example.com',assignee:'a@example.com',proposed:'b@example.com'}),/assigned operator/);
 assert.throws(()=>d.assertNewSwap({actor:'a@example.com',assignee:'a@example.com',proposed:'a@example.com'}),/different operator/);
});
test('Overnight assignment overlap uses timestamps, not date strings',()=>{
 const shift={id:'new',starts_at:'2026-11-23T23:00:00Z',ends_at:'2026-11-24T11:00:00Z'};
 const x=d.detectOverlaps([{id:'old',starts_at:'2026-11-24T10:00:00Z',ends_at:'2026-11-24T17:00:00Z'}, {id:'prior',starts_at:'2026-11-23T10:00:00Z',ends_at:'2026-11-23T21:00:00Z'}],shift);
 assert.equal(x.length,1);assert.equal(x[0].id,'old');
});
test('Date validation rejects invalid dates and oversized windows',()=>{
 assert.equal(d.validDay('2026-02-30'),false);assert.ok(d.parseDateRange('2026-11-01','2026-11-23'));
 assert.throws(()=>d.parseDateRange('2026-01-01','2026-12-31'));
});
test('Repeat flags must cite historical source IDs and similarity',()=>{
 const target={id:'new',station_id:'A',unit_id:'Z',summary:'Pump seal leaking at north station',event_at:'2026-11-21T12:00:00Z'};
 const prior=[{id:'old',station_id:'A',unit_id:'Z',summary:'Pump seal leaking at north station',event_at:'2026-11-20T12:00:00Z'}, {id:'unrelated',station_id:'B',unit_id:'X',summary:'routine inspection',event_at:'2026-11-20T12:00:00Z'}];
 const result=d.recurrenceCandidates(target,prior,{threshold:.5});assert.equal(result.length,1);assert.equal(result[0].id,'old');assert.equal(result[0].evidence.same_station,true);
 const decision=decideRecurrence(target,[...prior,{...prior[0],id:'older',event_at:'2026-11-19T12:00:00Z'}]);assert.equal(decision.repeated,true);assert.equal(decision.non_automatic,true);
});
test('Similarity rejects trivial/common terms',()=>{assert.equal(d.similarity('the and for','the and for'),0);assert.ok(d.similarity('compressor bearing hot','compressor bearing vibration')>0);});
test('Deterministic risk is explainable and explicitly labelled',()=>{
 assert.equal(localRisk({daysUntilEmpty:1,measurementAgeDays:1}).band,'critical');
 assert.equal(localRisk({daysUntilEmpty:5,measurementAgeDays:1}).band,'schedule');
 assert.equal(localRisk({daysUntilEmpty:12,measurementAgeDays:3}).band,'stale');
 assert.equal(localRisk({daysUntilEmpty:null,measurementAgeDays:0}).band,'stale');
});
test('Invalid KIE input fails before network request',()=>{
 assert.throws(()=>validRiskInputs({daysUntilEmpty:-1,measurementAgeDays:0}));
 assert.throws(()=>validRiskInputs({daysUntilEmpty:'2',measurementAgeDays:0}));
});
test('KIE adapter accepts approved RiskBand only',async()=>{
 const old=process.env.KIE_DMN_URL;process.env.KIE_DMN_URL='https://kie.example.net/model';
 try{
 const valid=await kieRiskDecision({daysUntilEmpty:1,measurementAgeDays:0},{fetchImpl:async()=>({ok:true,json:async()=>({RiskBand:'critical'})})});
 assert.equal(valid.band,'critical');
 await assert.rejects(()=>kieRiskDecision({}, {fetchImpl:async()=>({ok:true,json:async()=>({RiskBand:'green'})})}),/RiskBand/);
 }finally{if(old===undefined)delete process.env.KIE_DMN_URL;else process.env.KIE_DMN_URL=old;}
});
test('KIE fallback is explicitly reported on timeout',async()=>{
 const old=process.env.KIE_DMN_URL,required=process.env.KIE_REQUIRED;
 process.env.KIE_DMN_URL='https://kie.example.net/model';delete process.env.KIE_REQUIRED;
 try{const x=await decideRisk({daysUntilEmpty:1,measurementAgeDays:0},{fetchImpl:async()=>{throw Error('timeout');}});assert.equal(x.engine,'wos-deterministic');assert.equal(x.fallback_from,'apache-kie');assert.equal(x.non_automatic,true);}
 finally{if(old===undefined)delete process.env.KIE_DMN_URL;else process.env.KIE_DMN_URL=old;if(required===undefined)delete process.env.KIE_REQUIRED;else process.env.KIE_REQUIRED=required;}
});
test('KIE_REQUIRED prevents silent fallback',async()=>{
 const old=process.env.KIE_DMN_URL,required=process.env.KIE_REQUIRED;
 process.env.KIE_DMN_URL='https://kie.example.net/model';process.env.KIE_REQUIRED='on';
 try{await assert.rejects(()=>decideRisk({daysUntilEmpty:1,measurementAgeDays:0},{fetchImpl:async()=>{throw Error('down')}}),/unavailable/);}
 finally{if(old===undefined)delete process.env.KIE_DMN_URL;else process.env.KIE_DMN_URL=old;if(required===undefined)delete process.env.KIE_REQUIRED;else process.env.KIE_REQUIRED=required;}
});
test('JSON handler rejects malformed and safely handles empty',()=>{
 assert.deepEqual(parseBody({body:'{"a":1}'}),{a:1});assert.deepEqual(parseBody({}),{});
 assert.throws(()=>parseBody({body:'broken'}),/invalid/);
});
const {feedToCsv,pullIgnition}=require('../../api/lib/ops-platform/ignition');
test('Ignition read-only JSON maps deterministically to a validated observation source',()=>{
 const row={site:'Permian Site',site_key:'p-site',customer:'Operations',state:'TX',chemical:'N100',capacity_gal:1000,current_gal:330,avg_daily_gal:110,measured_at:'2026-11-23T12:00:00Z'};
 const x=feedToCsv({rows:[row]});assert.equal(x.preview.ok,true);assert.equal(x.preview.row_count,1);assert.equal(x.preview.rows[0].site_key,'p-site');
 assert.equal(feedToCsv({rows:[row]}).sha256,x.sha256);
});
test('Ignition rejects missing provenance instead of inventing it',()=>{
 assert.throws(()=>feedToCsv({rows:[{site:'A'}]}),/measured_at/);
});
test('Ignition authenticated fetch is read-only and rejects insecure endpoints',async()=>{
 const prevUrl=process.env.IGNITION_EXPORT_URL,prevToken=process.env.IGNITION_EXPORT_TOKEN;
 try{process.env.IGNITION_EXPORT_URL='http://public.example.org/read';process.env.IGNITION_EXPORT_TOKEN='local-test';
 await assert.rejects(()=>pullIgnition({fetchImpl:async()=>{throw Error('should never call');}}),/HTTPS/);
 process.env.IGNITION_EXPORT_URL='https://ignition.example.net/api/export';
 const row={site:'P',site_key:'p',chemical:'PC',capacity_gal:50,current_gal:25,avg_daily_gal:3,measured_at:'2026-11-23T12:00:00Z'};
 const data=await pullIgnition({fetchImpl:async(url,init)=>{assert.equal(init.method,undefined);return {ok:true,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify({source_id:'readings-v1',rows:[row]})};}});
 assert.equal(data.source_id,'readings-v1');assert.equal(data.preview.row_count,1);
 }finally{if(prevUrl===undefined)delete process.env.IGNITION_EXPORT_URL;else process.env.IGNITION_EXPORT_URL=prevUrl;if(prevToken===undefined)delete process.env.IGNITION_EXPORT_TOKEN;else process.env.IGNITION_EXPORT_TOKEN=prevToken;}
});
const {rosterConflicts}=require('../../api/lib/ops-intel/logic');
test('Daily logistics driver cannot contradict authoritative scheduled driver during publication',()=>{
 const a=[{service_date:'2026-11-24',assignment_kind:'driver',user_email:'a@example.com',source:'control-room-schedule'},
 {service_date:'2026-11-24',assignment_kind:'driver',user_email:'b@example.com',source:'logistics-roster'}];
 assert.equal(rosterConflicts(a).length,1);
 assert.equal(rosterConflicts([...a.slice(0,1),{...a[1],user_email:'a@example.com'}]).length,0);
 assert.equal(rosterConflicts([a[1]]).length,0);
});
