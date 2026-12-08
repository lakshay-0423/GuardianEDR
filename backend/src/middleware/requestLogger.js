const morgan = require('morgan');
const logger = require('../config/logger');

const requestLogger = morgan('combined', {
  skip: (req) => req.enrollmentRequest || req.dashboardRequest,
  stream: {
    write: (message) => logger.http(message.trim()),
  },
});

module.exports = requestLogger;

