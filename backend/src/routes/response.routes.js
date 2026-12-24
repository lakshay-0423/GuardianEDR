const { z } = require('zod');
const router = require('express').Router();
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');
const { id } = require('../validations/response.validation');
const { operate } = require('../services/responseOperator.service');

const secure = require('../utils/secureTransport');
const env = require('../config/env');
router.use((req, res, next) => {
  if (!secure(req) || (env.NODE_ENV !== 'test' && !req.socket.encrypted && req.headers['x-forwarded-proto'] !== 'https'))
    return res.status(403).json({ success: false, message: 'HTTPS required' });
  next();
}, authenticate);
const revision = z.int().min(0).max(2147483646);
const number = max => z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(max));
function route(method, path, op, fields = {}) {
  const params = path.includes(':id') ? { endpointId: id, id } : { endpointId: id };
  const read = method === 'get';
  router[method]('/:endpointId/' + path, validate.validateParams(z.strictObject(params)),
    validate.validateQuery(z.strictObject(read ? fields : {})),
    ...(read ? [] : [validate(z.strictObject(fields))]),
    asyncHandler(async (req, res) => {
      const data = await operate(req.auth, req.params.endpointId, op,
        read ? req.validatedQuery : req.body, req.params.id);
      res.json({ success: true, data });
    }));
}
route('get', 'capabilities', 'capabilities');
route('put', 'configuration', 'configure', { generation: id, revision, enabled: z.boolean() });
route('get', 'requests', 'history', { page: number(100).default(1), limit: number(25).default(10) });
route('post', 'requests', 'create', { requestId: id, action: z.literal('DIAGNOSTICS'),
  schemaVersion: z.literal(1), parameters: z.strictObject({ profile: z.literal('HEALTH') }) });
route('get', 'requests/:id', 'review');
route('post', 'requests/:id/confirm', 'confirm', { revision, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  password: z.string().min(1).max(128) });
for (const op of ['reject','cancel']) route('post', 'requests/:id/' + op, op, { revision });
module.exports = router;
