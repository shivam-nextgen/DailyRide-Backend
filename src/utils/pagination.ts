import { z } from 'zod';
import { isObjectIdString } from '../types/ids.js';

export const DEFAULT_PAGE = 1;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
/**
 * Largest number of documents `skip` may jump over. Deep offsets make MongoDB scan and discard
 * every skipped document, so beyond this callers must use cursor pagination.
 */
export const MAX_SKIP = 10_000;
const MAX_CURSOR_LENGTH = 512;

/** `?page=&limit=` query parameters with bounds. Values arrive as strings and are coerced. */
export const pageQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(DEFAULT_PAGE),
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  })
  .superRefine(({ page, limit }, ctx) => {
    if ((page - 1) * limit > MAX_SKIP) {
      ctx.addIssue({
        code: 'custom',
        path: ['page'],
        message: 'Page is too deep. Narrow the filters or use cursor pagination.',
      });
    }
  });
export type PageQuery = z.output<typeof pageQuerySchema>;

export function toSkipLimit({ page, limit }: PageQuery): { skip: number; limit: number } {
  return { skip: (page - 1) * limit, limit };
}

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
}

export function buildPageMeta(query: PageQuery, total: number): PageMeta {
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new RangeError('total must be a non-negative integer');
  }
  const totalPages = Math.ceil(total / query.limit);
  return {
    page: query.page,
    limit: query.limit,
    total,
    totalPages,
    hasNext: query.page < totalPages,
  };
}

/** Shape of `data` for a page-numbered list response. */
export function paginated<T>(
  items: readonly T[],
  meta: PageMeta,
): { items: readonly T[]; pagination: PageMeta } {
  return { items, pagination: meta };
}

/** Position marker for cursor pagination: the last item's id plus an optional sort value. */
export interface CursorPayload {
  id: string;
  v?: string | number;
}

/**
 * Encodes a cursor as opaque base64url text. Cursors are NOT signed: a client can forge one,
 * so the server must treat the decoded position only as a query filter, never as authorization.
 */
export function encodeCursor(payload: CursorPayload): string {
  if (!isObjectIdString(payload.id))
    throw new TypeError('Cursor id must be a 24-character hex string');
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/** Decodes and validates a cursor. Returns null for anything malformed. */
export function decodeCursor(cursor: string): CursorPayload | null {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const result = z
      .object({ id: z.string(), v: z.union([z.string(), z.number()]).optional() })
      .strict()
      .safeParse(parsed);
    if (!result.success || !isObjectIdString(result.data.id)) return null;
    return result.data.v === undefined
      ? { id: result.data.id }
      : { id: result.data.id, v: result.data.v };
  } catch {
    return null;
  }
}

/** `?cursor=&limit=` query parameters for high-volume feeds. */
export const cursorQuerySchema = z.object({
  cursor: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      const decoded = decodeCursor(value);
      if (!decoded) {
        ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
        return z.NEVER;
      }
      return decoded;
    }),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});
export type CursorQuery = z.output<typeof cursorQuerySchema>;

/**
 * Splits rows fetched with `limit + 1` into a page and a "has more" flag.
 * Querying one extra row tells us whether another page exists without a separate count.
 */
export function takePage<T>(rows: readonly T[], limit: number): { items: T[]; hasMore: boolean } {
  return { items: rows.slice(0, limit), hasMore: rows.length > limit };
}
