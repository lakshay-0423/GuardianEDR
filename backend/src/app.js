const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

const requestLogger = require('./middleware/requestLogger');
const notFound = require('./middleware/notFound');
const errorHandler = require('./middleware/errorHandler');
const authRoutes = require('./routes/auth.routes');
const agentRoutes = require('./routes/agent.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const endpointRoutes = require('./routes/endpoint.routes');
const eventRoutes = require('./routes/event.routes');
const investigationRoutes = require('./routes/investigation.routes');
const alertRoutes = require('./routes/alert.routes');
const caseRoutes = require('./routes/case.routes');
const correlationFindingRoutes = require('./routes/correlationFinding.routes');
const detectionRoutes = require('./routes/detection.routes');
const enrollmentRoutes = require('./routes/enrollment.routes');
const userRoutes = require('./routes/user.routes');
const websocketRoutes = require('./routes/websocket.routes');
const env = require('./config/env');
const { secureEnrollmentRequest } = require('./middleware/enrollmentSecurity');

const app = express();

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGIN }));
app.use('/api/response', (req, res, next) => {
  req.dashboardRequest = true;
  res.set('Cache-Control', 'no-store');
  next();
}, express.json({ limit: '4kb' }), require('./routes/response.routes'));
app.use(['/api/enrollment-tokens', '/api/agent'], secureEnrollmentRequest);
app.use('/api/agent/response', express.json({ limit: '3kb' }));
app.use(['/api/auth', '/api/dashboard', '/api/endpoints', '/api/events', '/api/alerts', '/api/cases', '/api/correlation-findings', '/api/detections', '/api/detection', '/api/users', '/api/websocket'], (req, res, next) => {
  req.dashboardRequest = true;
  res.set('Cache-Control', 'no-store');
  next();
});
app.use('/api/agent/events/batch', express.json({ limit: 786432 }));
app.use('/api/detection', express.json({ limit: '64kb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(requestLogger);

app.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Guardian EDR backend is healthy',
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/agent', agentRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/endpoints', endpointRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/alerts', alertRoutes);
app.use('/api/cases', caseRoutes);
app.use('/api/correlation-findings', correlationFindingRoutes);
app.use('/api/detections', investigationRoutes);
app.use('/api/detection', detectionRoutes);
app.use('/api/enrollment-tokens', enrollmentRoutes);
app.use('/api/users', userRoutes);
app.use('/api/websocket', websocketRoutes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;

