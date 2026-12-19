import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';

export interface ValidationSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Validates and cleans the request with Zod before the controller runs. The parsed result replaces the raw
 * value, so the controller only ever sees data of the declared shape, with unknown fields rejected by
 * strict schemas. A failure becomes a 422 VALIDATION_ERROR with one entry per invalid field.
 *
 * Express 5 makes `req.query` read-only, so it is replaced with a plain property.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, _res, next) => {
    if (schemas.params) req.params = schemas.params.parse(req.params) as typeof req.params;
    if (schemas.query) {
      Object.defineProperty(req, 'query', {
        value: schemas.query.parse(req.query),
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    if (schemas.body) req.body = schemas.body.parse(req.body);
    next();
  };
}
