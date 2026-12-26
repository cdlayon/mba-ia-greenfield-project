import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';

/** Persists a confirmed user with its channel (test data factory). */
export async function createChannelOwner(
  dataSource: DataSource,
): Promise<{ user: User; channel: Channel }> {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const user = await dataSource.getRepository(User).save({
    email: `owner_${suffix}@example.com`,
    password: 'not-a-real-hash',
    is_confirmed: true,
  });
  const channel = await dataSource.getRepository(Channel).save({
    name: `owner_${suffix}`,
    nickname: `owner_${suffix}`,
    user_id: user.id,
  });
  return { user, channel };
}
