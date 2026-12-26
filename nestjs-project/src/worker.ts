import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

// Video worker entrypoint (phase-03-videos/TD-04): a separate process/container
// that consumes the `video-processing` queue and runs FFmpeg — never the API.
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
  Logger.log('Video worker started — consuming "video-processing"', 'Worker');
}

void bootstrap();
