const { getTimeline, querySchema } = require('../services/investigationTimeline.service');
const { validateQuery } = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');

const timeline = (scope) => [validateQuery(querySchema), asyncHandler(async (req, res) => {
  const data = await getTimeline(req.auth.userId, scope, req.params.id.toLowerCase(), req.validatedQuery);
  res.json({ success: true, data });
})];

module.exports = timeline;
