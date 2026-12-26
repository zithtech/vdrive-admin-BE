// src/server.ts
import app from './app';
import { logger } from './shared/logger';
import { connectDatabase } from './shared/database';
import { connectRedis, disconnectRedis } from './shared/redis';
import config from './config';
import { flushMonitoring, initMonitoring, reportError } from './shared/monitoring';

initMonitoring('vdrive-admin-be');

const PORT = config.port || 3000;

import { initSocket } from './services/socket';
import { initSubscriptionScheduler } from './services/subscriptionScheduler';
import { initUserEventSubscriber } from './shared/eventBus';

async function startServer() {
  try {
    await connectDatabase();
    logger.info('Database connected successfully');

    await connectRedis();
    logger.info('Redis connected successfully');

    const server = app.listen(PORT, () => {
      logger.info(`🚀 Server running on port ${PORT}`);
      logger.info(`Environment: ${config.nodeEnv}`);
      logger.info(`Health check: http://localhost:${PORT}`);
    });

    const io = initSocket(server);
    initUserEventSubscriber(io); // subscribe to events from the user backend (Redis pub/sub)
    initSubscriptionScheduler();

    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info(`${signal} received, shutting down gracefully`);
      // Open admin WebSockets / keep-alive connections would keep server.close() waiting
      // forever (and block ts-node-dev restarts): disconnect them, and force-exit after 5 s.
      setTimeout(() => {
        logger.warn('Graceful shutdown timed out; forcing exit');
        process.exit(0);
      }, 5000).unref();
      io.close();
      server.close(async () => {
        await disconnectRedis();
        logger.info('Process terminated');
        process.exit(0);
      });
      server.closeIdleConnections?.();
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    process.on('unhandledRejection', (reason) => {
      logger.warn('⚠️ [Process] Unhandled Rejection (prevented crash):', reason);
      reportError(reason, { kind: 'unhandledRejection' });
    });

    process.on('uncaughtException', (err) => {
      logger.error('⚠️ [Process] Uncaught Exception (prevented crash):', err);
      reportError(err, { kind: 'uncaughtException' });
    });
  } catch (error) {
    logger.error('❌ Failed to start server:', error);
    reportError(error, { kind: 'startup' });
    await flushMonitoring();
    process.exit(1);
  }
}

startServer();
