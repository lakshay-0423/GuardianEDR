const service = require('../services/agentCredentials.service');
const asyncHandler = require('../utils/asyncHandler');

const exchange = (action) => asyncHandler(async (req, res) => {
  const data = await action(req.body);
  res.json({ success: true, data });
});
const manage = (action) => asyncHandler(async (req, res) => {
  const data = await action(req.auth.userId, req.params.id);
  res.json({ success: true, data: data?.recoveryCredential ? data : null });
});

module.exports = {
  refresh: exchange(service.refresh),
  recover: exchange(service.recover),
  revoke: manage(service.revoke),
  authorizeRecovery: manage(service.authorizeRecovery),
  cancelRecovery: manage(service.cancelRecovery),
};
