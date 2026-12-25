import type { RequestHandler } from 'express';
import multer, { type Field } from 'multer';
import { AppError } from '@/errors/app-error.js';

export interface MemoryUploadOptions {
  /** Maximum size per uploaded file in bytes. */
  maxFileBytes: number;
  /** Maximum number of files permitted in the request. */
  maxFiles: number;
  /** Optional request Content-Length pre-check cap (defaults to `maxFileBytes * maxFiles + 64 KiB`). */
  maxRequestBytes?: number | undefined;
  /** Maximum non-file form fields accepted alongside the upload. */
  maxFormFields?: number | undefined;
  /** Expected multipart fields for `multer.fields(...)`. */
  fields: readonly Field[];
}

const DEFAULT_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const DEFAULT_MAX_FORM_FIELDS = 20;

/**
 * Builds an in-memory Multer upload middleware chain:
 * 1. Pre-rejects oversized `Content-Length` headers (`413 PAYLOAD_TOO_LARGE`) before buffering bytes.
 * 2. Parses multipart fields in memory with strict file size/count caps and clean error mapping.
 */
export function createMemoryUploadMiddleware(options: MemoryUploadOptions): RequestHandler[] {
  const maxRequestBytes =
    options.maxRequestBytes ??
    options.maxFileBytes * options.maxFiles + DEFAULT_MULTIPART_OVERHEAD_BYTES;

  const parser = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: options.maxFileBytes,
      files: options.maxFiles,
      fields: options.maxFormFields ?? DEFAULT_MAX_FORM_FIELDS,
    },
  }).fields([...options.fields]);

  const checkRequestSize: RequestHandler = (req, _res, next) => {
    const length = Number(req.headers['content-length']);
    if (Number.isFinite(length) && length > maxRequestBytes) {
      return next(new AppError('PAYLOAD_TOO_LARGE', 'Upload is too large'));
    }
    next();
  };

  const parseMultipart: RequestHandler = (req, res, next) => {
    parser(req, res, (error: unknown) => {
      if (!error) return next();
      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          return next(new AppError('PAYLOAD_TOO_LARGE', 'Uploaded file exceeds maximum size'));
        }
        return next(
          new AppError('VALIDATION_ERROR', 'Invalid upload fields', {
            errors: [{ path: error.field ?? 'file', message: error.message }],
          }),
        );
      }
      next(error);
    });
  };

  return [checkRequestSize, parseMultipart];
}
