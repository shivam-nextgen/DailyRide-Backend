import { Router, type RequestHandler } from 'express';
import { validate } from '../../middlewares/validate.js';
import { AppError } from '../../errors/app-error.js';
import { successBody } from '../../utils/response.js';
import type { ProfileService } from './profile.service.js';
import {
  updateLanguageBodySchema,
  updateProfileBodySchema,
  type UpdateLanguageBody,
  type UpdateProfileBody,
} from './users.validation.js';

export interface UsersRouterDependencies {
  profile: ProfileService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
}

/** The signed-in user's id. `authenticate` runs first, so a missing principal is a wiring mistake: fail closed. */
function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

/**
 * Endpoints for the signed-in passenger or driver's own account. Routes only wire middleware and call the
 * service. There is no user id in any path: `/users/me` always means the owner of the access token.
 */
export function createUsersRouter({ profile, authenticate }: UsersRouterDependencies): Router {
  const router = Router();
  const updateBody = updateProfileBodySchema();

  router.get('/users/me', authenticate, async (req, res) => {
    res.status(200).json(successBody(await profile.get(currentUserId(req.auth)), 'OK'));
  });

  router.put('/users/me', authenticate, validate({ body: updateBody }), async (req, res) => {
    const result = await profile.update(currentUserId(req.auth), req.body as UpdateProfileBody);
    res.status(200).json(successBody(result, 'Profile updated'));
  });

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

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
export function inertUsersDependencies(): UsersRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert users dependencies cannot handle requests');
  };
  return {
    profile: { get: unavailable, update: unavailable, setLanguage: unavailable },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert users dependencies cannot handle requests'));
    },
  };
}
