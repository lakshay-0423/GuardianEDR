const hasSecureTransport = require('../utils/secureTransport');
const HttpError = require('../utils/httpError');
const { enrollmentTokenSchema } = require('../validations/enrollment.validation');

const secureEnrollmentRequest = (req, res, next) => {
  req.enrollmentRequest = true;
  res.set('Cache-Control', 'no-store');

  if (req.originalUrl.includes('?')) {
    return next(new HttpError(400, 'Enrollment requests do not accept query parameters'));
  }

  if (!hasSecureTransport(req)) {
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
