const env = require('../config/env');
const createDashboardConnectionManager = require('./dashboardConnectionManager');
const createEndpointStatusMonitor = require('./endpointStatusMonitor');
const initializeWebSocketServer = (server) => {
  const connectionManager = createDashboardConnectionManager(server);
  // Pause endpoint and alert delivery until recipients can be authorized per message.
  const endpointStatusMonitor = createEndpointStatusMonitor({
    checkIntervalSeconds: env.ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS,
    offlineThresholdSeconds: env.ENDPOINT_OFFLINE_THRESHOLD_SECONDS,
  });

  endpointStatusMonitor.start();

  return {
    close: () => {
      endpointStatusMonitor.stop();
      connectionManager.close();
    },
  };
};

module.exports = {
  initializeWebSocketServer,
};
