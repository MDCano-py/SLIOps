/** Integrated Operations workspace: one WOS shell, one session, existing authoritative records. */
(function(w){'use strict';
 const $=id=>document.getElementById(id);const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
 let started=false,perms=[];function can(p){return perms.includes('admin')||perms.includes('hub_admin')||perms.includes(p);}
 function message(s,failed=false){const a=$('wosOpsStatus');if(a){a.textContent=s||'';a.className=failed?'wos-ops-error':'wos-ops-muted';}}
 async function api(path,method='GET',body=null,query={}){const u=new URL('api/maintainx',window.location.href);u.searchParams.set('path','/hub/ops-platform'+path);
 Object.entries(query).forEach(([k,v])=>u.searchParams.set(k,v));const res=await fetch(u.toString(),{method,credentials:'same-origin',headers:{'Content-Type':'application/json'},body:body==null?undefined:JSON.stringify(body)});
 const data=await res.json().catch(()=>({error:'Invalid response'}));if(!res.ok)throw Error(data.error||data.code||`HTTP ${res.status}`);return data;}
 async function mxApi(path,method='GET',body=null,query={}){const u=new URL('api/maintainx',window.location.href);u.searchParams.set('path','/hub/maintainx-inventory'+path);
 Object.entries(query||{}).forEach(([k,v])=>{if(v!=null)u.searchParams.set(k,v);});const res=await fetch(u.toString(),{method,credentials:'same-origin',headers:{'Content-Type':'application/json'},body:body==null?undefined:JSON.stringify(body)});
 const data=await res.json().catch(()=>({error:'Invalid response'}));if(!res.ok)throw Error(data.error||data.code||`HTTP ${res.status}`);return data;}
 async function safely(fn){try{await fn();}catch(e){message(e.message,true);}}
 function tab(name){
  if(name!=='logistics'&&w.HubOpsLogistics?.unmount){
   const lg=document.getElementById('opsLogisticsRoot');
   if(lg&&w.HubOpsLogistics._active?.isDirty?.()&&!confirm('Leave Chemical Logistics with unsaved changes?'))return;
   w.HubOpsLogistics.unmount();
  }
  document.querySelectorAll('[data-ops-view]').forEach(x=>x.hidden=x.dataset.opsView!==name);
  document.querySelectorAll('[data-ops-tab]').forEach(x=>x.classList.toggle('is-active',x.dataset.opsTab===name));
  if(name==='control-room')w.HubControlRoomUnified?.init();
  if(name==='overview')safely(loadOverview);
  if(name==='calendar')safely(loadCalendar);
  if(name==='sops')safely(loadSops);
  if(name==='setup')safely(loadSetup);
  if(name==='logistics'){
   const root=document.getElementById('opsLogisticsRoot');
   if(root&&w.HubOpsLogistics?.mount){
    const ctrl=w.HubOpsLogistics.mount(root,{embedded:true,requireAuthRedirect:false});
    w.HubOpsLogistics._active=ctrl;
   }else message('Chemical Logistics module failed to load',true);
  }
  try{
   const hash=location.hash||'';
   const base=hash.split('?')[0]||'#/operations';
   const next=`${base.replace(/\/(control-room|logistics|calendar|sops|setup|overview).*$/,'')}/${name}`.replace(/\/+/g,'/');
   if(name!=='overview')history.replaceState(null,'',next.startsWith('#')?next:'#/operations/'+name);
  }catch(_){/* ignore */}
 }
 async function loadOverview(){const [status,tasks,swaps]=await Promise.all([api('/readiness'),api('/tasks'),api('/swap-requests')]);
 $('opsSummaryStations').textContent=Number(status.configuration.station_count||0);$('opsSummaryUnits').textContent=Number(status.configuration.unit_count||0);
 $('opsSummaryTasks').textContent=tasks.count;$('opsSummarySwaps').textContent=swaps.swaps.filter(s=>['requested','accepted'].includes(s.state)).length;
 $('opsBlockers').innerHTML=status.blockers?.length?status.blockers.map(x=>`<div class="wos-ops-issue">${esc(x)}</div>`).join(''):'<p>Ready.</p>';
 $('opsTaskFeed').innerHTML=tasks.tasks.length?tasks.tasks.slice(0,20).map(t=>`<div class="wos-ops-item"><strong>${esc(t.title)}</strong>${esc(t.source)} · ${esc(t.status)} · ${esc(t.assignee_email||'Unassigned')} · ${esc(t.due_at||'No due date')}</div>`).join(''):'<p class="wos-ops-muted">No assigned tasks.</p>';
 message(status.ready?'Operations loaded':`Setup needed: ${(status.blockers||[]).length} item(s)`);}
 async function crGet(path,query){const u=new URL('api/maintainx',location.href);u.searchParams.set('path','/hub/control-room'+path);Object.entries(query||{}).forEach(([k,v])=>{if(v!=null&&v!=='')u.searchParams.set(k,v);});const res=await fetch(u,{credentials:'same-origin'});const data=await res.json().catch(()=>({}));if(!res.ok)throw Error(data.error||`HTTP ${res.status}`);return data;}
 async function loadCalendar(){const canManage=can('control_room_schedule_manage')||can('control_room_schedule_import');
 if($('opsScheduleEditor'))$('opsScheduleEditor').hidden=!can('control_room_schedule_manage');
 w.HubScheduleImport?.bindChrome?.(canManage||can('control_room_schedule_import'));
 const from=$('opsFrom').value,to=$('opsTo').value;
 let stations=[];try{const st=await api('/stations');stations=st.stations||[];const filt=$('opsCalStationFilter');if(filt&&filt.options.length<=1)filt.innerHTML='<option value="">All stations</option>'+stations.filter(s=>s.active).map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');if($('opsScheduleStation'))$('opsScheduleStation').innerHTML=stations.filter(s=>s.active).map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');}catch(e){message(e.message,true);}
 let directory=[];try{const d=await crGet('/directory',{limit:300});directory=d.employees||[];}catch(_){directory=[];}
 const empOpts='<option value="">Select employee</option>'+directory.map(e=>`<option value="${esc(e.email)}">${esc(e.display_name||e.name||e.email)}</option>`).join('');
 if($('opsScheduleEmployee'))$('opsScheduleEmployee').innerHTML=empOpts;
 if($('opsSwapEmployee'))$('opsSwapEmployee').innerHTML=empOpts;
 const empFilt=$('opsCalEmployeeFilter');
 if(empFilt){const cur=empFilt.value;empFilt.innerHTML='<option value="">All employees</option>'+directory.map(e=>`<option value="${esc(e.email)}">${esc(e.display_name||e.name||e.email)}</option>`).join('');if(cur&&[...empFilt.options].some(o=>o.value===cur))empFilt.value=cur;}
 try{const tmpl=await crGet('/shift-templates');if($('opsScheduleTemplate'))$('opsScheduleTemplate').innerHTML='<option value="">Custom times</option>'+(tmpl.templates||[]).filter(t=>t.active!==false).map(t=>`<option value="${esc(t.key)}" data-start="${esc(String(t.local_start||'').slice(0,5))}" data-end="${esc(String(t.local_end||'').slice(0,5))}" data-overnight="${t.overnight?1:0}">${esc(t.name)}</option>`).join('');}catch(_){/* optional until mig 031 */}
 const stationFilter=$('opsCalStationFilter')?.value||'';
 const catFilter=$('opsCalCategoryFilter')?.value||'';
 const empFilter=($('opsCalEmployeeFilter')?.value||'').toLowerCase();
 let entries=[];
 try{const cal=await api('/calendar','GET',null,{from,to});entries=cal.entries||[];}catch(e){message(e.message,true);}
 // Prefer Control Room schedule list when available (includes import provenance).
 try{const sched=await crGet('/schedule',{work_date_from:from,work_date_to:to,station_id:stationFilter||undefined});
 if(sched.assignments){entries=sched.assignments.map(a=>({id:a.id,service_date:String(a.work_date).slice(0,10),operator_email:a.operator_email,operator_name:a.operator_name,kind:a.role_context||'operator',source:a.source||'manual',station_id:a.station_id,starts_at:a.starts_at,ends_at:a.ends_at,shift_label:a.shift_label,scheduled_hours:a.scheduled_hours,status:a.status}));}
 }catch(_){/* fall back to ops calendar */}
 entries=entries.filter(a=>{
  if(stationFilter&&a.station_id!==stationFilter)return false;
  if(catFilter&&String(a.kind||a.role_context||'')!==catFilter)return false;
  if(empFilter&&String(a.operator_email||'').toLowerCase()!==empFilter&&!String(a.operator_name||'').toLowerCase().includes(empFilter))return false;
  if(a.status==='cancelled'||a.status==='superseded')return false;
  return true;
 });
 const stationName=id=>{const s=stations.find(x=>x.id===id);return s?s.name:id||'';};
 const byDate={};for(const a of entries){const d=String(a.service_date||a.work_date||'').slice(0,10);if(!d)continue;(byDate[d]=byDate[d]||[]).push(a);}
 const days=[];let cursor=new Date(from+'T12:00:00Z');const endD=new Date(to+'T12:00:00Z');
 while(cursor<=endD&&days.length<42){days.push(cursor.toISOString().slice(0,10));cursor=new Date(cursor.getTime()+86400000);}
 const isMonth=days.length>10;const grid=$('opsCalendarGrid');
 if(grid){grid.className='wos-cal-grid '+(isMonth?'wos-cal-month':'wos-cal-week');
  grid.innerHTML=days.map(d=>{const list=byDate[d]||[];const label=new Date(d+'T12:00:00Z').toLocaleDateString(undefined,{weekday:'short',month:'short',day:'numeric'});
   return `<div class="wos-cal-day" data-cal-day="${esc(d)}"><div class="wos-cal-day-head"><span>${esc(label)}</span><span>${list.length||''}</span></div>${list.length?list.map(a=>{const night=/night/i.test(a.shift_label||a.kind||'')||((a.starts_at||'').includes('T')&&Number(String(a.starts_at).slice(11,13))>=18);const overnight=a.starts_at&&a.ends_at&&String(a.ends_at).slice(0,10)!==String(a.starts_at).slice(0,10);const driver=/driver/i.test(a.role_context||a.kind||'');
    return `<button type="button" class="wos-cal-chip${night?' night':''}${driver?' driver':''}${overnight?' overnight':''}" data-assignment-id="${esc(a.id||'')}" title="${esc(a.operator_name||a.operator_email)}">${esc(a.operator_name||a.operator_email)} · ${esc(a.shift_label||a.kind||(night?'Night':'Day'))}${driver?' · Driver':''}</button>`;}).join(''):'<div class="wos-cal-empty">—</div>'}</div>`;}).join('')||'<p class="wos-cal-empty">No scheduled shifts.</p>';}
 if($('opsCalendarList'))$('opsCalendarList').innerHTML='';
 if($('opsSwapAssignment')){$('opsSwapAssignment').innerHTML='<option value="">Select your assignment</option>'+entries.filter(a=>a.id).map(a=>`<option value="${esc(a.id)}">${esc(a.service_date)} · ${esc(a.operator_name||a.operator_email)} · ${esc(a.kind||'')}</option>`).join('');}
 const swaps=await api('/swap-requests');
 $('opsSwaps').innerHTML=swaps.swaps.length?swaps.swaps.map(s=>`<div class="wos-ops-item"><strong>${esc(s.state)} · ${esc(s.work_date||'')}</strong>${esc(s.requested_by)} → ${esc(s.proposed_operator_email)} · ${esc(s.reason)}<div class="wos-ops-row">${s.state==='requested'?`<button data-swap-id="${esc(s.id)}" data-swap-action="accept" data-version="${s.version}">Accept</button><button data-swap-id="${esc(s.id)}" data-swap-action="decline" data-version="${s.version}">Decline</button>`:''}${s.state==='accepted'&&can('control_room_schedule_manage')?`<button data-swap-id="${esc(s.id)}" data-swap-action="approve" data-version="${s.version}">Approve</button><button data-swap-id="${esc(s.id)}" data-swap-action="reject" data-version="${s.version}">Reject</button>`:''}</div></div>`).join(''):'<p>No swap requests.</p>';message('Schedule loaded');}
 function fillStationSelects(stations){
  const opts='<option value="">Select station</option>'+stations.filter(s=>s.active!==false).map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  if($('opsSetupStationSelect'))$('opsSetupStationSelect').innerHTML=opts;
  if($('opsUnitStationSelect'))$('opsUnitStationSelect').innerHTML=opts;
 }
 async function loadSetupDirectory(){
  try{const d=await crGet('/directory',{limit:200});const emps=d.employees||[];
   const opt='<option value="">Select employee</option>'+emps.map(e=>`<option value="${esc(e.email)}">${esc(e.display_name||e.name||e.email)}</option>`).join('');
   if($('opsSetupRosterEmployee'))$('opsSetupRosterEmployee').innerHTML=opt;
   if($('opsPortalRoleEmployee'))$('opsPortalRoleEmployee').innerHTML=opt;
  }catch(_){/* directory optional */}
 }
 let mappingQueue=[];
 function renderFlags(flags){return (flags||[]).map(f=>`<span class="wos-cr-pill" title="${esc(f.message)}">${esc(f.severity)} · ${esc(f.code)}</span>`).join(' ');}
 async function searchMxLocations(){
  const q=$('opsMxLocSearch')?.value||'';const unmapped=$('opsMxLocUnmapped')?.checked?'true':'false';
  const locs=await mxApi('/locations','GET',null,{q:q||undefined,unmapped,limit:80});
  const rows=locs.locations||[];
  $('opsMxLocations').innerHTML=rows.length?rows.map(l=>`<div class="wos-ops-item"><div><strong>${esc(l.name)}</strong><div class="wos-ops-muted">${l.parent_mx_location_id?'Nested location':''}${l.mappings?.length?' · mapped':''}</div></div><button type="button" data-mx-loc="${esc(l.mx_location_id)}" data-mx-name="${esc(l.name)}">Select</button></div>`).join(''):'<p class="wos-ops-muted">No locations match.</p>';
  const filt=$('opsMxAssetLocFilter');
  if(filt){const cur=filt.value;const keep=new Map([['', 'All locations']]);rows.forEach(l=>keep.set(String(l.mx_location_id),l.name));if(cur&&!keep.has(cur))keep.set(cur,cur);filt.innerHTML=[...keep.entries()].map(([id,name])=>`<option value="${esc(id)}">${esc(name)}</option>`).join('');if(cur&&[...filt.options].some(o=>o.value===cur))filt.value=cur;}
 }
 async function searchMxAssets(){
  const q=$('opsMxAssetSearch')?.value||'';const loc=$('opsMxAssetLocFilter')?.value||undefined;
  const roots=$('opsMxAssetRootsOnly')?.checked?'true':'false';
  const unmapped=$('opsMxAssetUnmapped')?.checked?'true':'false';
  const assets=await mxApi('/assets','GET',null,{q:q||undefined,location_id:loc||undefined,roots_only:roots,unmapped,include_child_count:'true',limit:80});
  $('opsMxAssets').innerHTML=assets.assets?.length?assets.assets.map(a=>{const rev=a.review?.flags||[];const kids=a.child_count!=null?` · ${a.child_count} children`:'';
   return `<div class="wos-ops-item"><div><strong>${esc(a.name)}</strong><div class="wos-ops-muted">${a.parent_mx_asset_id?'Component':'Root candidate'}${kids}</div>${renderFlags(rev)}</div><div class="wos-ops-row"><button type="button" data-mx-asset="${esc(a.mx_asset_id)}" data-mx-name="${esc(a.name)}" data-mx-loc="${esc(a.mx_location_id||'')}" data-mx-children="${esc(a.child_count??'')}">Select</button><button type="button" data-mx-children-of="${esc(a.mx_asset_id)}">Children</button></div></div>`;}).join(''):'<p class="wos-ops-muted">No equipment matches. Approve a production unit before it appears in Control Room.</p>';
  if($('opsMxAssetChildren')){$('opsMxAssetChildren').hidden=true;$('opsMxAssetChildren').innerHTML='';}
 }
 async function showAssetChildren(parentId){
  const assets=await mxApi('/assets','GET',null,{parent_id:parentId,include_child_count:'true',limit:100});
  const panel=$('opsMxAssetChildren');if(!panel)return;panel.hidden=false;
  panel.innerHTML=`<p class="wos-ops-muted">Child equipment — not production units.</p>`+(assets.assets?.length?assets.assets.map(a=>`<div class="wos-ops-item"><strong>${esc(a.name)}</strong><div class="wos-ops-muted">Component</div>${renderFlags(a.review?.flags)}</div>`).join(''):'<p class="wos-ops-muted">No child assets.</p>');
 }
 async function loadApprovedMappings(stationId){
  const host=$('opsMxApprovedMappings');if(!host)return;
  if(!stationId){host.textContent='Select a station to review approved mappings.';return;}
  const r=await mxApi(`/stations/${stationId}/mappings`);
  const locs=(r.location_mappings||[]).map(m=>`<div class="wos-ops-item"><strong>${esc(m.mx_location_name||m.mx_location_id)}</strong> · ${esc(m.status)}</div>`).join('')||'<p class="wos-ops-muted">No approved locations.</p>';
  const units=(r.unit_mappings||[]).map(m=>`<div class="wos-ops-item"><strong>${esc(m.unit_name||m.unit_key||m.unit_id)}</strong> · ${esc(m.mx_asset_name||m.mx_asset_id)}${m.inherit_descendants?' · inherits equipment':''}</div>`).join('')||'<p class="wos-ops-muted">No approved production units yet.</p>';
  host.innerHTML=`${locs}${units}`;
 }
 async function reviewSelection(kind){
  const stationId=$('opsSetupStationSelect')?.value||undefined;
  const q=kind==='station'
    ?{kind:'station',mx_location_id:$('opsMxMapLocationId').value,station_id:stationId}
    :{kind:'unit',mx_asset_id:$('opsMxMapAssetId').value,station_id:stationId,mapping_role:$('opsMxMapUnitRole')?.value||'production_unit'};
  if(kind==='station'&&!q.mx_location_id)throw Error('Select a location first');
  if(kind==='unit'&&!q.mx_asset_id)throw Error('Select an asset first');
  const r=await mxApi('/mappings/review','GET',null,q);
  const flags=r.review?.flags||r.blocking_flags||[];
  const block=!(r.can_approve);
  $('opsMxReviewPanel').innerHTML=`<p><strong>Review ${esc(r.kind)}</strong> · ${esc(r.record?.name||'')}</p>
    <p class="wos-ops-muted">${r.auto_activate===false?'Suggestions never auto-approve. ':''}${r.creates_cr_units_for_children===false?'Children stay equipment. ':''}${r.child_count!=null?r.child_count+' direct children. ':''}${r.location_aligned===false?'Location not approved for station. ':''}${r.existing_mapping||r.existing_mappings?.length?'Existing mapping found — approve will reuse it. ':''}</p>
    <div>${renderFlags(flags)||'<span class="wos-ops-muted">No review flags.</span>'}</div>
    <p class="${block?'wos-ops-error':'wos-ops-muted'}">${block?'Blocking flags present — adjust selection before approval.':'Ready for administrator approval.'}</p>`;
  return r;
 }
 function renderMappingQueue(){
  const box=$('opsMxMappingQueue');const list=$('opsMxMappingQueueList');if(!box||!list)return;
  box.hidden=!mappingQueue.length;
  list.innerHTML=mappingQueue.map((item,i)=>`<div class="wos-ops-item"><strong>${esc(item.kind)}</strong> · ${esc(item.label)}<button type="button" data-queue-remove="${i}">Remove</button></div>`).join('');
 }
 async function loadSetupUnitsForStation(stationId){
  if(!stationId){if($('opsSetupUnitSelect'))$('opsSetupUnitSelect').innerHTML='<option value="">Create new unit</option>';return;}
  try{const u=await api('/units','GET',null,{station_id:stationId});const units=u.units||[];
   if($('opsSetupUnitSelect'))$('opsSetupUnitSelect').innerHTML='<option value="">Create new unit</option>'+units.map(x=>`<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
  }catch(_){if($('opsSetupUnitSelect'))$('opsSetupUnitSelect').innerHTML='<option value="">Create new unit</option>';}
  await loadApprovedMappings(stationId);
 }
 async function loadSetup(){const [status,stations,cats]=await Promise.all([api('/readiness'),api('/stations'),api('/categories')]);
 $('opsSetupReadiness').textContent=status.ready?'Ready':(status.blockers||[]).join(' • ')||'Configure stations.';
 $('opsStations').innerHTML=stations.stations.map(s=>`<div class="wos-ops-item"><strong>${esc(s.name)}</strong>${esc(s.key)} · ${s.active?'Active':'Inactive'} · ${s.active_units||0} units</div>`).join('')||'<p>Configure stations.</p>';
 fillStationSelects(stations.stations||[]);
 $('opsCategories').innerHTML=cats.categories.map(c=>`<span class="wos-ops-card" style="display:inline-block;padding:5px 8px;margin:4px">${esc(c.label)} ${c.active?'':'(inactive)'}</span>`).join('');
 const admin=can('admin')||can('hub_admin')||can('control_room_setup_manage');
 $('opsStationAdmin').hidden=!admin;if($('opsMxActions'))$('opsMxActions').hidden=!admin;
 try{const mx=await mxApi('/status');const c=mx.counts||{};const last=(mx.checkpoints||[]).find(x=>x.last_succeeded_at)?.last_succeeded_at;
 const st=$('opsMxStatus');
 if(st){st.className='wos-ops-sync-status';st.innerHTML=`<span class="wos-cr-pill">${mx.connection?.configured?'Connected':'Not configured'}</span><span class="wos-cr-pill">${esc(c.locations||0)} locations</span><span class="wos-cr-pill">${esc(c.assets||0)} assets</span>${last?`<span class="wos-cr-pill">Last sync ${esc(new Date(last).toLocaleString())}</span>`:''}${mx.connection?.periodic_sync_enabled?'':'<span class="wos-cr-pill">Periodic sync off</span>'}`;}
 if(admin){await searchMxLocations();await searchMxAssets();await loadSetupDirectory();}
 }catch(e){const st=$('opsMxStatus');if(st){st.className='wos-ops-sync-status';st.textContent='MaintainX unavailable: '+e.message;}}}
 async function runMxDiscover(){const r=await mxApi('/discover','POST');$('opsMxSummary').innerHTML=`<p>Preview: ${r.locations.count} locations / ${r.assets.count} assets${(r.analysis.warnings||[]).length?' · '+esc((r.analysis.warnings||[]).join('; ')):''}.</p>`;message('Inventory preview complete');}
 async function runMxSync(){const r=await mxApi('/sync','POST',{incremental:false});$('opsMxSummary').innerHTML=`<p>Synced ${r.locations?.records_seen??(r.locations?.skipped?'(locations skipped)':0)} locations and ${r.assets?.records_seen||0} assets.</p>`;await loadSetup();message('Inventory synced.');}
 async function runMxSyncAssets(){const r=await mxApi('/sync','POST',{incremental:false,assets_only:true});$('opsMxSummary').innerHTML=`<p>Assets retry: ${r.assets?.records_seen||0} records.</p>`;await loadSetup();message('Asset sync complete.');}
 async function runMxSuggestions(){const r=await mxApi('/suggestions');const target=$('opsMxSuggestionsResults');if(!target)return;target.innerHTML=`<h4>Suggested mappings</h4>`+(r.location_suggestions||[]).slice(0,30).map(s=>`<div class="wos-ops-item"><strong>${esc(s.name)}</strong> · ${esc(s.suggested_role)}<p class="wos-ops-muted">${esc(s.explanation)}</p><button type="button" data-mx-loc="${esc(s.mx_location_id)}" data-mx-name="${esc(s.name)}">Select</button></div>`).join('')||'<p>No suggestions</p>';message('Suggestions loaded');}
 async function loadSops(){const r=await api('/sops');$('opsSopList').innerHTML=r.sops.map(s=>`<div class="wos-ops-item"><strong>${esc(s.title)} · v${s.current_version}</strong>${esc(s.category)} · ${esc(s.status)}<p>${esc(s.body_text||'Draft; not published')}</p>${s.status==='published'&&!s.acknowledged?`<button class="wos-ops-action" data-sop-ack="${esc(s.id)}">Acknowledge version ${s.current_version}</button>`:''}${s.status==='draft'&&can('control_room_supervisor')?`<button class="wos-ops-action" data-sop-publish="${esc(s.id)}">Publish</button>`:''}${s.acknowledged?'Acknowledged':''}</div>`).join('')||'<p>No approved SOPs to display.</p>';
 $('opsSopAuthor').hidden=!can('control_room_supervisor');}
 function init(){if(!document.getElementById('hubPageOperations'))return;
 if(!started){started=true;
 const now=new Date();$('opsFrom').value=now.toISOString().slice(0,10);const end=new Date(now.getTime()+7*86400000);$('opsTo').value=end.toISOString().slice(0,10);
 document.querySelectorAll('[data-ops-tab]').forEach(x=>x.addEventListener('click',()=>tab(x.dataset.opsTab)));document.querySelectorAll('[data-ops-jump]').forEach(x=>x.addEventListener('click',()=>tab(x.dataset.opsJump)));
 $('opsRefresh').onclick=()=>tab(document.querySelector('[data-ops-tab].is-active')?.dataset.opsTab||'overview');
 $('opsCalendarLoad').onclick=()=>safely(loadCalendar);
 const shiftDays=(d,n)=>{const x=new Date(d+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10);};
 $('opsCalToday')?.addEventListener('click',()=>{const t=new Date().toISOString().slice(0,10);$('opsFrom').value=t;$('opsTo').value=shiftDays(t,6);safely(loadCalendar);});
 $('opsCalPrev')?.addEventListener('click',()=>{$('opsFrom').value=shiftDays($('opsFrom').value,-7);$('opsTo').value=shiftDays($('opsTo').value,-7);safely(loadCalendar);});
 $('opsCalNext')?.addEventListener('click',()=>{$('opsFrom').value=shiftDays($('opsFrom').value,7);$('opsTo').value=shiftDays($('opsTo').value,7);safely(loadCalendar);});
 $('opsCalViewWeek')?.addEventListener('click',()=>{$('opsTo').value=shiftDays($('opsFrom').value,6);safely(loadCalendar);});
 $('opsCalViewMonth')?.addEventListener('click',()=>{$('opsTo').value=shiftDays($('opsFrom').value,27);safely(loadCalendar);});
 $('opsScheduleTemplate')?.addEventListener('change',()=>{const o=$('opsScheduleTemplate').selectedOptions[0];if(!o||!o.value)return;const day=$('opsScheduleDate').value;if(!day)return;const s=o.dataset.start,e=o.dataset.end;if(s)$('opsScheduleStarts').value=`${day}T${s}`;if(e){let endDay=day;if(o.dataset.overnight==='1')endDay=shiftDays(day,1);$('opsScheduleEnds').value=`${endDay}T${e}`;}});
 $('opsScheduleForm').onsubmit=e=>{e.preventDefault();safely(async()=>{const a=$('opsScheduleStarts').value,b=$('opsScheduleEnds').value;if(!a||!b)throw Error('Select shift start and end');const email=$('opsScheduleEmployee')?.value||$('opsScheduleEmail')?.value;if(!email)throw Error('Select employee');await w.HubControlRoomUnified.api('/schedule','POST',{station_id:$('opsScheduleStation').value,operator_email:email,role_context:$('opsScheduleRole').value,work_date:$('opsScheduleDate').value,starts_at:new Date(a).toISOString(),ends_at:new Date(b).toISOString()});await loadCalendar();message('Assignment saved');});};
 $('opsSwapForm').onsubmit=e=>{e.preventDefault();safely(async()=>{await api('/swap-requests','POST',{assignment_id:$('opsSwapAssignment').value,proposed_operator_email:$('opsSwapEmployee')?.value||$('opsSwapEmail')?.value,reason:$('opsSwapReason').value});await loadCalendar();message('Swap request submitted');});};
 $('opsScheduleHoursBtn')?.addEventListener('click',()=>safely(async()=>{const panel=$('opsScheduleHoursPanel');panel.hidden=false;const r=await crGet('/schedule-hours',{from:$('opsFrom').value,to:$('opsTo').value,station_id:$('opsCalStationFilter')?.value||undefined});$('opsScheduleHoursOut').textContent=JSON.stringify({disclaimer:r.disclaimer,by_employee:r.by_employee,by_category:r.by_category,by_station:r.by_station},null,2);}));
 $('opsSwaps').onclick=e=>{const b=e.target.closest('button[data-swap-id]');if(!b)return;safely(async()=>{await api(`/swap-requests/${b.dataset.swapId}/${b.dataset.swapAction}`,'POST',{expected_version:Number(b.dataset.version)});await loadCalendar();});};
 $('opsHandoverUpload').onsubmit=e=>{e.preventDefault();safely(async()=>{
 const id=$('opsHandoverId').value.trim(),file=$('opsHandoverFile').files[0];if(!id)throw Error('Select a handover from Station Handovers first');if(!file)throw Error('Select a document');
 if(file.size>3*1024*1024)throw Error('Upload limit is 3 MB for this browser form');
 const raw=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result));r.onerror=()=>reject(Error('Cannot read selected document'));r.readAsDataURL(file);});
 const media_type=file.type|| (file.name.toLowerCase().endsWith('.pdf')?'application/pdf':'');
 const result=await api('/handovers/'+encodeURIComponent(id)+'/attachments','POST',{filename:file.name,media_type,data_base64:raw.split(',')[1]});
 $('opsHandoverUploadStatus').textContent='Uploaded '+result.attachment.filename+' · scan '+result.attachment.scan_status;
 message('Attachment uploaded. Download stays blocked until scanning completes.');});};
 $('opsMxDiscover')?.addEventListener('click',()=>safely(runMxDiscover));
 $('opsMxSync')?.addEventListener('click',()=>safely(runMxSync));
 $('opsMxSyncAssets')?.addEventListener('click',()=>safely(runMxSyncAssets));
 $('opsMxLoadSuggestions')?.addEventListener('click',()=>safely(runMxSuggestions));
 $('opsMxLocSearchBtn')?.addEventListener('click',()=>safely(searchMxLocations));
 $('opsMxAssetSearchBtn')?.addEventListener('click',()=>safely(searchMxAssets));
 $('opsSetupCreateStationToggle')?.addEventListener('click',()=>{const f=$('opsStationForm');if(f)f.hidden=!f.hidden;});
 $('opsSetupStationSelect')?.addEventListener('change',()=>{const id=$('opsSetupStationSelect').value;$('opsMxMapStationId').value=id||'';$('opsMxMapUnitStation').value=id||'';$('opsUnitStation').value=id||'';if($('opsUnitStationSelect'))$('opsUnitStationSelect').value=id||'';safely(()=>loadSetupUnitsForStation(id));});
 $('opsUnitStationSelect')?.addEventListener('change',()=>{$('opsUnitStation').value=$('opsUnitStationSelect').value||'';});
 $('opsSetupUnitSelect')?.addEventListener('change',()=>{$('opsMxMapUnitId').value=$('opsSetupUnitSelect').value||'';});
 $('opsMxLocations')?.addEventListener('click',e=>{const b=e.target.closest('[data-mx-loc]');if(!b)return;$('opsMxMapLocationId').value=b.dataset.mxLoc;if($('opsMxMapLocationLabel'))$('opsMxMapLocationLabel').value=b.dataset.mxName||b.dataset.mxLoc;if(!$('opsMxMapStationName').value)$('opsMxMapStationName').value=b.dataset.mxName||'';if(!$('opsMxMapStationKey').value)$('opsMxMapStationKey').value=String(b.dataset.mxName||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80);const filt=$('opsMxAssetLocFilter');if(filt){if(![...filt.options].some(o=>o.value===b.dataset.mxLoc)){const opt=document.createElement('option');opt.value=b.dataset.mxLoc;opt.textContent=b.dataset.mxName||b.dataset.mxLoc;filt.appendChild(opt);}filt.value=b.dataset.mxLoc;}safely(searchMxAssets);});
 $('opsMxAssetLocFilter')?.addEventListener('change',()=>safely(searchMxAssets));
 $('opsMxAssets')?.addEventListener('click',e=>{
  const kids=e.target.closest('[data-mx-children-of]');if(kids){safely(()=>showAssetChildren(kids.dataset.mxChildrenOf));return;}
  const b=e.target.closest('[data-mx-asset]');if(!b)return;$('opsMxMapAssetId').value=b.dataset.mxAsset;if($('opsMxMapAssetLabel'))$('opsMxMapAssetLabel').value=b.dataset.mxName||b.dataset.mxAsset;if(!$('opsMxMapUnitName').value)$('opsMxMapUnitName').value=b.dataset.mxName||'';if(!$('opsMxMapUnitKey').value)$('opsMxMapUnitKey').value=String(b.dataset.mxName||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80);safely(()=>reviewSelection('unit'));
 });
 $('opsMxSuggestionsResults')?.addEventListener('click',e=>{const b=e.target.closest('[data-mx-loc]');if(!b)return;$('opsMxMapLocationId').value=b.dataset.mxLoc;if($('opsMxMapLocationLabel'))$('opsMxMapLocationLabel').value=b.dataset.mxName||'';$('opsMxMapStationName').value=b.dataset.mxName||'';$('opsMxMapStationKey').value=String(b.dataset.mxName||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80);});
 $('opsMxReviewLocationBtn')?.addEventListener('click',()=>safely(()=>reviewSelection('station')));
 $('opsMxReviewAssetBtn')?.addEventListener('click',()=>safely(()=>reviewSelection('unit')));
 $('opsMxMapStationForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{
  const review=await reviewSelection('station');if(!review.can_approve)throw Error('Resolve blocking review flags before approval');
  const body={mx_location_id:$('opsMxMapLocationId').value,station_id:$('opsSetupStationSelect')?.value||$('opsMxMapStationId').value||undefined,classification_source:'manual'};
  if(!body.mx_location_id)throw Error('Select a MaintainX location');
  if(!body.station_id){if(!$('opsMxMapStationKey').value||!$('opsMxMapStationName').value)throw Error('Select a station or enter a new station name and key');body.create_station={key:$('opsMxMapStationKey').value,name:$('opsMxMapStationName').value,reuse_if_exists:true};}
  await mxApi('/mappings/stations','POST',body);await loadSetup();if(w.HubControlRoomUnified?.refresh)await w.HubControlRoomUnified.refresh();message('Location mapped.');});});
 async function previewMxDescendants(){
  const assetId=$('opsMxMapAssetId')?.value?.trim();if(!assetId)throw Error('Select a production unit asset first');
  const stationId=$('opsSetupStationSelect')?.value||$('opsMxMapUnitStation')?.value||undefined;
  const r=await mxApi('/mappings/units/descendant-preview','GET',null,{mx_asset_id:assetId,station_id:stationId});
  const c=r.counts||{};const list=(r.assets||[]).filter(a=>a.access_source==='inherited').slice(0,40);
  const skipped=(r.skipped_assets||[]).slice(0,15);
  $('opsMxDescendantPreview').innerHTML=`<p><strong>${esc(r.root?.name||assetId)}</strong> · ${c.accessible||0} accessible (${c.inherited||0} inherited)</p><p class="wos-ops-muted">Components are not created as separate WOS units.</p>`+(list.length?`<div>${list.map(a=>`<div class="wos-ops-item">${esc(a.name)} · depth ${a.depth}</div>`).join('')}${c.inherited>40?`<p class="wos-ops-muted">Showing 40 of ${c.inherited}.</p>`:''}</div>`:'<p>No inherited equipment under this parent.</p>')+(skipped.length?`<p class="wos-ops-muted">Skipped: ${skipped.map(s=>esc(s.name||s.mx_asset_id)+' ('+esc(s.reason)+')').join('; ')}</p>`:'');
  message('Equipment preview ready');
 }
 $('opsMxPreviewDescendants')?.addEventListener('click',()=>safely(previewMxDescendants));
 $('opsMxQueueUnitBtn')?.addEventListener('click',()=>safely(async()=>{
  const review=await reviewSelection('unit');if(!review.can_approve)throw Error('Cannot queue a blocked mapping');
  const stationId=$('opsSetupStationSelect')?.value;if(!stationId)throw Error('Select a station');
  const unitId=$('opsSetupUnitSelect')?.value||undefined;
  const item={kind:'unit',label:$('opsMxMapAssetLabel')?.value||$('opsMxMapAssetId').value,mx_asset_id:$('opsMxMapAssetId').value,station_id:stationId,unit_id:unitId||undefined,mapping_role:$('opsMxMapUnitRole')?.value||'production_unit',inherit_descendants:true,allow_unmatched_location:!!$('opsMxAllowUnmatchedLoc')?.checked};
  if(!item.unit_id)item.create_unit={station_id:stationId,key:$('opsMxMapUnitKey').value,name:$('opsMxMapUnitName').value,reuse_if_exists:true};
  if(mappingQueue.some(x=>x.mx_asset_id===item.mx_asset_id))throw Error('Asset already in queue');
  mappingQueue.push(item);renderMappingQueue();message('Added to review queue');
 }));
 $('opsMxMappingQueueList')?.addEventListener('click',e=>{const b=e.target.closest('[data-queue-remove]');if(!b)return;mappingQueue.splice(Number(b.dataset.queueRemove),1);renderMappingQueue();});
 $('opsMxClearQueueBtn')?.addEventListener('click',()=>{mappingQueue=[];renderMappingQueue();if($('opsMxBatchResults'))$('opsMxBatchResults').textContent='';});
 $('opsMxApproveQueueBtn')?.addEventListener('click',()=>safely(async()=>{
  if(!mappingQueue.length)throw Error('Queue is empty');
  const result=await mxApi('/mappings/batch','POST',{items:mappingQueue});
  $('opsMxBatchResults').innerHTML=`<p><strong>${result.ok?'All succeeded':'Partial/failed batch'}</strong> · ${result.succeeded} ok · ${result.failed} failed</p>`+(result.results||[]).map(r=>`<div class="wos-ops-item">${r.ok?'OK':'FAIL'} #${r.index+1} ${esc(r.kind)} ${esc(r.error?.message||r.result?.mapping?.mx_asset_id||'')}</div>`).join('');
  if(result.ok){mappingQueue=[];renderMappingQueue();}
  await loadSetup();if(w.HubControlRoomUnified?.refresh)await w.HubControlRoomUnified.refresh();
  message(result.ok?'Queued mappings approved.':'Batch finished with failures — review results.');
 }));
 $('opsMxMapUnitForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{
  const review=await reviewSelection('unit');if(!review.can_approve)throw Error('Resolve blocking review flags before approval');
  const stationId=$('opsSetupStationSelect')?.value||$('opsMxMapUnitStation').value;
  const unitId=$('opsSetupUnitSelect')?.value||$('opsMxMapUnitId').value||undefined;
  const body={mx_asset_id:$('opsMxMapAssetId').value,unit_id:unitId||undefined,station_id:stationId||undefined,mapping_role:$('opsMxMapUnitRole')?.value||'production_unit',inherit_descendants:($('opsMxMapUnitRole')?.value||'production_unit')==='production_unit',classification_source:'manual',allow_unmatched_location:!!$('opsMxAllowUnmatchedLoc')?.checked};
  if(!body.mx_asset_id)throw Error('Select a MaintainX asset');
  if(!body.unit_id){if(!stationId)throw Error('Select a station');body.create_unit={station_id:stationId,key:$('opsMxMapUnitKey').value,name:$('opsMxMapUnitName').value,reuse_if_exists:true};if(!body.create_unit.key||!body.create_unit.name)throw Error('Enter unit key and name');}
  const result=await mxApi('/mappings/units','POST',body);await loadSetup();if(w.HubControlRoomUnified?.refresh)await w.HubControlRoomUnified.refresh();
  const preview=result.descendant_preview;if(preview&&$('opsMxDescendantPreview')){const c=preview.counts||{};$('opsMxDescendantPreview').innerHTML=`<p>${result.reused?'Already mapped — reused.':'Approved.'} ${c.accessible||0} accessible (${c.inherited||0} inherited).</p>`;}
  message((result.reused?'Mapping reused':'Unit mapped')+(preview?.counts?.inherited?` · ${preview.counts.inherited} equipment inherited`:'')+'.');
 });});
 $('opsStationForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{await api('/stations','POST',{key:$('opsStationKey').value,name:$('opsStationName').value});await loadSetup();message('Station saved.');});});
 $('opsSetupRosterForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{
  const stationId=$('opsSetupStationSelect')?.value;if(!stationId)throw Error('Select a station');
  await w.HubControlRoomUnified.api('/roster','POST',{station_id:stationId,employee_email:$('opsSetupRosterEmployee').value,roster_role:$('opsSetupRosterRole').value});
  message('Roster updated.');});});
 $('opsPortalRoleForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{
 const target=String($('opsPortalRoleEmployee')?.value||$('opsPortalRoleEmail').value||'').trim().toLowerCase();
 if($('opsPortalRoleEmail'))$('opsPortalRoleEmail').value=target;
 const u=new URL('api/maintainx',location.href);u.searchParams.set('path','/users/'+encodeURIComponent(target)+'/portal-role');
 const resp=await fetch(u,{method:'PUT',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({role_id:$('opsPortalRoleName').value})});
 const out=await resp.json().catch(()=>({error:'Unexpected response'}));if(!resp.ok)throw Error(out.error||'Portal role update denied');
 message('Portal role applied.');});});
 $('opsUnitForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{const sid=$('opsUnitStationSelect')?.value||$('opsUnitStation').value;await api('/units','POST',{station_id:sid,key:$('opsUnitKey').value,name:$('opsUnitName').value});await loadSetup();message('Unit saved.');});});
 $('opsSopForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{await api('/sops','POST',{title:$('opsSopTitle').value,body_text:$('opsSopBody').value});await loadSops();message('SOP draft saved.');});});
 $('opsSopList')?.addEventListener('click',e=>{const a=e.target.closest('button[data-sop-ack]'),b=e.target.closest('button[data-sop-publish]');if(!a&&!b)return;
 safely(async()=>{await api(`/sops/${(a||b).dataset[a?'sopAck':'sopPublish']}/${a?'ack':'publish'}`,'POST');await loadSops();message('SOP updated.');});});
 $('opsCalendarGrid')?.addEventListener('click',e=>{
  const chip=e.target.closest('[data-assignment-id]');const day=e.target.closest('[data-cal-day]');
  if(chip&&chip.dataset.assignmentId){const modal=$('opsAssignmentModal');const body=$('opsAssignmentModalBody');if(modal&&body){body.innerHTML=`<p>Assignment ${esc(chip.dataset.assignmentId)}</p><p class="wos-ops-muted">${esc(chip.textContent)}</p><p class="wos-ops-muted">Use New assignment or Import Schedule to make changes. Shift swaps use the form below.</p>`;if($('opsSwapAssignment'))$('opsSwapAssignment').value=chip.dataset.assignmentId;modal.hidden=false;}return;}
  if(day&&$('opsScheduleEditor')&&!$('opsScheduleEditor').hidden){$('opsScheduleDate').value=day.dataset.calDay;$('opsScheduleDate').focus();}
 });
 $('opsAssignmentModalClose')?.addEventListener('click',()=>{if($('opsAssignmentModal'))$('opsAssignmentModal').hidden=true;});
 $('opsExportScheduleBtn')?.addEventListener('click',()=>safely(async()=>{const r=await crGet('/schedule-export',{from:$('opsFrom').value,to:$('opsTo').value,format:'xlsx',station_id:$('opsCalStationFilter')?.value||undefined});const bytes=Uint8Array.from(atob(r.data_base64),c=>c.charCodeAt(0));const url=URL.createObjectURL(new Blob([bytes],{type:r.media_type}));const a=document.createElement('a');a.href=url;a.download=r.filename;document.body.append(a);a.click();a.remove();URL.revokeObjectURL(url);message('Schedule exported.');}));
 }

 const list=w.RbacClient?.getPermissions?.();perms=Array.isArray(list)?list:(w.HubUI?.getPermissions?.()||[]);
 $('opsHandoverUploader').hidden=!can('control_room_handover');
 tab('overview');}
 w.HubUnifiedOperations={init,api,tab};
})(window);
