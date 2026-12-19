import type { RequestHandler } from 'express';
import { actorFromPrincipal, runWithActor } from '../modules/audit/actor.js';

/**
 * Makes the authenticated caller available as the audit actor for the rest of the request.
 * Mount it right after the authentication middleware. Anonymous requests continue without an
 * actor, and any attempt to write an audit entry then fails loudly instead of recording nobody.
 */
export const actorContext: RequestHandler = (req, _res, next) => {
  if (!req.auth) return next();
  runWithActor(actorFromPrincipal(req.auth, req.ip), next);
};
