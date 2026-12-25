import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import multer, { MulterError } from 'multer';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { createRouteLimit } from '../../middlewares/rate-limit.js';
import { validate } from '../../middlewares/validate.js';
import { InMemoryRateLimiter, type RateLimiter } from '../../services/rate-limiter.js';
import { idSchema } from '../../types/ids.js';
import { successBody } from '../../utils/response.js';
import { uploadDocumentFieldsSchema, type UploadDocumentFields } from './document.validation.js';
import {
  MAX_DOCUMENT_BYTES,
  type DocumentCorrectionInput,
  type DocumentService,
} from './document.service.js';

export interface DriverDocumentsRouterDependencies {
  documents: DocumentService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
  limiter: RateLimiter;
  /** Uploads one driver may make per hour. Each one costs storage and a scan. */
  uploadsPerHour: number;
}

const FILE_FIELDS = ['file_front', 'file_back', 'file_side', 'file_interior'] as const;

const typesQuerySchema = z
  .object({ applies_to: z.enum(['driver', 'vehicle']).default('driver') })
  .strict();
const vehicleParamsSchema = z.object({ vehicleId: idSchema<'Vehicle'>() });
const documentParamsSchema = z.object({ documentId: idSchema<'DriverDocument'>() });
const correctionBodySchema = z
  .object({
    holder_name: z.string().trim().min(1).max(100).optional(),
    owner_name: z.string().trim().min(1).max(100).optional(),
    dob: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
      .optional(),
    expiry_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
      .optional(),
    plate_number: z.string().trim().min(4).max(20).optional(),
    manufacturer: z.string().trim().min(1).max(50).optional(),
    model: z.string().trim().min(1).max(50).optional(),
    document_number: z.string().trim().min(1).max(40).optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Send at least one field to correct',
  });

/** Two files plus room for the text fields and the multipart framing. Nothing larger is read. */
const MAX_REQUEST_BYTES = FILE_FIELDS.length * MAX_DOCUMENT_BYTES + 64 * 1024;

/** Refuses a request that announces more than anything valid could contain, before any other work. */
function limitRequestSize(req: Request, _res: Response, next: NextFunction): void {
  const announced = Number(req.headers['content-length']);
  if (Number.isFinite(announced) && announced > MAX_REQUEST_BYTES) {
    next(new AppError('PAYLOAD_TOO_LARGE', 'The upload is too large.'));
    return;
  }
  next();
}

/**
 * Reads the multipart body into memory with hard limits: two files of at most MAX_DOCUMENT_BYTES, a few short
 * text fields, nothing else. It runs after the caller is authenticated and rate limited, so an anonymous
 * request never makes the server buffer a file. A file's own name and declared type are not used anywhere.
 */
const parser = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOCUMENT_BYTES,
    files: FILE_FIELDS.length,
    fields: 5,
    fieldSize: 512,
    fieldNameSize: 50,
    parts: FILE_FIELDS.length + 6,
    headerPairs: 30,
  },
}).fields(FILE_FIELDS.map((name) => ({ name, maxCount: 1 })));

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
          ? `Unexpected file field. Send ${FILE_FIELDS.join(' and ')} only.`
          : 'The upload is not valid.';
      next(new AppError('VALIDATION_ERROR', message, { errors: [{ path: field, message }] }));
      return;
    }
    // A broken or cut-off multipart body is the client's mistake, not a server failure.
    next(new AppError('VALIDATION_ERROR', 'The upload could not be read.'));
  });
}

/** The signed-in driver's id. `authenticate` and `requireUserRole` run first, so a miss is a wiring mistake: fail closed. */
function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

/** The text fields of the multipart body as a plain object, so the schema sees only what was sent. */
function plainFields(req: Request, _res: Response, next: NextFunction): void {
  req.body = Object.assign({}, req.body) as unknown;
  next();
}

/**
 * KYC documents of the signed-in driver. Everything is about the owner of the access token: there is no
 * driver id anywhere in a path or body.
 */
export function createDriverDocumentsRouter({
  documents,
  authenticate,
  limiter,
  uploadsPerHour,
}: DriverDocumentsRouterDependencies): Router {
  const router = Router();
  const driversOnly = requireUserRole('driver');
  const fieldsSchema = uploadDocumentFieldsSchema();

  router.get(
    '/driver/document-types',
    authenticate,
    driversOnly,
    validate({ query: typesQuerySchema }),
    async (req, res) => {
      const { applies_to: appliesTo } = req.query as unknown as z.output<typeof typesQuerySchema>;
      res
        .status(200)
        .json(successBody(await documents.listTypes(currentUserId(req.auth), appliesTo), 'OK'));
    },
  );
  router.get('/driver/documents', authenticate, driversOnly, async (req, res) => {
    res.status(200).json(successBody(await documents.list(currentUserId(req.auth)), 'OK'));
  });

  const uploadLimit = createRouteLimit(limiter, {
    name: 'driver-document-upload',
    limit: uploadsPerHour,
    windowSeconds: 3600,
    key: (req) => currentUserId(req.auth),
  });

  /** One handler for both: the driver's own documents and the documents of one of their vehicles. */
  const handleUpload: RequestHandler = async (req, res) => {
    const files = (req.files ?? {}) as Partial<
      Record<(typeof FILE_FIELDS)[number], Express.Multer.File[]>
    >;
    const front = files.file_front?.[0];
    if (!front) {
      throw new AppError('VALIDATION_ERROR', 'The front of the document is required.', {
        errors: [{ path: 'file_front', message: 'The front of the document is required' }],
      });
    }
    const result = await documents.upload({
      userId: currentUserId(req.auth),
      fields: req.body as UploadDocumentFields,
      front: front.buffer,
      back: files.file_back?.[0]?.buffer,
      side: files.file_side?.[0]?.buffer,
      interior: files.file_interior?.[0]?.buffer,
      vehicleId: req.params['vehicleId'] as string | undefined,
    });
    res
      .status(201)
      .json(
        successBody(
          { ...result.document, submittedForReview: result.submittedForReview },
          'Document uploaded',
        ),
      );
  };

  router.post(
    '/driver/documents',
    limitRequestSize,
    authenticate,
    driversOnly,
    uploadLimit,
    readUpload,
    plainFields,
    validate({ body: fieldsSchema }),
    handleUpload,
  );

  router.post(
    '/driver/vehicles/:vehicleId/documents',
    limitRequestSize,
    authenticate,
    driversOnly,
    // The id is checked before the body is read, so a malformed path costs nothing.
    validate({ params: vehicleParamsSchema }),
    uploadLimit,
    readUpload,
    plainFields,
    validate({ body: fieldsSchema }),
    handleUpload,
  );

  router.put(
    '/driver/documents/:documentId/correction',
    authenticate,
    driversOnly,
    validate({ params: documentParamsSchema, body: correctionBodySchema }),
    async (req, res) => {
      const result = await documents.saveCorrection(
        currentUserId(req.auth),
        req.params['documentId'] as string,
        req.body as DocumentCorrectionInput,
      );
      res.status(200).json(successBody(result, 'Document correction saved for review'));
    },
  );
  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database or storage. Never serves requests. */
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
