import { parseByteRange, UNSATISFIABLE } from './byte-range.util';

describe('parseByteRange', () => {
  const size = 1000;

  it('should return null without a header', () => {
    expect(parseByteRange(undefined, size)).toBeNull();
  });

  it('should parse a closed range', () => {
    expect(parseByteRange('bytes=0-99', size)).toEqual({ start: 0, end: 99 });
  });

  it('should parse an open-ended range', () => {
    expect(parseByteRange('bytes=900-', size)).toEqual({
      start: 900,
      end: 999,
    });
  });

  it('should parse a suffix range', () => {
    expect(parseByteRange('bytes=-100', size)).toEqual({
      start: 900,
      end: 999,
    });
  });

  it('should clamp a suffix larger than the object to the whole object', () => {
    expect(parseByteRange('bytes=-5000', size)).toEqual({ start: 0, end: 999 });
  });

  it('should clamp an end beyond the object size', () => {
    expect(parseByteRange('bytes=500-99999', size)).toEqual({
      start: 500,
      end: 999,
    });
  });

  it('should report a start beyond the object as unsatisfiable', () => {
    expect(parseByteRange('bytes=1000-', size)).toBe(UNSATISFIABLE);
    expect(parseByteRange('bytes=-0', size)).toBe(UNSATISFIABLE);
  });

  it('should ignore malformed and multi-range headers (full content)', () => {
    expect(parseByteRange('bytes=abc', size)).toBeNull();
    expect(parseByteRange('items=0-1', size)).toBeNull();
    expect(parseByteRange('bytes=0-1,5-9', size)).toBeNull();
    expect(parseByteRange('bytes=-', size)).toBeNull();
    expect(parseByteRange('bytes=50-10', size)).toBeNull();
  });
});
