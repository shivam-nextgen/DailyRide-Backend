import { createServer, type Server } from 'node:http';
import { Types } from 'mongoose';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { createLogger } from '../../src/config/logger.js';
import { createAccessTokenService } from '../../src/modules/auth/access-token.js';
import { RIDES_NAMESPACE, userRoom } from '../../src/realtime/rooms.js';
import { createRealtimeServer, type RealtimeServer } from '../../src/realtime/socket-server.js';

const SECRET = 'integration-socket-secret-value-32-chars-min';

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
    });
  });
}

describe('Socket.IO /rides server integration (G01)', () => {
  let httpServer: Server;
  let realtime: RealtimeServer;
  let port: number;
  const accessTokens = createAccessTokenService({ secret: SECRET, ttlSeconds: 900 });
  const clients: ClientSocket[] = [];

  beforeEach(async () => {
    httpServer = createServer();
    realtime = createRealtimeServer({
      httpServer,
      accessTokens,
      revocations: { isRevoked: () => Promise.resolve(false) },
      allowedOrigins: ['https://app.dailyride.in'],
      logger: createLogger({ level: 'silent' }),
      maxConnectionsPerUser: 2,
    });
    port = await listen(httpServer);
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.disconnect();
    await realtime.close();
    if (httpServer.listening) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('rejects unauthenticated handshakes', async () => {
    const client = createClient(`http://127.0.0.1:${String(port)}${RIDES_NAMESPACE}`, {
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(client);

    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => reject(new Error('should not connect')));
      client.once('connect_error', (err) => {
        expect(err.message).toBe('UNAUTHORIZED');
        resolve();
      });
    });
  });

  it('authenticates valid token, joins user room, and emits shutdown on close', async () => {
    const userId = new Types.ObjectId().toHexString();
    const { token } = await accessTokens.sign({
      userId,
      role: 'passenger',
      sessionId: new Types.ObjectId().toHexString(),
    });

    const client = createClient(`http://127.0.0.1:${String(port)}${RIDES_NAMESPACE}`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });
    clients.push(client);

    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('connect_error', reject);
    });

    const roomSockets = await realtime.ridesNamespace.in(userRoom(userId)).fetchSockets();
    expect(roomSockets).toHaveLength(1);

    const shutdownReceived = new Promise<void>((resolve) => {
      client.once('server:shutdown', () => resolve());
    });
    await realtime.close();
    await shutdownReceived;
    expect(realtime.tracker.stats().total).toBe(0);
  });
});
