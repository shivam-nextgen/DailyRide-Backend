import {
  buildPageMeta,
  cursorQuerySchema,
  decodeCursor,
  encodeCursor,
  MAX_PAGE_SIZE,
  MAX_SKIP,
  pageQuerySchema,
  paginated,
  takePage,
  toSkipLimit,
} from '../../../src/utils/pagination.js';

const ID = '507f1f77bcf86cd799439011';

describe('pageQuerySchema', () => {
  it('applies defaults', () => {
    expect(pageQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
  });

  it('coerces query-string values', () => {
    expect(pageQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });
  });

  it('accepts the boundaries', () => {
    expect(pageQuerySchema.parse({ page: '1', limit: '1' })).toEqual({ page: 1, limit: 1 });
    expect(pageQuerySchema.parse({ limit: String(MAX_PAGE_SIZE) }).limit).toBe(100);
  });

  it.each([
    [{ page: '0' }],
    [{ page: '-1' }],
    [{ page: '1.5' }],
    [{ page: 'abc' }],
    [{ page: '' }],
    [{ page: ['1', '2'] }],
    [{ limit: '0' }],
    [{ limit: '101' }],
    [{ limit: 'many' }],
    [{ limit: '' }],
  ])('rejects %j', (query) => {
    expect(pageQuerySchema.safeParse(query).success).toBe(false);
  });

  it('allows the deepest page within the skip cap and rejects the next one', () => {
    const lastAllowedPage = MAX_SKIP / 100 + 1; // (page - 1) * 100 === MAX_SKIP
    expect(pageQuerySchema.safeParse({ page: String(lastAllowedPage), limit: '100' }).success).toBe(
      true,
    );
    const tooDeep = pageQuerySchema.safeParse({ page: String(lastAllowedPage + 1), limit: '100' });
    expect(tooDeep.success).toBe(false);
    expect(tooDeep.error?.issues[0]?.path).toEqual(['page']);
  });
});

describe('skip, limit and metadata', () => {
  it('computes skip and limit', () => {
    expect(toSkipLimit({ page: 1, limit: 20 })).toEqual({ skip: 0, limit: 20 });
    expect(toSkipLimit({ page: 3, limit: 25 })).toEqual({ skip: 50, limit: 25 });
  });

  it.each([
    [{ page: 1, limit: 20 }, 0, { totalPages: 0, hasNext: false }],
    [{ page: 1, limit: 20 }, 20, { totalPages: 1, hasNext: false }],
    [{ page: 1, limit: 20 }, 21, { totalPages: 2, hasNext: true }],
    [{ page: 2, limit: 20 }, 21, { totalPages: 2, hasNext: false }],
    [{ page: 5, limit: 20 }, 21, { totalPages: 2, hasNext: false }], // past the end
  ])('buildPageMeta %j total=%d', (query, total, expected) => {
    expect(buildPageMeta(query, total)).toEqual({ ...query, total, ...expected });
  });

  it('rejects an invalid total', () => {
    expect(() => buildPageMeta({ page: 1, limit: 20 }, -1)).toThrow(RangeError);
    expect(() => buildPageMeta({ page: 1, limit: 20 }, 1.5)).toThrow(RangeError);
  });

  it('wraps items with their pagination metadata', () => {
    const meta = buildPageMeta({ page: 1, limit: 2 }, 3);
    expect(paginated(['a', 'b'], meta)).toEqual({ items: ['a', 'b'], pagination: meta });
  });
});

describe('cursors', () => {
  it('round-trips an id and an optional sort value', () => {
    expect(decodeCursor(encodeCursor({ id: ID }))).toEqual({ id: ID });
    expect(decodeCursor(encodeCursor({ id: ID, v: 42 }))).toEqual({ id: ID, v: 42 });
    expect(decodeCursor(encodeCursor({ id: ID, v: '2026-12-19T06:30:00.000Z' }))).toEqual({
      id: ID,
      v: '2026-12-19T06:30:00.000Z',
    });
  });

  it('produces URL-safe text', () => {
    expect(encodeCursor({ id: ID, v: '???>>>' })).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('refuses to encode an invalid id', () => {
    expect(() => encodeCursor({ id: 'nope' })).toThrow(TypeError);
  });

  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

  it.each([
    ['empty', ''],
    ['not base64 json', '%%%'],
    ['json but not an object', b64([1, 2])],
    ['missing id', b64({ v: 1 })],
    ['bad id', b64({ id: 'xyz' })],
    ['extra keys', b64({ id: ID, admin: true })],
    ['wrong v type', b64({ id: ID, v: { $gt: '' } })],
    ['too long', 'a'.repeat(513)],
  ])('decodeCursor returns null for %s', (_name, cursor) => {
    expect(decodeCursor(cursor)).toBeNull();
  });

  it('cursorQuerySchema decodes a valid cursor and applies defaults', () => {
    expect(cursorQuerySchema.parse({})).toEqual({ cursor: undefined, limit: 20 });
    expect(cursorQuerySchema.parse({ cursor: encodeCursor({ id: ID }), limit: '5' })).toEqual({
      cursor: { id: ID },
      limit: 5,
    });
  });

  it('cursorQuerySchema rejects a malformed cursor and an oversized limit', () => {
    expect(cursorQuerySchema.safeParse({ cursor: 'garbage' }).success).toBe(false);
    expect(cursorQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('takePage uses the extra row to detect another page', () => {
    expect(takePage([1, 2, 3], 2)).toEqual({ items: [1, 2], hasMore: true });
    expect(takePage([1, 2], 2)).toEqual({ items: [1, 2], hasMore: false });
    expect(takePage([], 2)).toEqual({ items: [], hasMore: false });
  });
});
