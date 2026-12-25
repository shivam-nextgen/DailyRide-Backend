import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';

/** Accepts only short, log-safe identifiers so a client cannot inject odd characters into logs. */
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

interface RequestContext {
  readonly requestId: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Request ID of the request currently being handled, if any. Usable from services, loggers, and jobs. */
export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

/** Runs `fn` with the given request ID in context, for background jobs and socket handlers. */
export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn);
}

/** Returns a client-supplied ID when it is well formed, otherwise a fresh UUID. */
export function resolveRequestId(incoming: string | string[] | undefined): string {
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
  return candidate !== undefined && VALID_REQUEST_ID.test(candidate) ? candidate : randomUUID();
}
