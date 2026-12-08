const logger = require('../config/logger');
const HttpError = require('../utils/httpError');

const errorHandler = (error, req, res, next) => {
  const statusCode = error.statusCode || 500;
  if (req.enrollmentRequest) {
    // Parser, validation and database errors may embed input. Do not log their text or URL.
    logger[statusCode >= 500 ? 'error' : 'warn']('Enrollment request failed', { statusCode });
  } else {
    logger.error('Unhandled request error', {
      message: error.message,
      stack: error.stack,
      method: req.method,
      path: req.originalUrl,
    });
  }

  if (res.headersSent) {
    return next(error);
  }

  let message = error.message;
  if (statusCode >= 500) message = 'Internal server error';
  else if (req.enrollmentRequest && !(error instanceof HttpError)) message = 'Invalid enrollment request';
  const response = { success: false, message };

  if (!req.enrollmentRequest && statusCode < 500 && error.details) {
    response.errors = error.details;
  }

  return res.status(statusCode).json(response);
};

module.exports = errorHandler;
