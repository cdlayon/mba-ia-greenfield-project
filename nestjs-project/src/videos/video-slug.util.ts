import { randomBytes } from 'node:crypto';

/**
 * 8 random bytes → 11 base64url chars (64 bits of entropy), YouTube-style.
 * Uniqueness is guaranteed by the `videos.slug` UNIQUE constraint (TD-06).
 */
export function generateVideoSlug(): string {
  return randomBytes(8).toString('base64url');
}
