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
 $('opsBlockers').innerHTML=status.blockers?.length?status.blockers.map(x=>`<div class="wos-ops-issue">${esc(x)}</div>`).join(''):'<p>All configured module prerequisites reported ready.</p>';
 $('opsTaskFeed').innerHTML=tasks.tasks.length?tasks.tasks.slice(0,20).map(t=>`<div class="wos-ops-item"><strong>${esc(t.title)}</strong>${esc(t.source)} · ${esc(t.status)} · ${esc(t.assignee_email||'Unassigned')} · ${esc(t.due_at||'No due date')}</div>`).join(''):'<p class="wos-ops-muted">No assigned tasks. An empty queue is different from a missing database.</p>';
 message(status.ready?'Operations data loaded':`Configuration required: ${(status.blockers||[]).length} blockers`);}
 async function loadCalendar(){if(can('control_room_schedule_manage')){const editor=$('opsScheduleEditor');editor.hidden=false;try{const stations=await api('/stations');$('opsScheduleStation').innerHTML=stations.stations.filter(s=>s.active).map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');}catch(e){message(e.message,true);}}else $('opsScheduleEditor').hidden=true;const from=$('opsFrom').value,to=$('opsTo').value;const [cal,swaps]=await Promise.all([api('/calendar','GET',null,{from,to}),api('/swap-requests')]);
 $('opsCalendarList').innerHTML=cal.entries.length?cal.entries.map(a=>`<div class="wos-ops-item"><strong>${esc(a.service_date)} · ${esc(a.operator_email)}</strong>${esc(a.kind)} · ${esc(a.source)}${a.station_id?' · station '+esc(a.station_id):''}${a.id?' · assignment '+esc(a.id):''}</div>`).join(''):'<p>No authorized assignments in this window.</p>';
 $('opsSwaps').innerHTML=swaps.swaps.length?swaps.swaps.map(s=>`<div class="wos-ops-item"><strong>${esc(s.state)} · ${esc(s.work_date||'')}</strong>${esc(s.requested_by)} → ${esc(s.proposed_operator_email)} · ${esc(s.reason)}<div class="wos-ops-row">${s.state==='requested'?`<button data-swap-id="${esc(s.id)}" data-swap-action="accept" data-version="${s.version}">Accept</button><button data-swap-id="${esc(s.id)}" data-swap-action="decline" data-version="${s.version}">Decline</button>`:''}${s.state==='accepted'&&can('control_room_schedule_manage')?`<button data-swap-id="${esc(s.id)}" data-swap-action="approve" data-version="${s.version}">Approve</button><button data-swap-id="${esc(s.id)}" data-swap-action="reject" data-version="${s.version}">Reject</button>`:''}</div></div>`).join(''):'<p>No swap requests.</p>';message('Calendar loaded');}
 async function loadSetup(){const [status,stations,cats]=await Promise.all([api('/readiness'),api('/stations'),api('/categories')]);
 $('opsSetupReadiness').textContent=status.ready?'All prerequisites satisfied':(status.blockers||[]).join(' • ');
 $('opsStations').innerHTML=stations.stations.map(s=>`<div class="wos-ops-item">${esc(s.name)} · ${esc(s.key)} · ${s.active?'Active':'Inactive'} · ${s.active_units} active units · id ${esc(s.id)}</div>`).join('')||'<p>No real production stations configured.</p>';
 $('opsCategories').innerHTML=cats.categories.map(c=>`<span class="wos-ops-card" style="display:inline-block;padding:5px 8px;margin:4px">${esc(c.label)} ${c.active?'':'(inactive)'}</span>`).join('');
 const admin=can('admin')||can('hub_admin')||can('control_room_setup_manage');
 $('opsStationAdmin').hidden=!admin;if($('opsMxActions'))$('opsMxActions').hidden=!admin;
 try{const mx=await mxApi('/status');const c=mx.counts||{};const last=(mx.checkpoints||[]).map(x=>`${x.resource_type}: ${x.last_succeeded_at||'never'}${x.stale?' (stale)':''}`).join(' · ');
 $('opsMxStatus').textContent=`MaintainX ${mx.connection?.configured?'configured':'not configured'} · org ${esc(mx.connection?.org_scope||'—')} · locations ${c.locations||0} · assets ${c.assets||0}${last?' · last sync '+last:''}`;
 if(admin){const locs=await mxApi('/locations','GET',null,{unmapped:'true',limit:40});
 $('opsMxLocations').innerHTML=locs.locations?.length?locs.locations.map(l=>`<div class="wos-ops-item"><strong>${esc(l.name)}</strong> · MX ${esc(l.mx_location_id)}${l.parent_mx_location_id?' · parent '+esc(l.parent_mx_location_id):''}<button type="button" data-mx-loc="${esc(l.mx_location_id)}" data-mx-name="${esc(l.name)}">Use for mapping</button></div>`).join(''):'<p class="wos-ops-muted">No unmapped mirrored locations yet. Run discovery/sync first.</p>';}
 }catch(e){$('opsMxStatus').textContent='MaintainX inventory status unavailable: '+e.message;}}
 async function runMxDiscover(){const r=await mxApi('/discover','POST');$('opsMxSummary').innerHTML=`<p>Discovery complete (read-only): ${r.locations.count} locations / ${r.assets.count} assets across ${r.locations.pages}+${r.assets.pages} pages. Warnings: ${(r.analysis.warnings||[]).join('; ')||'none'}.</p>`;message('MaintainX discovery completed without writing to PostgreSQL');}
 async function runMxSync(){const r=await mxApi('/sync','POST',{incremental:false});$('opsMxSummary').innerHTML=`<p>Sync stored ${r.locations.records_seen} locations and ${r.assets.records_seen} assets.</p>`;await loadSetup();message('MaintainX inventory synchronized into WOS mirror tables');}
 async function runMxSuggestions(){const r=await mxApi('/suggestions');const target=$('opsMxSuggestionsResults')||$('opsMxSuggestions');if(!target)return;target.innerHTML=`<h4>Suggested mappings — review before approval</h4>`+(r.location_suggestions||[]).slice(0,30).map(s=>`<div class="wos-ops-item"><strong>${esc(s.name)}</strong> · ${esc(s.suggested_role)} · confidence ${s.confidence}<p class="wos-ops-muted">${esc(s.explanation)}</p><button type="button" data-mx-loc="${esc(s.mx_location_id)}" data-mx-name="${esc(s.name)}">Map location</button></div>`).join('')||'<p>No unmapped locations</p>';message('Suggestions loaded — none are activated automatically');}
 async function loadSops(){const r=await api('/sops');$('opsSopList').innerHTML=r.sops.map(s=>`<div class="wos-ops-item"><strong>${esc(s.title)} · v${s.current_version}</strong>${esc(s.category)} · ${esc(s.status)}<p>${esc(s.body_text||'Draft; not published')}</p>${s.status==='published'&&!s.acknowledged?`<button class="wos-ops-action" data-sop-ack="${esc(s.id)}">Acknowledge version ${s.current_version}</button>`:''}${s.status==='draft'&&can('control_room_supervisor')?`<button class="wos-ops-action" data-sop-publish="${esc(s.id)}">Publish</button>`:''}${s.acknowledged?'Acknowledged':''}</div>`).join('')||'<p>No approved SOPs to display.</p>';
 $('opsSopAuthor').hidden=!can('control_room_supervisor');}
 async function evaluateRisk(){const days=$('opsRiskDays').value,age=$('opsRiskAge').value;const result=await api('/decisions/risk','POST',{days_until_empty:days===''?null:Number(days),measurement_age_days:age===''?null:Number(age)});
 $('opsDecisionResult').textContent=`${result.band.toUpperCase()} · ${result.explanation} · ${result.engine} · ${result.ruleset_version}${result.fallback_from?' (fallback from KIE)':''}`;message('Decision saved with audit evidence');}
 async function evaluateLog(){const uuid=$('opsLogId').value.trim();const result=await api('/decisions/recurring-log/'+encodeURIComponent(uuid),'POST');
 $('opsDecisionResult').textContent=`${result.explanation} Evidence: ${result.matches.map(x=>`${x.id} (similarity ${x.score})`).join(', ')||'None'}`;message('Recurrence assessment stored with source references');}
 function init(){if(!document.getElementById('hubPageOperations'))return;
 if(!started){started=true;
 const now=new Date();$('opsFrom').value=now.toISOString().slice(0,10);const end=new Date(now.getTime()+7*86400000);$('opsTo').value=end.toISOString().slice(0,10);
 document.querySelectorAll('[data-ops-tab]').forEach(x=>x.addEventListener('click',()=>tab(x.dataset.opsTab)));document.querySelectorAll('[data-ops-jump]').forEach(x=>x.addEventListener('click',()=>tab(x.dataset.opsJump)));
 $('opsRefresh').onclick=()=>tab(document.querySelector('[data-ops-tab].is-active')?.dataset.opsTab||'overview');
 $('opsCalendarLoad').onclick=()=>safely(loadCalendar);
 $('opsScheduleForm').onsubmit=e=>{e.preventDefault();safely(async()=>{const a=$('opsScheduleStarts').value,b=$('opsScheduleEnds').value;if(!a||!b)throw Error('Select shift start and end');await w.HubControlRoomUnified.api('/schedule','POST',{station_id:$('opsScheduleStation').value,operator_email:$('opsScheduleEmail').value,role_context:$('opsScheduleRole').value,work_date:$('opsScheduleDate').value,starts_at:new Date(a).toISOString(),ends_at:new Date(b).toISOString()});await loadCalendar();message('Saved authoritative Control Room assignment. Logistics will tag any scheduled driver for that date.');});};
 $('opsSwapForm').onsubmit=e=>{e.preventDefault();safely(async()=>{await api('/swap-requests','POST',{assignment_id:$('opsSwapAssignment').value,proposed_operator_email:$('opsSwapEmail').value,reason:$('opsSwapReason').value});await loadCalendar();message('Swap request submitted for recipient acceptance');});};
 $('opsSwaps').onclick=e=>{const b=e.target.closest('button[data-swap-id]');if(!b)return;safely(async()=>{await api(`/swap-requests/${b.dataset.swapId}/${b.dataset.swapAction}`,'POST',{expected_version:Number(b.dataset.version)});await loadCalendar();});};
 $('opsHandoverUpload').onsubmit=e=>{e.preventDefault();safely(async()=>{
 const id=$('opsHandoverId').value.trim(),file=$('opsHandoverFile').files[0];if(!file)throw Error('Select a handover document');
 if(file.size>3*1024*1024)throw Error('Browser upload limit is 3 MB; scan and chunked S3 flow needed for larger documents');
 const raw=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result));r.onerror=()=>reject(Error('Cannot read selected document'));r.readAsDataURL(file);});
 const media_type=file.type|| (file.name.toLowerCase().endsWith('.pdf')?'application/pdf':'');
 const result=await api('/handovers/'+encodeURIComponent(id)+'/attachments','POST',{filename:file.name,media_type,data_base64:raw.split(',')[1]});
 $('opsHandoverUploadStatus').textContent='Uploaded '+result.attachment.filename+' · antivirus status: '+result.attachment.scan_status+' · hash '+result.attachment.sha256;
 message('Attachment uploaded to private storage. Download remains blocked pending security scanning.');});};
 $('opsMxDiscover')?.addEventListener('click',()=>safely(runMxDiscover));
 $('opsMxSync')?.addEventListener('click',()=>safely(runMxSync));
 $('opsMxLoadSuggestions')?.addEventListener('click',()=>safely(runMxSuggestions));
 $('opsMxLocations')?.addEventListener('click',e=>{const b=e.target.closest('[data-mx-loc]');if(!b)return;$('opsMxMapLocationId').value=b.dataset.mxLoc;if(!$('opsMxMapStationName').value)$('opsMxMapStationName').value=b.dataset.mxName||'';if(!$('opsMxMapStationKey').value)$('opsMxMapStationKey').value=String(b.dataset.mxName||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80);});
 $('opsMxSuggestionsResults')?.addEventListener('click',e=>{const b=e.target.closest('[data-mx-loc]');if(!b)return;$('opsMxMapLocationId').value=b.dataset.mxLoc;$('opsMxMapStationName').value=b.dataset.mxName||'';$('opsMxMapStationKey').value=String(b.dataset.mxName||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,80);});
 $('opsMxMapStationForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{
  const body={mx_location_id:$('opsMxMapLocationId').value,station_id:$('opsMxMapStationId').value||undefined,classification_source:'manual'};
  if(!body.station_id)body.create_station={key:$('opsMxMapStationKey').value,name:$('opsMxMapStationName').value};
  await mxApi('/mappings/stations','POST',body);await loadSetup();message('Station mapping approved');});});
 $('opsMxMapUnitForm')?.addEventListener('submit',e=>{e.preventDefault();safely(async()=>{
  const body={mx_asset_id:$('opsMxMapAssetId').value,unit_id:$('opsMxMapUnitId').value||undefined,classification_source:'manual'};
  if(!body.unit_id)body.create_unit={station_id:$('opsMxMapUnitStation').value,key:$('opsMxMapUnitKey').value,name:$('opsMxMapUnitName').value};
  await mxApi('/mappings/units','POST',body);await loadSetup();message('Unit mapping approved');});});
 $('opsStationForm').onsubmit=e=>{e.preventDefault();safely(async()=>{await api('/stations','POST',{key:$('opsStationKey').value,name:$('opsStationName').value});await loadSetup();message('Station saved from real operations configuration');});};
 $('opsPortalRoleForm').onsubmit=e=>{e.preventDefault();safely(async()=>{
 const target=String($('opsPortalRoleEmail').value||'').trim().toLowerCase();
 const u=new URL('api/maintainx',location.href);u.searchParams.set('path','/users/'+encodeURIComponent(target)+'/portal-role');
 const resp=await fetch(u,{method:'PUT',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({role_id:$('opsPortalRoleName').value})});
 const out=await resp.json().catch(()=>({error:'Unexpected response'}));if(!resp.ok)throw Error(out.error||'Portal role update denied');
 message('Approved portal role linked. Employee permissions refresh on the next API request.');});};
 $('opsUnitForm').onsubmit=e=>{e.preventDefault();safely(async()=>{await api('/units','POST',{station_id:$('opsUnitStation').value,key:$('opsUnitKey').value,name:$('opsUnitName').value});await loadSetup();message('Unit configured');});};
 $('opsSopForm').onsubmit=e=>{e.preventDefault();safely(async()=>{await api('/sops','POST',{title:$('opsSopTitle').value,body_text:$('opsSopBody').value});await loadSops();message('SOP draft saved; supervisor must publish');});};
 $('opsSopList').onclick=e=>{const a=e.target.closest('button[data-sop-ack]'),b=e.target.closest('button[data-sop-publish]');if(!a&&!b)return;
 safely(async()=>{await api(`/sops/${(a||b).dataset[a?'sopAck':'sopPublish']}/${a?'ack':'publish'}`,'POST');await loadSops();message('SOP action recorded');});};
 $('opsRiskEvaluate').onclick=()=>safely(evaluateRisk);$('opsLogEvaluate').onclick=()=>safely(evaluateLog);
 }
 const list=w.RbacClient?.getPermissions?.();perms=Array.isArray(list)?list:(w.HubUI?.getPermissions?.()||[]);
 $('opsHandoverUploader').hidden=!can('control_room_handover');
 tab('overview');}
 w.HubUnifiedOperations={init,api,tab};
})(window);
