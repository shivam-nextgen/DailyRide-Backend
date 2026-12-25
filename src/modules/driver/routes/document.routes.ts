import { Router, type NextFunction, type Request, type Response } from 'express';
import multer, { MulterError } from 'multer';
import { AppError } from '@/errors/app-error.js';
import {
  createRouteLimit,
  getAuthenticatedUserId,
  requireUserRole,
  validate,
} from '@/middlewares/index.js';
import { InMemoryRateLimiter } from '@/services/rate-limiter.js';
import {
  createDriverDocumentsController,
  DOCUMENT_FILE_FIELDS,
} from '../controllers/document.controller.js';
import type { DriverDocumentsRouterDependencies } from '../interfaces/driver.interface.js';
import { MAX_DOCUMENT_BYTES } from '../services/document.service.js';
import {
  documentCorrectionBodySchema,
  documentParamsSchema,
  documentTypesQuerySchema,
  documentVehicleParamsSchema,
  uploadDocumentFieldsSchema,
} from '../validations/driver.validation.js';

const MAX_REQUEST_BYTES = DOCUMENT_FILE_FIELDS.length * MAX_DOCUMENT_BYTES + 64 * 1024;

function limitRequestSize(req: Request, _res: Response, next: NextFunction): void {
  const announced = Number(req.headers['content-length']);
  if (Number.isFinite(announced) && announced > MAX_REQUEST_BYTES) {
    next(new AppError('PAYLOAD_TOO_LARGE', 'The upload is too large.'));
    return;
  }
  next();
}

const parser = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOCUMENT_BYTES,
    files: DOCUMENT_FILE_FIELDS.length,
    fields: 5,
    fieldSize: 512,
    fieldNameSize: 50,
    parts: DOCUMENT_FILE_FIELDS.length + 6,
    headerPairs: 30,
  },
}).fields(DOCUMENT_FILE_FIELDS.map((name) => ({ name, maxCount: 1 })));

function readUpload(req: Request, res: Response, next: NextFunction): void {
  if (!req.is('multipart/form-data')) {
    next(
      new AppError('VALIDATION_ERROR', 'Send the upload as multipart/form-data.', {
        errors: [{ path: 'content-type', message: 'Use multipart/form-data' }],
      }),
    );
    return;
  }
  parser(req, res, (error: unknown) => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        next(
          new AppError(
            'PAYLOAD_TOO_LARGE',
            `A file is larger than ${String(MAX_DOCUMENT_BYTES / 1024 / 1024)} MB.`,
          ),
        );
        return;
      }
      const field = error.field ?? 'file';
      const message =
        error.code === 'LIMIT_UNEXPECTED_FILE'
          ? `Unexpected file field. Send ${DOCUMENT_FILE_FIELDS.join(' and ')} only.`
          : 'The upload is not valid.';
      next(new AppError('VALIDATION_ERROR', message, { errors: [{ path: field, message }] }));
      return;
    }
    next(new AppError('VALIDATION_ERROR', 'The upload could not be read.'));
  });
}

function plainFields(req: Request, _res: Response, next: NextFunction): void {
  req.body = Object.assign({}, req.body) as unknown;
  next();
}

/**
 * Flat Express router for KYC document catalog listing, multipart document uploads,
 * and driver OCR field corrections.
 */
export function createDriverDocumentsRouter({
  documents,
  authenticate,
  limiter,
  uploadsPerHour,
}: DriverDocumentsRouterDependencies): Router {
  const router = Router();
  const controller = createDriverDocumentsController({ documents });
  const driversOnly = requireUserRole('driver');
  const fieldsSchema = uploadDocumentFieldsSchema();

  router.get(
    '/driver/document-types',
    authenticate,
    driversOnly,
    validate({ query: documentTypesQuerySchema }),
    controller.listDocumentTypes,
  );
  router.get('/driver/documents', authenticate, driversOnly, controller.listDocuments);

  const uploadLimit = createRouteLimit(limiter, {
    name: 'driver-document-upload',
    limit: uploadsPerHour,
    windowSeconds: 3600,
    key: (req) => getAuthenticatedUserId(req),
  });

  router.post(
    '/driver/documents',
    limitRequestSize,
    authenticate,
    driversOnly,
    uploadLimit,
    readUpload,
    plainFields,
    validate({ body: fieldsSchema }),
    controller.uploadDocument,
  );

  router.post(
    '/driver/vehicles/:vehicleId/documents',
    limitRequestSize,
    authenticate,
    driversOnly,
    validate({ params: documentVehicleParamsSchema }),
    uploadLimit,
    readUpload,
    plainFields,
    validate({ body: fieldsSchema }),
    controller.uploadDocument,
  );

  router.put(
    '/driver/documents/:documentId/correction',
    authenticate,
    driversOnly,
    validate({ params: documentParamsSchema, body: documentCorrectionBodySchema }),
    controller.saveCorrection,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
export function inertDriverDocumentsDependencies(): DriverDocumentsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert document dependencies cannot handle requests');
  };
  return {
    documents: {
      listTypes: unavailable,
      upload: unavailable,
      list: unavailable,
      saveCorrection: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert document dependencies cannot handle requests'));
    },
    limiter: new InMemoryRateLimiter(),
    uploadsPerHour: 1,
  };
}
