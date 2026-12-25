import type { z } from 'zod';
import type {
  AuthenticatedSocketData,
  RoomSocketLike,
  SocketAck,
  SocketEventRateLimit,
} from '../interfaces/realtime.interface.js';

/** Extracts authenticated socket user claims or returns `undefined` if unauthenticated. */
export function getSocketAuth(socket: Pick<RoomSocketLike, 'data'>) {
  return socket.data.auth;
}

/**
 * Registers a hardened user-authenticated Socket.IO event handler with uniform auth verification,
 * Zod payload validation, optional per-event rate limiting, and structured ack responses.
 */
export function registerValidatedEvent<TSchema extends z.ZodTypeAny, TData = undefined>(options: {
  socket: RoomSocketLike;
  event: string;
  schema?: TSchema;
  invalidPayloadReason?: string;
  rateLimit?: SocketEventRateLimit;
  handler: (ctx: {
    auth: AuthenticatedSocketData['auth'];
    payload: z.output<TSchema>;
  }) => Promise<SocketAck<TData>> | SocketAck<TData>;
}): void {
  const {
    socket,
    event,
    schema,
    invalidPayloadReason = 'invalid_payload',
    rateLimit,
    handler,
  } = options;

  socket.on(event, (rawPayload: unknown, ack?: (response: SocketAck<TData>) => void) => {
    const respond = (payload: SocketAck<TData>) => {
      ack?.(payload);
    };

    const auth = getSocketAuth(socket);
    if (!auth) {
      respond({ ok: false, reason: 'unauthorized' } as SocketAck<TData>);
      return;
    }

    let parsedPayload: unknown = rawPayload;
    if (schema) {
      const parsed = schema.safeParse(rawPayload);
      if (!parsed.success) {
        respond({ ok: false, reason: invalidPayloadReason } as SocketAck<TData>);
        return;
      }
      parsedPayload = parsed.data;
    }

    void (async () => {
      if (rateLimit) {
        const decision = await rateLimit.limiter.consume(
          `socket:${rateLimit.name}:${auth.userId}`,
          {
            limit: rateLimit.limit,
            windowSeconds: rateLimit.windowSeconds,
          },
        );
        if (!decision.allowed) {
          respond({ ok: false, reason: 'rate_limited' } as SocketAck<TData>);
          return;
        }
      }

      const result = await handler({ auth, payload: parsedPayload as z.output<TSchema> });
      respond(result);
    })().catch(() => {
      respond({ ok: false, reason: 'internal_error' } as SocketAck<TData>);
    });
  });
}
