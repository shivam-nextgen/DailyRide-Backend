import { Types, type ClientSession, type Model } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import { isObjectIdString } from '@/types/ids.js';
import {
  buildPageMeta,
  paginated,
  toSkipLimit,
  type PageMeta,
  type PageQuery,
} from '@/utils/pagination.js';
import { inTransaction } from './transaction.js';

/** MongoDB server error code raised on unique-index violations. */
export const MONGO_DUPLICATE_KEY_CODE = 11000;

/** Returns true when `error` is a MongoDB duplicate-key (`E11000`) error. */
export function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === MONGO_DUPLICATE_KEY_CODE;
}

/**
 * Validates that `value` is a strict 24-hex ObjectId string and returns a `Types.ObjectId`.
 * Throws `422 VALIDATION_ERROR` rather than letting Mongoose cast errors bubble as 500s.
 */
export function assertObjectId(value: string, fieldName: string): Types.ObjectId {
  if (!isObjectIdString(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
  return new Types.ObjectId(value);
}

/**
 * Reuses `session` if already inside a MongoDB transaction, otherwise opens a new transaction via
 * `inTransaction`. Prevents accidental nested sessions across composed domain services.
 */
export async function runInTransaction<T>(
  work: (session: ClientSession) => Promise<T>,
  session?: ClientSession,
): Promise<T> {
  if (session) return work(session);
  return inTransaction(work);
}

export interface PaginateModelOptions<TDoc, TItem> {
  model: Model<TDoc>;
  filter: Record<string, unknown>;
  sort: Record<string, 1 | -1>;
  page: PageQuery;
  projection?: Record<string, 0 | 1> | undefined;
  map: (doc: TDoc & { _id: Types.ObjectId }) => TItem;
}

/**
 * Runs a lean paginated query + countDocuments in parallel and formats the response with the
 * canonical `{ items, pagination }` envelope.
 */
export async function paginateModelQuery<TDoc, TItem>({
  model,
  filter,
  sort,
  page,
  projection,
  map,
}: PaginateModelOptions<TDoc, TItem>): Promise<{ items: readonly TItem[]; pagination: PageMeta }> {
  const { skip, limit } = toSkipLimit(page);
  const query = model.find(filter, projection).sort(sort).skip(skip).limit(limit).lean();
  const [docs, total] = await Promise.all([
    query.exec() as Promise<(TDoc & { _id: Types.ObjectId })[]>,
    model.countDocuments(filter).exec(),
  ]);
  return paginated(docs.map(map), buildPageMeta(page, total));
}

export interface OutboxEventInsertInput {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
}

export interface OutboxCollectionLike {
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean; session?: ClientSession },
  ): Promise<unknown>;
}

/**
 * Idempotently writes a transactional outbox event using `$setOnInsert` keyed by `dedupeKey`.
 * Retries or replayed mutations are safe no-ops within the same transaction.
 */
export async function insertOutboxEventIdempotent(
  outboxModel: OutboxCollectionLike,
  input: OutboxEventInsertInput,
  session?: ClientSession,
): Promise<void> {
  await outboxModel.updateOne(
    { dedupeKey: input.dedupeKey },
    {
      $setOnInsert: {
        eventType: input.eventType,
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        dedupeKey: input.dedupeKey,
        payload: input.payload,
        status: 'pending',
        attempts: 0,
      },
    },
    session ? { upsert: true, session } : { upsert: true },
  );
}
