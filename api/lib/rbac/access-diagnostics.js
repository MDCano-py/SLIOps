'use strict';
/** Reports why a user can/cannot see Administration. Never elevates from a workflow role. */
function evaluateAccess({email,permissions,roleKeys,bootstrap=false}){
  const perms=new Set(Array.isArray(permissions)?permissions:[]);
  const roles=new Set(Array.isArray(roleKeys)?roleKeys:[]);
  const fullAdmin=perms.has('admin')||perms.has('hub_admin');
  const administrationVisible=fullAdmin||perms.has('view_management')||perms.has('view_user_permissions')||perms.has('view_vendor_list')||perms.has('configuration.view');
  const userAdministration=fullAdmin;
  const mayReadRoleCatalog=fullAdmin||perms.has('view_user_permissions');
  const managerWorkflowOnly=roles.has('manager')&&!fullAdmin;
  const reasons=[];
  if(managerWorkflowOnly)reasons.push('Workflow manager role grants step assignment, not portal administrator permissions');
  if(!administrationVisible)reasons.push('No permission allows an Administration navigation section');
  if(administrationVisible&&!userAdministration)reasons.push('Administration visibility does not imply user/role write authority');
  if(bootstrap)reasons.push('Bootstrap administrator access comes from server configuration; do not modify via role assignments');
  return {email:String(email||'').toLowerCase(),portal_permissions:[...perms].sort(),workflow_role_keys:[...roles].sort(),bootstrap,administration_visible:administrationVisible,user_admin_write:userAdministration,can_read_workflow_role_catalog:mayReadRoleCatalog,roles_and_permissions_are_distinct:true,reasons,recommended_action:fullAdmin?'No action needed for administration access':managerWorkflowOnly?'Have the bootstrap administrator explicitly grant approved portal permissions separately from manager workflow assignment':'Review portal permission grants and refresh the user session'};
}
module.exports={evaluateAccess};
