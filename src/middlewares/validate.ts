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

/** Validates only `req.body` against a Zod schema. */
export function validateBody(schema: ZodType): RequestHandler {
  return validate({ body: schema });
}

/** Validates only `req.query` against a Zod schema. */
export function validateQuery(schema: ZodType): RequestHandler {
  return validate({ query: schema });
}

/** Validates only `req.params` against a Zod schema. */
export function validateParams(schema: ZodType): RequestHandler {
  return validate({ params: schema });
}
