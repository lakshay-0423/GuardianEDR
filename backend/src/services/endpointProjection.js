const heartbeatFields = {
  connectivity: true,
  containment: true,
  heartbeatReceivedAt: true,
  cpuUsage: true,
  memoryUsage: true,
};

const projectEndpointState = ({ heartbeatReceivedAt, ...endpoint }) => ({
  ...endpoint,
  lastSeenAt: heartbeatReceivedAt,
  status: endpoint.containment === 'ISOLATED' ? 'ISOLATED'
    : endpoint.connectivity === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
});

module.exports = { heartbeatFields, projectEndpointState };
