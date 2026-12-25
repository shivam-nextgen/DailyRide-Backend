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
import { createRouteLimit } from '../../middlewares/rate-limit.js';
import { validate } from '../../middlewares/validate.js';
import type { RateLimiter } from '../../services/rate-limiter.js';
import { UserRole } from '../../types/enums.js';
import { successBody } from '../../utils/response.js';
import { MAX_PROFILE_PHOTO_BYTES, type ProfileService } from './profile.service.js';
import {
  updateLanguageBodySchema,
  updateProfileBodySchema,
  updateProfileFieldsSchema,
  type UpdateLanguageBody,
  type UpdateProfileBody,
} from './users.validation.js';

export interface UsersRouterDependencies {
  profile: ProfileService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
  /** Signs a rotated access token when switching between enabled roles on the same account. */
  signAccessToken?: (claims: {
    userId: string;
    role: UserRole;
    sessionId: string;
  }) => Promise<{ token: string; expiresInSeconds: number }>;
  /** Optional rate limiter applied only to multipart photo uploads on `PUT /users/me`. */
  limiter?: RateLimiter;
  /** Max profile photo uploads per user per hour when `limiter` is provided. */
  uploadsPerHour?: number;
}

const roleSwitchBodySchema = z.object({ role: UserRole.schema }).strict();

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

/** The signed-in user's id. `authenticate` runs first, so a missing principal is a wiring mistake: fail closed. */
function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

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
 * Endpoints for the signed-in passenger or driver's own account. Routes only wire middleware and call the
 * service. There is no user id in any path: `/users/me` always means the owner of the access token.
 */
export function createUsersRouter({
  profile,
  authenticate,
  signAccessToken,
  limiter,
  uploadsPerHour = 20,
}: UsersRouterDependencies): Router {
  const router = Router();
  const updateBody = updateProfileBodySchema();
  const updateFields = updateProfileFieldsSchema();
  const validateJsonBody = validate({ body: updateBody });
  const validateMultipartFields = validate({ body: updateFields });
  const uploadLimit = limiter
    ? createRouteLimit(limiter, {
        name: 'profile-photo-upload',
        limit: uploadsPerHour,
        windowSeconds: 3600,
        key: (req) => currentUserId(req.auth),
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

  router.get('/users/me', authenticate, async (req, res) => {
    res.status(200).json(successBody(await profile.get(currentUserId(req.auth)), 'OK'));
  });

  router.put(
    '/users/me',
    authenticate,
    limitPhotoRequestSize,
    maybeLimitPhotoUpload,
    readOptionalProfilePhoto,
    validateProfileUpdate,
    async (req, res) => {
      const result = await profile.update(
        currentUserId(req.auth),
        req.body as UpdateProfileBody,
        req.file?.buffer,
      );
      res.status(200).json(successBody(result, 'Profile updated'));
    },
  );

  router.put(
    '/users/me/language',
    authenticate,
    validate({ body: updateLanguageBodySchema }),
    async (req, res) => {
      const { language } = req.body as UpdateLanguageBody;
      const result = await profile.setLanguage(currentUserId(req.auth), language);
      res.status(200).json(successBody(result, 'Language updated'));
    },
  );

  router.post(
    '/users/me/roles/enable',
    authenticate,
    validate({ body: roleSwitchBodySchema }),
    async (req, res) => {
      const { role } = req.body as z.output<typeof roleSwitchBodySchema>;
      const result = await profile.enableRole(currentUserId(req.auth), role);
      res.status(200).json(successBody(result, `${role} role enabled`));
    },
  );

  router.post(
    '/users/me/switch-role',
    authenticate,
    validate({ body: roleSwitchBodySchema }),
    async (req, res) => {
      if (req.auth?.kind !== 'user') {
        throw new AppError('UNAUTHORIZED', 'Authentication required');
      }
      if (!signAccessToken) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Role switching is not configured.');
      }
      const { role } = req.body as z.output<typeof roleSwitchBodySchema>;
      const updatedProfile = await profile.assertRoleEnabled(req.auth.userId, role);
      const signed = await signAccessToken({
        userId: req.auth.userId,
        role,
        sessionId: req.auth.sessionId,
      });
      res.status(200).json(
        successBody(
          {
            accessToken: signed.token,
            tokenType: 'Bearer',
            expiresInSeconds: signed.expiresInSeconds,
            activeRole: role,
            roles: updatedProfile.roles,
            profile: updatedProfile,
          },
          'Active role switched',
        ),
      );
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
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
