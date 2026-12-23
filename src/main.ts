import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Configuration } from 'common/config';
import { AppModule } from 'app.module';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { configureHttpAgents } from 'common/http-agents';

const SHUTDOWN_TIMEOUT_MS = 10_000;

// The key validation library adds SIGTERM and SIGINT listeners that do not
// exit. A listener removes the default action of a signal, so the daemon
// has to exit by itself. The handlers are set before the app exists, because
// a signal can arrive during a long start.
let app: INestApplication | undefined;
const shutdown = async () => {
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
  try {
    await app?.close();
  } finally {
    process.exit(0);
  }
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

async function bootstrap() {
  configureHttpAgents();

  app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    // Without it `close()` waits for every open client socket.
    forceCloseConnections: true,
  });

  const config = app.get<Configuration>(Configuration);
  const appPort = config.PORT;

  const logger = app.get(WINSTON_MODULE_NEST_PROVIDER);
  app.useLogger(logger);

  process.on('unhandledRejection', async (error) => {
    logger.log('Unhandled rejection');
    logger.error(error);

    await app?.close();
    process.exit(1);
  });

  process.on('uncaughtException', async (error) => {
    logger.error('Uncaught exception');
    logger.error(error);

    await app?.close();
    process.exit(1);
  });

  await app.listen(appPort, '0.0.0.0');
}
bootstrap();
