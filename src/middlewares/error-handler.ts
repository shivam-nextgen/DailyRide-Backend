import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, type ErrorCode, type ErrorDetail } from '../errors/app-error.js';
import { ERROR_STATUS } from '../errors/app-error.js';
import { getLogger } from '../config/logger.js';
import { errorBody, type ErrorBody } from '../utils/response.js';

interface HttpStatusError {
  status: number;
  type?: string;
}

/** Errors raised by Express/body-parser carry a numeric 4xx `status`. */
function isClientHttpError(err: unknown): err is HttpStatusError {
  if (typeof err !== 'object' || err === null) return false;
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

interface Normalized {
  statusCode: number;
  body: ErrorBody;
}

function build(code: ErrorCode, message: string, errors: readonly ErrorDetail[] = []): Normalized {
  return { statusCode: ERROR_STATUS[code], body: errorBody(code, message, errors) };
}

/**
 * Converts any thrown value into a client-safe response.
 * Only AppError messages, Zod issues and a fixed set of framework 4xx errors reach the client.
 * Everything else becomes a generic 500 so stack traces, database errors and
 * internal messages are never exposed.
 */
function normalize(err: unknown): Normalized {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      body: errorBody(err.code, err.message, err.errors),
    };
  }

  if (err instanceof ZodError) {
    return build(
      'VALIDATION_ERROR',
      'Validation failed',
      err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }

  if (isClientHttpError(err)) {
    if (err.status === 413) return build('PAYLOAD_TOO_LARGE', 'Request body is too large');
    if (err.status === 429) return build('RATE_LIMITED', 'Too many requests');
    if (err.status === 404) return build('NOT_FOUND', 'Route not found');
    return build('BAD_REQUEST', 'Invalid request');
  }

  return build('INTERNAL_ERROR', 'Something went wrong. Please try again later.');
}

/**
 * Final error middleware. Must be registered last and keep all four parameters,
 * otherwise Express does not treat it as an error handler.
 */
export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const { statusCode, body } = normalize(err);

  // Unexpected failures are logged with full detail on the server only.
  // req.log is set by the HTTP logger and already carries the request ID.
  if (statusCode >= 500) {
    (req.log ?? getLogger()).error({ err }, 'Unhandled error');
  }

  if (err instanceof AppError && err.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterSeconds))));
  }
  res.status(statusCode).json(body);
};
