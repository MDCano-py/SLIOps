(()=>{'use strict';
 const token=new URLSearchParams(location.hash.slice(1)).get('t');const $=s=>document.querySelector(s);const status=$('#status');let signingSession=null;
 if(!token||!/^[A-Za-z0-9_-]{40,100}$/.test(token)){status.textContent='Invalid signature invitation';return;}
 // Keep token out of address bar after it has been captured in memory.
 history.replaceState(null,'',location.pathname);
 const link=(act='status')=>'/api/maintainx?path='+encodeURIComponent('/hub/action/legal/'+act);
 async function api(act,method='GET',body){const r=await fetch(link(act),{method,credentials:'omit',cache:'no-store',headers:{'X-WOS-Legal-Token':token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,referrerPolicy:'no-referrer'});const j=await r.json().catch(()=>({}));if(!r.ok)throw Error(j.code||'HTTP '+r.status);return j;}
 function busy(b){for(const btn of document.querySelectorAll('button'))btn.disabled=b;}
 function show(s,error=false){status.textContent=s;status.className=error?'error':'';}
 async function act(fn){busy(true);try{await fn();}catch(e){show(e.message,true);}finally{busy(false);}}
 async function init(){const s=await api('status');$('#form').style.display='block';$('#agreement').textContent=s.title+' | '+s.doc_type.toUpperCase()+' | Version '+s.document_version+'\nSigner: '+s.signer_name+' ('+s.organization+', '+s.capacity+')';$('#digest').textContent=s.original_sha256;$('#consent-copy').textContent=s.consent_text;$('#disclosure-copy').textContent=s.disclosure_text;$('#intent-copy').textContent=s.intent_text;$('#name').value=s.signer_name;
 const src=await fetch(link('document'),{headers:{'X-WOS-Legal-Token':token},credentials:'omit',cache:'no-store'});if(!src.ok)throw Error('Document unavailable');const blob=URL.createObjectURL(await src.blob());$('#preview').src=blob;$('#download').href=blob;
 if(s.envelope_status==='completed'){show('Agreement executed. Use your invitation to obtain the executed PDF.');$('#verification').hidden=true;$('#signing').hidden=true;const rr=await fetch(link('executed'),{headers:{'X-WOS-Legal-Token':token},cache:'no-store'});if(rr.ok){$('#download').href=URL.createObjectURL(await rr.blob());$('#download').textContent='Download executed agreement';}return;}
 if(s.envelope_status!=='in_progress'||s.signer_status==='signed'){show('This signature invitation is no longer actionable.');$('#verification').hidden=true;return;}
 window.WOS_SIGN={hash:s.original_sha256,consentVersion:s.consent_version};
 show('Review the agreement, then verify your email to sign.');
 }
 $('#request').onclick=()=>act(async()=>{await api('request-code','POST');show('Verification code queued for delivery. Check your email.');});
 $('#verify').onclick=()=>act(async()=>{const a=await api('verify-code','POST',{code:$('#code').value.trim()});if(!a.verified)throw Error('Incorrect or expired code');signingSession=a.signing_session;$('#verification').hidden=true;$('#signing').hidden=false;show('Email verified. Review and sign.');});
 $('#sign').onclick=()=>act(async()=>{if(!$('#consent').checked||!$('#intent').checked)throw Error('Please affirm both consent and signing intent');const a=await api('sign','POST',{typed_name:$('#name').value.trim(),consent:true,intent:true,consent_version:window.WOS_SIGN.consentVersion,document_sha256:window.WOS_SIGN.hash,signing_session:signingSession});$('#signing').hidden=true;show(a.envelope_status==='completed'?'Executed agreement is ready.':'Signature recorded; awaiting remaining signer(s).');if(a.envelope_status==='completed'){const rr=await fetch(link('executed'),{headers:{'X-WOS-Legal-Token':token},cache:'no-store'});if(rr.ok){$('#download').href=URL.createObjectURL(await rr.blob());$('#download').textContent='Download executed agreement';}}});
 $('#decline').onclick=()=>act(async()=>{if(!confirm('Decline to sign?'))return;await api('decline','POST');show('Invitation declined.');$('#signing').hidden=true;});
 act(init);
})();
