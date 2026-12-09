const env = require('../config/env');
const createDashboardConnectionManager = require('./dashboardConnectionManager');
const createEndpointStatusMonitor = require('./endpointStatusMonitor');
const { startPublishing } = require('./publications');
const initializeWebSocketServer = (server) => {
  const connectionManager = createDashboardConnectionManager(server);
  const stopPublishing = startPublishing(connectionManager);
  const endpointStatusMonitor = createEndpointStatusMonitor({
    checkIntervalSeconds: env.ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS,
    offlineThresholdSeconds: env.ENDPOINT_OFFLINE_THRESHOLD_SECONDS,
  });

  endpointStatusMonitor.start();

  return {
    close: () => {
      endpointStatusMonitor.stop();
      stopPublishing();
      connectionManager.close();
    },
    connectionCount: connectionManager.count,
  };
};

module.exports = {
  initializeWebSocketServer,
};
