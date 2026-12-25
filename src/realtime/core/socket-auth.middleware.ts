import type { AccessTokenService, SessionRevocations } from '@/modules/auth/index.js';
import type {
  AdminAuthenticatedSocketData,
  AdminNamespaceAuthDeps,
  AuthenticatedSocketData,
  ConnectionTracker,
  SocketHandshakeLike,
} from '../interfaces/realtime.interface.js';
import { extractHandshakeToken, isSocketOriginAllowed } from './rooms.js';

interface HandshakeVerificationResult<TPrincipal> {
  allowed: true;
  principal: TPrincipal;
  trackerKey: string;
}

function createHandshakeGuard<TData extends object, TPrincipal>(deps: {
  tracker: ConnectionTracker;
  allowedOrigins: readonly string[];
  verifyToken: (token: string) => Promise<HandshakeVerificationResult<TPrincipal> | null>;
  assignPrincipal: (data: Partial<TData>, principal: TPrincipal) => void;
}) {
  return async (
    socket: {
      id: string;
      handshake: SocketHandshakeLike;
      data: Partial<TData>;
    },
    next: (err?: Error) => void,
  ): Promise<void> => {
    try {
      const originHeader = socket.handshake.headers?.origin;
      const origin = typeof originHeader === 'string' ? originHeader : undefined;
      if (!isSocketOriginAllowed(origin, deps.allowedOrigins)) {
        next(new Error('FORBIDDEN_ORIGIN'));
        return;
      }

      const token = extractHandshakeToken({
        auth: socket.handshake.auth,
        authorizationHeader: socket.handshake.headers?.authorization,
      });
      if (!token) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const verified = await deps.verifyToken(token);
      if (!verified?.allowed) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const acquired = deps.tracker.tryAcquire(socket.id, verified.trackerKey);
      if (!acquired.allowed) {
        next(new Error(acquired.reason === 'global_limit' ? 'SERVER_BUSY' : 'CONNECTION_LIMIT'));
        return;
      }

      deps.assignPrincipal(socket.data, verified.principal);
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  };
}

/**
 * Pure Socket.IO authentication middleware for passenger/driver handshakes.
 * Validates origin allowlist, JWT signature/audience, Redis session revocation, and connection caps.
 */
export function createSocketAuthMiddleware(deps: {
  accessTokens: Pick<AccessTokenService, 'verify'>;
  revocations: Pick<SessionRevocations, 'isRevoked'>;
  tracker: ConnectionTracker;
  allowedOrigins: readonly string[];
}) {
  return createHandshakeGuard<
    AuthenticatedSocketData,
    Awaited<ReturnType<typeof deps.accessTokens.verify>>
  >({
    tracker: deps.tracker,
    allowedOrigins: deps.allowedOrigins,
    async verifyToken(token) {
      const claims = await deps.accessTokens.verify(token);
      if (await deps.revocations.isRevoked(claims.sessionId)) return null;
      return { allowed: true, principal: claims, trackerKey: claims.userId };
    },
    assignPrincipal(data, claims) {
      data.auth = claims;
    },
  });
}

/**
 * Pure Socket.IO authentication middleware for the `/admin` ops namespace using `AdminTokenService`.
 * Keeps admin JWT verification and connection limits strictly separated from end-user tokens.
 */
export function createAdminSocketAuthMiddleware(deps: AdminNamespaceAuthDeps) {
  return createHandshakeGuard<
    AdminAuthenticatedSocketData,
    { adminId: string; tokenVersion: number }
  >({
    tracker: deps.tracker,
    allowedOrigins: deps.allowedOrigins,
    async verifyToken(token) {
      const claims = await deps.adminTokens.verify(token);
      return {
        allowed: true,
        principal: { adminId: claims.adminId, tokenVersion: claims.tokenVersion },
        trackerKey: `admin:${claims.adminId}`,
      };
    },
    assignPrincipal(data, adminAuth) {
      data.adminAuth = adminAuth;
    },
  });
}
