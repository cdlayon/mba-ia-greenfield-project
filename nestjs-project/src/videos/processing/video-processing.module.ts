import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StorageModule } from '../../storage/storage.module';
import { UsersModule } from '../../users/users.module';
import { Video } from '../entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../videos.constants';
import { FfmpegService } from './ffmpeg.service';
import { VideoProcessingService } from './video-processing.service';
import { VideoProcessor } from './video.processor';

// Consumer side of the videos domain, loaded only by WorkerModule (TD-04).
// UsersModule registers the User/Channel entities that Video relations need.
@Module({
  imports: [
    TypeOrmModule.forFeature([Video]),
    UsersModule,
    StorageModule,
    BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
  ],
  providers: [VideoProcessor, VideoProcessingService, FfmpegService],
})
export class VideoProcessingModule {}
