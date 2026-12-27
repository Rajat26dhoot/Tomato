import { buildApp } from './app.js';
import { config } from './shared/config.js';
import { logger } from './shared/logger.js';
import { runMigrations } from './shared/db/migrate.js';
import { closeDb } from './shared/db/client.js';
import { closeRedis } from './shared/redis/client.js';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorker, stopDispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { startOfflineSweeper, stopOfflineSweeper } from './modules/locations/locations.service.js';
import { citySimulator } from './modules/dispatch/simulator.service.js';

async function main() {
  await runMigrations();

  const app = await buildApp();
  startDispatchWorker();
  startOfflineSweeper();

  await app.listen({ port: config.PORT, host: config.HOST });
  logger.info(
    {
      port: config.PORT,
      docs: `http://localhost:${config.PORT}/docs`,
      evalHooks: config.ENABLE_EVAL_HOOKS,
      offerTimeoutMs: config.OFFER_TIMEOUT_MS,
    },
    'Tomato Dispatch Platform started',
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down gracefully...');
    citySimulator.stop();
    stopOfflineSweeper();
    await stopDispatchWorker();
    await closeDispatchQueue();
    await app.close();
    await closeRedis();
    await closeDb();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal startup error');
  process.exit(1);
});
