'use strict';
module.exports = {
  prefix: 'zovoProxyview',
  triesKey: 'zovoProxyview.proTrial',
  slot: '#protools',
  tools: [
    { id: 'auditProxyConfig', title: 'Audit proxy TLS, routes & upstreams', command: 'zovoProxyview.auditProxyConfig' },
    { id: 'diffProxyConfigs', title: 'Compare two proxy configs', command: 'zovoProxyview.diffProxyConfigs' },
    { id: 'exportRouteInventory', title: 'Export route & upstream inventory', command: 'zovoProxyview.exportRouteInventory' },
  ],
};
