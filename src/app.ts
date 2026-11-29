import express, { Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { env } from './config/env.js';
import { apiRateLimiter } from './middlewares/rate-limit.middleware.js';
import { errorHandler } from './middlewares/error.middleware.js';
import { requestLogger } from './middlewares/logger.middleware.js';
import { NotFoundError } from './common/errors/app-error.js';
import { jsonBigIntReplacer } from './common/response/api-response.js';
import { setupSwagger } from './config/swagger.js';

// Route Imports
import { healthRoutes } from './modules/health/health.routes.js';
import { authRoutes } from './modules/auth/routes/auth.routes.js';
import { usersRoutes } from './modules/users/routes/users.routes.js';
import { foldersRoutes } from './modules/folders/routes/folders.routes.js';
import { documentsRoutes } from './modules/documents/routes/documents.routes.js';
import { uploadsRoutes } from './modules/uploads/routes/uploads.routes.js';
import { reviewsRoutes } from './modules/reviews/routes/reviews.routes.js';
import { adminRoutes, appConfigRoutes } from './modules/admin/routes/admin.routes.js';

export const createApp = (): Express => {
  const app = express();

  // Trust reverse proxy (Caddy / Cloudflare)
  app.set('trust proxy', 1);

  // Safely serialize Prisma BigInt fields (e.g., DocumentPage.sizeBytes, User.storageQuotaBytes)
  app.set('json replacer', jsonBigIntReplacer);

  // Security Middlewares (CSP disabled to allow Swagger UI scripts/styles)
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  const corsOriginSetting = env.CORS_ORIGIN.trim();
  const allowedOrigins = corsOriginSetting
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  app.use(
    cors({
      // Never combine literal '*' with credentials: true (browsers reject it).
      // Passing true reflects the request Origin when CORS_ORIGIN is '*'.
      origin: corsOriginSetting === '*' ? true : allowedOrigins,
      credentials: true,
    })
  );

  // Body Parsers
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // HTTP Request / Response Terminal Logger
  app.use(requestLogger);

  // Swagger Documentation UI (/docs, /api/v1/docs, /docs.json)
  setupSwagger(app);

  // Rate Limiting (Applied to API endpoints)
  app.use('/api', apiRateLimiter);

  // API Routes (v1)
  const apiV1Router = express.Router();
  apiV1Router.use('/health', healthRoutes);
  apiV1Router.use('/auth', authRoutes);
  apiV1Router.use('/users', usersRoutes);
  apiV1Router.use('/folders', foldersRoutes);
  apiV1Router.use('/documents', documentsRoutes);
  apiV1Router.use('/uploads', uploadsRoutes);
  apiV1Router.use('/reviews', reviewsRoutes);
  apiV1Router.use('/app', appConfigRoutes);
  apiV1Router.use('/admin', adminRoutes);

  app.use('/api/v1', apiV1Router);

  // 404 Handler for undefined routes
  app.use((_req, _res, next) => {
    next(new NotFoundError('The requested endpoint was not found on this server', 'ENDPOINT_NOT_FOUND'));
  });

  // Global Centralized Error Handler
  app.use(errorHandler);

  return app;
};
