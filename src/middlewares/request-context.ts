import type { IncomingMessage } from 'node:http';
import type { RequestHandler } from 'express';
import {
  REQUEST_ID_HEADER,
  getRequestId,
  resolveRequestId,
  runWithRequestId,
} from '@/utils/request-context.js';

export { REQUEST_ID_HEADER, getRequestId, resolveRequestId, runWithRequestId };

/**
 * Assigns each request a correlation ID, echoes it in the `X-Request-Id` response header
 * and makes it available through AsyncLocalStorage for the rest of the request.
 */
export const requestContext: RequestHandler = (req, res, next) => {
  const requestId = resolveRequestId(req.headers[REQUEST_ID_HEADER]);
  (req as IncomingMessage).id = requestId;
  res.setHeader('X-Request-Id', requestId);
  runWithRequestId(requestId, next);
};
