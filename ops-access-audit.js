(function(){'use strict';
const $=id=>document.getElementById(id);$('form').addEventListener('submit',async e=>{e.preventDefault();$('result').hidden=true;$('message').textContent='Checking WOS permissions…';try{
 const email=$('email').value.trim().toLowerCase();const url=new URL('./api/maintainx',location.href);url.searchParams.set('path','/hub/rbac/users/'+encodeURIComponent(email)+'/access');
 const response=await fetch(url,{credentials:'same-origin'});const info=await response.json();if(!response.ok)throw new Error(info.error||`HTTP ${response.status}`);
 $('identity').textContent=info.email;$('nav').textContent=info.administration_visible?'Yes':'No';$('write').textContent=info.user_admin_write?'Yes':'No';$('manager').textContent=info.workflow_role_keys.includes('manager')?'Assigned':'Not assigned';
 $('reasons').textContent=(info.reasons||[]).join(' · ')||'No discrepancy detected';$('recommendation').textContent=info.recommended_action;
 $('roles').textContent='Portal permissions:\n'+info.portal_permissions.join(', ')+'\n\nWorkflow roles:\n'+info.workflow_role_keys.join(', ');
 $('result').hidden=false;$('message').textContent='Diagnostic loaded; no permissions modified.';
 }catch(err){$('message').textContent=err.message;}});
})();
