import { createServer } from 'node:net';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { startServer, stopServer } from '../../src/server.js';

describe('Express app smoke test', () => {
  it('responds to GET /health with the success envelope', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'OK', data: { status: 'up' } });
  });

  it('does not advertise the framework', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('server startup', () => {
  it('starts on a free port and stops cleanly', async () => {
    const server = await startServer(0);
    expect(server.listening).toBe(true);
    await stopServer(server);
    expect(server.listening).toBe(false);
  });

  it('rejects instead of crashing when the port is already in use', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const address = blocker.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(startServer(port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});
