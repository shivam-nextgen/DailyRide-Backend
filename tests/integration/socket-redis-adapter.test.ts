import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { createLogger } from '../../src/config/logger.js';
import { createAccessTokenService } from '../../src/modules/auth/access-token.js';
import { RIDES_NAMESPACE, userRoom } from '../../src/realtime/rooms.js';
import { createRealtimeServer, type RealtimeServer } from '../../src/realtime/socket-server.js';
import { buildTestEnv } from '../support/database.js';

const SECRET = 'cross-instance-socket-secret-32-chars-min';
const KEY_PREFIX = `dailyride:test:g02:${randomBytes(4).toString('hex')}`;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
    });
  });
}

describe('Socket.IO Redis adapter cross-instance delivery (G02)', () => {
  let httpA: Server;
  let httpB: Server;
  let rtA: RealtimeServer;
  let rtB: RealtimeServer;
  let portA: number;
  let client: ClientSocket | undefined;
  const accessTokens = createAccessTokenService({ secret: SECRET, ttlSeconds: 900 });

  beforeAll(async () => {
    await connectRedis(buildTestEnv());
    httpA = createServer();
    httpB = createServer();
    const logger = createLogger({ level: 'silent' });
    const revocations = { isRevoked: () => Promise.resolve(false) };

    rtA = createRealtimeServer({
      httpServer: httpA,
      accessTokens,
      revocations,
      allowedOrigins: [],
      redisAdapter: { redis: getRedis(), keyPrefix: KEY_PREFIX },
      logger,
    });
    rtB = createRealtimeServer({
      httpServer: httpB,
      accessTokens,
      revocations,
      allowedOrigins: [],
      redisAdapter: { redis: getRedis(), keyPrefix: KEY_PREFIX },
      logger,
    });
    portA = await listen(httpA);
    await listen(httpB);
  });

  afterAll(async () => {
    client?.disconnect();
    await rtA.close();
    await rtB.close();
    await new Promise<void>((resolve) => httpA.close(() => resolve()));
    await new Promise<void>((resolve) => httpB.close(() => resolve()));
    await disconnectRedis();
  });

  it('delivers room events emitted on instance B to a socket connected to instance A', async () => {
    const userId = new Types.ObjectId().toHexString();
    const { token } = await accessTokens.sign({
      userId,
      role: 'passenger',
      sessionId: new Types.ObjectId().toHexString(),
    });

    client = createClient(`http://127.0.0.1:${String(portA)}${RIDES_NAMESPACE}`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });

    await new Promise<void>((resolve, reject) => {
      client!.once('connect', () => resolve());
      client!.once('connect_error', reject);
    });

    const received = new Promise<{ bookingId: string }>((resolve) => {
      client!.once('booking:update', (payload: { bookingId: string }) => resolve(payload));
    });

    rtB.ridesNamespace.to(userRoom(userId)).emit('booking:update', { bookingId: 'b_cross_1' });
    expect(await received).toEqual({ bookingId: 'b_cross_1' });
  });
});
