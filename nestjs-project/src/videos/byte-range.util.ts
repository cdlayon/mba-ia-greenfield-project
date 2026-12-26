export interface ByteRange {
  start: number;
  end: number;
}

export const UNSATISFIABLE = 'unsatisfiable' as const;

/**
 * Parses a single HTTP Range header (RFC 9110 §14.1.2) against an object size.
 * - `bytes=a-b`, `bytes=a-`, `bytes=-n` → inclusive `{ start, end }` (end clamped to size-1)
 * - absent, malformed or multi-range → `null` (serve the full content, as RFC allows)
 * - start beyond the end of the object → `'unsatisfiable'` (416)
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | null | typeof UNSATISFIABLE {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  if (size <= 0) return UNSATISFIABLE;

  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (suffix === 0) return UNSATISFIABLE;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(rawStart);
  if (start >= size) return UNSATISFIABLE;
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (end < start) return null;
  return { start, end };
}
