import { randomUUID } from 'node:crypto';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { VideoStatus } from '../video-status.enum';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const TEN_GIB = 10 * 1024 * 1024 * 1024;

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channel: Channel;
  let counter = 0;

  const buildVideo = (overrides: Partial<Video> = {}): Video => {
    const id = randomUUID();
    counter++;
    return videoRepository.create({
      id,
      channel_id: channel.id,
      title: `Video ${counter}`,
      slug: `slug${String(counter).padStart(7, '0')}`,
      original_filename: 'clip.mp4',
      content_type: 'video/mp4',
      size_bytes: 1024,
      storage_key: `videos/${id}/source`,
      ...overrides,
    });
  };

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES, { synchronize: false });
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: `video_entity_${randomUUID()}@example.com`,
      password: 'x',
    });
    channel = await dataSource.getRepository(Channel).save({
      name: 'videochan',
      nickname: `vc_${randomUUID().slice(0, 8)}`,
      user_id: user.id,
    });
  });

  it('should default status to draft and keep optional fields null', async () => {
    const saved = await videoRepository.save(buildVideo());
    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.thumbnail_key).toBeNull();
    expect(found.duration_seconds).toBeNull();
    expect(found.metadata).toBeNull();
    expect(found.processing_error).toBeNull();
    expect(found.created_at).toBeInstanceOf(Date);
  });

  it('should reject two videos with the same slug', async () => {
    await videoRepository.save(buildVideo({ slug: 'sameSlug001' }));

    await expect(
      videoRepository.save(buildVideo({ slug: 'sameSlug001' })),
    ).rejects.toBeInstanceOf(QueryFailedError);
  });

  it('should reject a status outside the enum', async () => {
    const video = await videoRepository.save(buildVideo());

    await expect(
      dataSource.query(
        `UPDATE "videos" SET "status" = 'published' WHERE id = $1`,
        [video.id],
      ),
    ).rejects.toBeInstanceOf(QueryFailedError);
  });

  it('should round-trip sizes above 2^31 as numbers (10 GiB)', async () => {
    const saved = await videoRepository.save(
      buildVideo({ size_bytes: TEN_GIB }),
    );
    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.size_bytes).toBe(TEN_GIB);
    expect(typeof found.size_bytes).toBe('number');
  });

  it('should persist metadata as jsonb', async () => {
    const metadata = {
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      bit_rate: 512000,
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      frame_rate: 25,
    };
    const saved = await videoRepository.save(buildVideo({ metadata }));
    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.metadata).toEqual(metadata);
  });

  it('should delete the videos of a deleted channel (cascade)', async () => {
    await videoRepository.save(buildVideo());
    await videoRepository.save(buildVideo());

    await dataSource.getRepository(Channel).delete(channel.id);

    await expect(videoRepository.count()).resolves.toBe(0);
  });

  it('should load the owning channel through the relation', async () => {
    const saved = await videoRepository.save(buildVideo());
    const found = await videoRepository.findOneOrFail({
      where: { id: saved.id },
      relations: ['channel'],
    });

    expect(found.channel.id).toBe(channel.id);
  });
});
