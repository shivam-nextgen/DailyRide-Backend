import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import multer, { MulterError } from 'multer';
import { AppError } from '@/errors/app-error.js';
import { createRouteLimit, getAuthenticatedUserId, validate } from '@/middlewares/index.js';
import { createUsersController } from '../controllers/users.controller.js';
import type { UsersRouterDependencies } from '../interfaces/users.interface.js';
import { MAX_PROFILE_PHOTO_BYTES } from '../services/profile.service.js';
import {
  roleSwitchBodySchema,
  updateLanguageBodySchema,
  updateProfileBodySchema,
  updateProfileFieldsSchema,
} from '../validations/users.validation.js';

const PHOTO_FIELD = 'photo';
/** One photo plus room for text fields and multipart framing. */
const MAX_REQUEST_BYTES = MAX_PROFILE_PHOTO_BYTES + 64 * 1024;

const parsePhoto = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PROFILE_PHOTO_BYTES,
    files: 1,
    fields: 5,
    fieldSize: 512,
    fieldNameSize: 50,
    parts: 6,
    headerPairs: 30,
  },
}).single(PHOTO_FIELD);

function limitPhotoRequestSize(req: Request, _res: Response, next: NextFunction): void {
  if (!req.is('multipart/form-data')) {
    next();
    return;
  }
  const announced = Number(req.headers['content-length']);
  if (Number.isFinite(announced) && announced > MAX_REQUEST_BYTES) {
    next(new AppError('PAYLOAD_TOO_LARGE', 'The upload is too large.'));
    return;
  }
  next();
}

function readOptionalProfilePhoto(req: Request, res: Response, next: NextFunction): void {
  if (!req.is('multipart/form-data')) {
    next();
    return;
  }
  parsePhoto(req, res, (error: unknown) => {
    if (!error) {
      req.body = Object.assign({}, req.body) as unknown;
      next();
      return;
    }
    if (error instanceof MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        next(
          new AppError(
            'PAYLOAD_TOO_LARGE',
            `The profile photo is larger than ${String(MAX_PROFILE_PHOTO_BYTES / 1024 / 1024)} MB.`,
          ),
        );
        return;
      }
      const field = error.field ?? PHOTO_FIELD;
      const message =
        error.code === 'LIMIT_UNEXPECTED_FILE'
          ? `Unexpected file field. Send ${PHOTO_FIELD} only.`
          : 'The upload is not valid.';
      next(new AppError('VALIDATION_ERROR', message, { errors: [{ path: field, message }] }));
      return;
    }
    next(new AppError('VALIDATION_ERROR', 'The upload could not be read.'));
  });
}

/**
 * Flat Express router for the signed-in passenger or driver's own account endpoints.
 * There is no user ID in any path: `/users/me` always resolves to the access-token subject.
 */
export function createUsersRouter({
  profile,
  authenticate,
  signAccessToken,
  limiter,
  uploadsPerHour = 20,
}: UsersRouterDependencies): Router {
  const router = Router();
  const controller = createUsersController({
    profile,
    ...(signAccessToken ? { signAccessToken } : {}),
  });
  const updateBody = updateProfileBodySchema();
  const updateFields = updateProfileFieldsSchema();
  const validateJsonBody = validate({ body: updateBody });
  const validateMultipartFields = validate({ body: updateFields });
  const uploadLimit = limiter
    ? createRouteLimit(limiter, {
        name: 'profile-photo-upload',
        limit: uploadsPerHour,
        windowSeconds: 3600,
        key: (req) => getAuthenticatedUserId(req),
      })
    : undefined;

  const maybeLimitPhotoUpload: RequestHandler = (req, res, next) => {
    if (!req.is('multipart/form-data') || !uploadLimit) {
      next();
      return;
    }
    uploadLimit(req, res, next);
  };

  const validateProfileUpdate: RequestHandler = (req, res, next) => {
    if (req.is('multipart/form-data')) {
      validateMultipartFields(req, res, next);
      return;
    }
    validateJsonBody(req, res, next);
  };

  router.get('/users/me', authenticate, controller.getMyProfile);

  router.put(
    '/users/me',
    authenticate,
    limitPhotoRequestSize,
    maybeLimitPhotoUpload,
    readOptionalProfilePhoto,
    validateProfileUpdate,
    controller.updateMyProfile,
  );

  router.put(
    '/users/me/language',
    authenticate,
    validate({ body: updateLanguageBodySchema }),
    controller.updateMyLanguage,
  );

  router.post(
    '/users/me/roles/enable',
    authenticate,
    validate({ body: roleSwitchBodySchema }),
    controller.enableRole,
  );

  router.post(
    '/users/me/switch-role',
    authenticate,
    validate({ body: roleSwitchBodySchema }),
    controller.switchRole,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
export function inertUsersDependencies(): UsersRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert users dependencies cannot handle requests');
  };
  return {
    profile: {
      get: unavailable,
      update: unavailable,
      setLanguage: unavailable,
      enableRole: unavailable,
      assertRoleEnabled: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert users dependencies cannot handle requests'));
    },
  };
}
