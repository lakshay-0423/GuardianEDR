const { BlockList, isIP } = require('node:net');
const env = require('../config/env');
const HttpError = require('../utils/httpError');
const { enrollmentTokenSchema } = require('../validations/enrollment.validation');

const addressType = (address) => isIP(address) === 6 ? 'ipv6' : 'ipv4';
const trustedProxy = new BlockList();
if (env.ENROLLMENT_TRUSTED_PROXY_IP) {
  trustedProxy.addAddress(env.ENROLLMENT_TRUSTED_PROXY_IP, addressType(env.ENROLLMENT_TRUSTED_PROXY_IP));
}
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');

const containsAddress = (list, address) => Boolean(address && list.check(address, addressType(address)));

const secureEnrollmentRequest = (req, res, next) => {
  req.enrollmentRequest = true;
  res.set('Cache-Control', 'no-store');

  if (req.originalUrl.includes('?')) {
    return next(new HttpError(400, 'Enrollment requests do not accept query parameters'));
  }

  const forwardedProtocol = req.get('x-forwarded-proto');
  const isTrustedHttps = containsAddress(trustedProxy, req.socket.remoteAddress) && forwardedProtocol === 'https';
  const isLocalDevelopment = env.NODE_ENV !== 'production'
    && env.ENROLLMENT_ALLOW_LOOPBACK_HTTP
    && containsAddress(loopback, req.socket.remoteAddress)
    && containsAddress(loopback, req.socket.localAddress)
    && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.get('host') ?? '')
    && !forwardedProtocol
    && !req.get('x-forwarded-for')
    && !req.get('forwarded');

  if (!req.socket.encrypted && !isTrustedHttps && !isLocalDevelopment) {
    return next(new HttpError(403, 'HTTPS is required for endpoint enrollment'));
  }
  return next();
};

const requireEnrollmentToken = (req, res, next) => {
  const result = enrollmentTokenSchema.safeParse(req.get('x-enrollment-token'));
  if (!result.success) return next(new HttpError(401, 'Enrollment authorization rejected'));
  req.enrollmentToken = result.data;
  return next();
};

module.exports = { requireEnrollmentToken, secureEnrollmentRequest };
