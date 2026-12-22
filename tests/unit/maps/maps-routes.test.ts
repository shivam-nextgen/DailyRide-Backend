import { jest } from '@jest/globals';
import type { Request, RequestHandler, Response } from 'express';
import { AppError } from '../../../src/errors/app-error.js';
import { createMapsRouter } from '../../../src/modules/maps/maps.routes.js';
import type { MapsService } from '../../../src/modules/maps/maps.service.js';
import { InMemoryRateLimiter } from '../../../src/services/rate-limiter.js';

interface RouteLayer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: { handle: RequestHandler }[];
  };
}

function getHandlers(router: ReturnType<typeof createMapsRouter>, method: string, path: string) {
  const stack = (router as unknown as { stack: RouteLayer[] }).stack;
  const layer = stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
  return layer.route.stack.map((s) => s.handle);
}

async function runRoute(
  handlers: readonly RequestHandler[],
  reqInit: Partial<Request>,
): Promise<{ status: number; body: unknown; error?: unknown }> {
  const req = {
    params: {},
    query: {},
    body: {},
    headers: {},
    ip: '127.0.0.1',
    ...reqInit,
  } as Request;

  let status = 200;
  let body: unknown;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  for (const handler of handlers) {
    let nextCalled = false;
    let capturedError: unknown;
    const next = (err?: unknown) => {
      if (err !== undefined) {
        capturedError = err;
        return;
      }
      nextCalled = true;
    };
    try {
      await handler(req, res, next);
    } catch (err) {
      return { status, body, error: err };
    }
    if (capturedError !== undefined) return { status, body, error: capturedError };
    if (!nextCalled) break;
  }
  return { status, body };
}

describe('maps router wiring', () => {
  const userAuth: RequestHandler = (req, _res, next) => {
    req.auth = {
      kind: 'user',
      userId: '507f1f77bcf86cd799439011' as never,
      role: 'passenger',
      sessionId: 'sess-1',
    };
    next();
  };

  const makeMaps = () => {
    const autocomplete = jest
      .fn<MapsService['autocomplete']>()
      .mockResolvedValue([{ placeId: 'p1', description: 'Surat', mainText: 'Surat' }]);
    const getPlaceDetails = jest.fn<MapsService['getPlaceDetails']>().mockResolvedValue({
      placeId: 'p1',
      name: 'Surat',
      address: 'Surat, Gujarat',
      location: [72.8407, 21.2049],
    });
    const reverseGeocode = jest.fn<MapsService['reverseGeocode']>().mockResolvedValue({
      placeId: 'p1',
      address: 'Surat, Gujarat',
      location: [72.8407, 21.2049],
    });
    const service: MapsService = { autocomplete, getPlaceDetails, reverseGeocode };
    return { service, autocomplete, getPlaceDetails, reverseGeocode };
  };

  it('requires authentication before hitting rate limiter or service', async () => {
    const { service, autocomplete } = makeMaps();
    const denyAuth: RequestHandler = (_req, _res, next) => {
      next(new AppError('UNAUTHORIZED', 'Authentication required'));
    };
    const router = createMapsRouter({
      maps: service,
      authenticate: denyAuth,
      limiter: new InMemoryRateLimiter(),
      rateLimitPerMinute: 10,
    });
    const out = await runRoute(getHandlers(router, 'get', '/maps/autocomplete'), {
      query: { q: 'Surat' },
    });
    expect(out.error).toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
    expect(autocomplete).not.toHaveBeenCalled();
  });

  it('rate limits per authenticated user and rejects excess requests with 429', async () => {
    const { service, autocomplete } = makeMaps();
    const router = createMapsRouter({
      maps: service,
      authenticate: userAuth,
      limiter: new InMemoryRateLimiter(),
      rateLimitPerMinute: 1,
    });
    const handlers = getHandlers(router, 'get', '/maps/autocomplete');

    const first = await runRoute(handlers, { query: { q: 'Surat' } });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      success: true,
      message: 'OK',
      data: [{ placeId: 'p1', description: 'Surat', mainText: 'Surat' }],
    });

    const second = await runRoute(handlers, { query: { q: 'Vesu' } });
    expect(second.error).toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
    expect(autocomplete).toHaveBeenCalledTimes(1);
  });

  it('serves place details and reverse geocode with validated params/query', async () => {
    const { service, getPlaceDetails, reverseGeocode } = makeMaps();
    const router = createMapsRouter({
      maps: service,
      authenticate: userAuth,
      limiter: new InMemoryRateLimiter(),
      rateLimitPerMinute: 10,
    });

    const place = await runRoute(getHandlers(router, 'get', '/maps/place/:placeId'), {
      params: { placeId: '  p1  ' },
      query: { session_token: 'session-12345' },
    });
    expect(place.status).toBe(200);
    expect(getPlaceDetails).toHaveBeenCalledWith('p1', { session_token: 'session-12345' });

    const geo = await runRoute(getHandlers(router, 'get', '/maps/reverse-geocode'), {
      query: { lat: '21.2049', lng: '72.8407' },
    });
    expect(geo.status).toBe(200);
    expect(reverseGeocode).toHaveBeenCalledWith({ lat: 21.2049, lng: 72.8407 });
  });

  it('refuses admin principals with 403 before rate limiting or calling the service', async () => {
    const { service, reverseGeocode } = makeMaps();
    const adminAuth: RequestHandler = (req, _res, next) => {
      req.auth = {
        kind: 'admin',
        adminId: '507f1f77bcf86cd799439011' as never,
        roleId: '507f1f77bcf86cd799439012',
        permissions: new Set(),
      };
      next();
    };
    const router = createMapsRouter({
      maps: service,
      authenticate: adminAuth,
      limiter: new InMemoryRateLimiter(),
      rateLimitPerMinute: 10,
    });
    const out = await runRoute(getHandlers(router, 'get', '/maps/reverse-geocode'), {
      query: { lat: '21.2', lng: '72.8' },
    });
    expect(out.error).toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
    expect(reverseGeocode).not.toHaveBeenCalled();
  });
});
