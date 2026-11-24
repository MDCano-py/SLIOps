'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const L=require('../../api/lib/ops-intel/logic');const {evaluateAccess}=require('../../api/lib/rbac/access-diagnostics');
const header='site,customer,chemical,tank cap,current vol,avg daily,measured at';
const row='Unit 7,Field Owner,N100,4000,1000,500,2026-11-23T12:00:00Z';
test('imports a real shaped CSV with known volumes, not seed data',()=>{
 const p=L.importPreview(header+'\n'+row+'\n');assert.equal(p.ok,true);assert.equal(p.row_count,1);assert.equal(p.rows[0].avg_daily_gal,500);
});
test('quoted commas and CRLF are parsed and assigned to proper cells',()=>{
 const p=L.importPreview(header+'\r\n"Unit, 7",Field Owner,N100,4000,1000,500,2026-11-23T12:00:00Z\r\n');assert.equal(p.ok,true);assert.equal(p.rows[0].site,'Unit, 7');
});
test('missing required headers are refused',()=>{assert.equal(L.importPreview('site,chemical\nX,N100').ok,false);});
test('negative, overfilled and invalid products refused',()=>{
 assert.equal(L.importPreview(header+'\nUnit,Owner,N100,4000,5000,500,').ok,false);
 assert.equal(L.importPreview(header+'\nUnit,Owner,S500,4000,2000,500,').ok,false);
 assert.equal(L.importPreview(header+'\nUnit,Owner,N100,-4,2,500,').ok,false);
});
test('duplicate site/product in one snapshot rejected',()=>{assert.equal(L.importPreview(header+'\n'+row+'\n'+row).ok,false);});
test('S200 and S300 are NOT silently merged',()=>{const p=L.importPreview(header+'\nUnit,Owner,S200,4000,2000,500,\nUnit,Owner,S300,4000,2000,500,');assert.equal(p.ok,true);assert.equal(p.rows.length,2);});
test('missing measurement date marks reading stale',()=>{const p=L.importPreview(header+'\nUnit,Owner,N100,4000,1000,500,');assert.equal(p.ok,true);assert.equal(L.classifySite(p.rows[0]).risk,'stale');});
test('risk uses measured values, not made-up prediction',()=>{const v=L.classifySite({capacity_gal:4000,current_gal:1000,avg_daily_gal:500,measured_at:'2026-11-23T10:00:00Z'},new Date('2026-11-23T14:00:00Z'));assert.equal(v.risk,'critical');assert.equal(v.days_until_empty,2);assert.equal(v.deliverable_gal,3000);});
test('usage missing never asserts healthy site',()=>{const r=L.classifySite({capacity_gal:4000,current_gal:1000,avg_daily_gal:null,measured_at:'2026-11-23T10:00:00Z'},new Date('2026-11-23T14:00:00Z'));assert.equal(r.risk,'unknown');assert.equal(r.days_until_empty,null);});
test('plan supports week Monday and preserves physical UOM',()=>{const s=L.assertPlan([{service_date:'2026-11-16',site:'Tree State',chemical:'N100',quantity:2,uom:'tote'},{service_date:'2026-11-16',site:'Tree State',chemical:'MEDIA',quantity:1,uom:'pallet'}],'2026-11-16');assert.equal(s.length,2);assert.deepEqual(L.totalsForDay(s),{'N100|tote':2,'MEDIA|pallet':1});});
test('wrong week, illegal date and media tote fail closed',()=>{
 assert.throws(()=>L.assertPlan([{service_date:'2026-11-23',site:'x',chemical:'N100',quantity:2,uom:'tote'}],'2026-11-16'));
 assert.throws(()=>L.assertPlan([{service_date:'2026-11-17',site:'x',chemical:'MEDIA',quantity:2,uom:'tote'}],'2026-11-16'));
 assert.equal(L.validDay('2026-02-30'),false);
});
test('published email derives loadout and driver from authoritative supplied assignments',()=>{
 const s=L.assertPlan([{service_date:'2026-11-16',site:'Tree State',chemical:'N100',quantity:2,uom:'tote'},{service_date:'2026-11-16',site:'Stork',chemical:'N100',quantity:3,uom:'tote'},{service_date:'2026-11-16',site:'Stork',chemical:'MEDIA',quantity:1,uom:'pallet'}],'2026-11-16');
 const text=L.emailForWeek('2026-11-16',s,[{service_date:'2026-11-16',assignment_kind:'driver',user_email:'assigned@example.org',display_name:'Assigned Driver'}]);assert.match(text,/N100: 5 totes/);assert.match(text,/MEDIA: 1 pallet/);assert.match(text,/Assigned Driver/);
});
test('workflow manager does not get silent global admin',()=>{const r=evaluateAccess({email:'manager@example.org',permissions:['view_hub_dashboard'],roleKeys:['manager']});assert.equal(r.user_admin_write,false);assert.equal(r.administration_visible,false);assert.match(r.recommended_action,/explicitly/);});
test('explicit portal admin does grant administration',()=>{const r=evaluateAccess({email:'boss@example.org',permissions:['admin'],roleKeys:['manager']});assert.equal(r.user_admin_write,true);assert.equal(r.administration_visible,true);});
test('malformed CSV quote fails',()=>assert.throws(()=>L.parseCsv('site,chemical\n"unfinished,N100')));

test('future dated observations are not marked healthy',()=>{const r=L.classifySite({capacity_gal:4000,current_gal:3500,avg_daily_gal:100,measured_at:'2026-12-30T10:00:00Z'},new Date('2026-11-23T10:00:00Z'));assert.equal(r.risk,'stale');assert.match(r.reason.join(' '),/future/);});
