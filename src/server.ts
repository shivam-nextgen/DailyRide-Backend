import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';

const DEFAULT_PORT = 3000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

/** Starts the HTTP server. Rejects if the port cannot be bound (for example EADDRINUSE). */
export function startServer(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createApp().listen(port);
    server.once('listening', () => {
      server.off('error', reject);
      resolve(server);
    });
    server.once('error', reject);
  });
}

/** Stops accepting connections and waits for in-flight requests to finish. */
export function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeIdleConnections();
  });
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT value: ${raw}`);
  }
  return port;
}

async function main(): Promise<void> {
  const port = parsePort(process.env['PORT']);
  const server = await startServer(port);
  console.info(`Server listening on port ${String(port)}`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`${signal} received, shutting down`);
    const timer = setTimeout(() => {
      console.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    stopServer(server)
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        console.error('Error during shutdown', err);
        process.exit(1);
      });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

// Run only when executed directly, so tests can import this module without side effects.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error('Failed to start server', err);
    process.exit(1);
  });
}
