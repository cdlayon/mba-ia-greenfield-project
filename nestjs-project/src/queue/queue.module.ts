import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import queueConfig from '../config/queue.config';

// Shared BullMQ connection to the Compose `redis` service (phase-03-videos/TD-01).
// Imported by AppModule (producer side) and WorkerModule (consumer side).
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [queueConfig.KEY],
      useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
        connection: { host: cfg.redisHost, port: cfg.redisPort },
      }),
    }),
  ],
})
export class QueueModule {}
