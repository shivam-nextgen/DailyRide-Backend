import type { RequestHandler } from 'express';
import { AppError } from '../errors/app-error.js';

/** Handles any request that no route matched. Register after all routers. */
export const notFound: RequestHandler = (_req, _res, next) => {
  next(new AppError('NOT_FOUND', 'Route not found'));
};
