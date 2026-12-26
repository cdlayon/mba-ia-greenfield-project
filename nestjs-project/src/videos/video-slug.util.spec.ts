import { VIDEO_SLUG_LENGTH } from './videos.constants';
import { generateVideoSlug } from './video-slug.util';

describe('generateVideoSlug', () => {
  it('should produce an 11-char URL-safe slug', () => {
    const slug = generateVideoSlug();
    expect(slug).toHaveLength(VIDEO_SLUG_LENGTH);
    expect(slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('should not repeat across many generations', () => {
    const slugs = new Set(Array.from({ length: 5000 }, generateVideoSlug));
    expect(slugs.size).toBe(5000);
  });
});
