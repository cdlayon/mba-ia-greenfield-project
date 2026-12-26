import { videoSourceKey, videoThumbnailKey } from './storage.keys';

describe('storage keys', () => {
  const id = '3f2c8a1e-7b4d-4e7a-9c1b-2d5f6a7b8c9d';

  it('should place the source file under the video prefix', () => {
    expect(videoSourceKey(id)).toBe(`videos/${id}/source`);
  });

  it('should place the thumbnail under the same video prefix', () => {
    expect(videoThumbnailKey(id)).toBe(`videos/${id}/thumbnail.jpg`);
  });
});
