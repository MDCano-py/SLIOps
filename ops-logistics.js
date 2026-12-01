/**
 * Standalone Chemical Logistics entry — mounts the shared HubOpsLogistics controller.
 */
(function () {
  'use strict';
  function boot() {
    if (!window.HubOpsLogistics || typeof window.HubOpsLogistics.mount !== 'function') {
      console.error('[ops-logistics] HubOpsLogistics mount module missing');
      return;
    }
    const root = document.querySelector('main') || document.body;
    window.HubOpsLogistics.mount(root, { embedded: false, requireAuthRedirect: true });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
