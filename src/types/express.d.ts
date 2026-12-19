import type { Principal } from './auth.js';

declare global {
  namespace Express {
    interface Request {
      /** Authenticated caller. Undefined for anonymous requests, so protected routes fail closed. */
      auth?: Principal;
    }
  }
}

export {};
