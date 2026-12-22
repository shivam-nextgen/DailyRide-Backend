import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { createAccessTokenService } from '../../../src/modules/auth/access-token.js';
import {
  extractHandshakeToken,
  isSocketOriginAllowed,
  rideRoom,
  SocketConnectionTracker,
  userRoom,
} from '../../../src/realtime/rooms.js';
import {
  createSocketAuthMiddleware,
  type AuthenticatedSocketData,
} from '../../../src/realtime/socket-server.js';

const SECRET = 'test-socket-jwt-secret-value-at-least-32-chars';

describe('realtime room helpers & origin policy (G01)', () => {
  it('formats canonical room names and extracts handshake tokens safely', () => {
    expect(userRoom('u1')).toBe('user:u1');
    expect(rideRoom('r1')).toBe('ride:r1');
    expect(extractHandshakeToken({ auth: { token: ' tok1 ' } })).toBe('tok1');
    expect(extractHandshakeToken({ authorizationHeader: 'Bearer tok2' })).toBe('tok2');
    expect(extractHandshakeToken({ authorizationHeader: 'Basic abc' })).toBeNull();
    expect(extractHandshakeToken({})).toBeNull();
  });

  it('enforces exact origin allowlist while allowing no-origin mobile clients', () => {
    const allowed = ['https://app.dailyride.in', 'https://admin.dailyride.in'];
    expect(isSocketOriginAllowed(undefined, allowed)).toBe(true);
    expect(isSocketOriginAllowed('https://app.dailyride.in', allowed)).toBe(true);
    expect(isSocketOriginAllowed('https://evil.example.com', allowed)).toBe(false);
    expect(isSocketOriginAllowed('*', allowed)).toBe(false);
  });

  it('enforces global and per-user connection caps with idempotent release', () => {
    const tracker = new SocketConnectionTracker({ maxTotal: 3, maxPerUser: 2 });
    expect(tracker.tryAcquire('s1', 'u1')).toEqual({ allowed: true });
    expect(tracker.tryAcquire('s2', 'u1')).toEqual({ allowed: true });
    expect(tracker.tryAcquire('s3', 'u1')).toEqual({ allowed: false, reason: 'user_limit' });
    expect(tracker.tryAcquire('s3', 'u2')).toEqual({ allowed: true });
    expect(tracker.tryAcquire('s4', 'u3')).toEqual({ allowed: false, reason: 'global_limit' });
    expect(tracker.stats()).toEqual({ total: 3, uniqueUsers: 2 });

    tracker.release('s1');
    tracker.release('s1'); // idempotent double release
    expect(tracker.stats()).toEqual({ total: 2, uniqueUsers: 2 });
    expect(tracker.tryAcquire('s4', 'u1')).toEqual({ allowed: true });
  });
});

describe('createSocketAuthMiddleware (G01)', () => {
  it('accepts valid non-revoked access token and rejects missing/revoked/bad-origin handshakes', async () => {
    const accessTokens = createAccessTokenService({ secret: SECRET, ttlSeconds: 900 });
    const userId = new Types.ObjectId().toHexString();
    const sessionId = new Types.ObjectId().toHexString();
    const { token } = await accessTokens.sign({ userId, role: 'passenger', sessionId });
    const revokedSet = new Set<string>();
    const tracker = new SocketConnectionTracker({ maxTotal: 10, maxPerUser: 1 });
    const middleware = createSocketAuthMiddleware({
      accessTokens,
      revocations: { isRevoked: (sid) => Promise.resolve(revokedSet.has(sid)) },
      tracker,
      allowedOrigins: ['https://app.dailyride.in'],
    });

    // Bad origin rejected.
    const nextOrigin = jest.fn();
    await middleware(
      {
        id: 's0',
        handshake: { auth: { token }, headers: { origin: 'https://evil.test' } },
        data: {},
      },
      nextOrigin,
    );
    expect(nextOrigin).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'FORBIDDEN_ORIGIN' }),
    );

    // Missing token rejected.
    const nextMissing = jest.fn();
    await middleware({ id: 's1', handshake: {}, data: {} }, nextMissing);
    expect(nextMissing).toHaveBeenCalledWith(expect.objectContaining({ message: 'UNAUTHORIZED' }));

    // Valid token accepted and populates socket.data.auth.
    const validSocket = {
      id: 's2',
      handshake: { auth: { token }, headers: { origin: 'https://app.dailyride.in' } },
      data: {} as Partial<AuthenticatedSocketData>,
    };
    const nextOk = jest.fn();
    await middleware(validSocket, nextOk);
    expect(nextOk).toHaveBeenCalledWith();
    expect(validSocket.data.auth?.userId).toBe(userId);

    // Per-user cap blocks second concurrent socket for same user.
    const nextCap = jest.fn();
    await middleware({ id: 's3', handshake: { auth: { token } }, data: {} }, nextCap);
    expect(nextCap).toHaveBeenCalledWith(expect.objectContaining({ message: 'CONNECTION_LIMIT' }));

    // Revoked session rejected.
    tracker.release('s2');
    revokedSet.add(sessionId);
    const nextRevoked = jest.fn();
    await middleware({ id: 's4', handshake: { auth: { token } }, data: {} }, nextRevoked);
    expect(nextRevoked).toHaveBeenCalledWith(expect.objectContaining({ message: 'UNAUTHORIZED' }));
  });
});
