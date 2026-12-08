const logger = require('../config/logger');
const HttpError = require('../utils/httpError');

const errorHandler = (error, req, res, next) => {
  const statusCode = error.statusCode || 500;
  const sensitiveRequest = req.enrollmentRequest || req.dashboardRequest;
  if (sensitiveRequest) {
    // Parser, validation and database errors may embed input. Do not log their text or URL.
    const message = req.enrollmentRequest ? 'Enrollment request failed' : 'Dashboard request failed';
    logger[statusCode >= 500 ? 'error' : 'warn'](message, { statusCode });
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
  else if (sensitiveRequest && !(error instanceof HttpError)) message = 'Invalid request';
  const response = { success: false, message };

  if (!sensitiveRequest && statusCode < 500 && error.details) {
    response.errors = error.details;
  }

  return res.status(statusCode).json(response);
};

module.exports = errorHandler;
