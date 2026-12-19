import type { RegisteredRouter, RouteScope } from './index.js';

export interface RouteEntry {
  method: string;
  /** Path relative to the scope's base URL, in Express syntax (`/bookings/:id`). */
  path: string;
  scope: RouteScope;
}

interface LayerLike {
  route?: { path: unknown; methods: Record<string, boolean> };
  handle?: { stack?: unknown };
}

/**
 * Lists every route of the registered routers by reading the Express router stack.
 * It fails closed: anything it cannot map exactly (nested routers, array or regex paths)
 * throws instead of being silently skipped, so the coverage check can never miss a route.
 */
export function listRoutes(registry: readonly RegisteredRouter[]): RouteEntry[] {
  const entries: RouteEntry[] = [];

  for (const { scope, router } of registry) {
    const stack = (router as unknown as { stack: LayerLike[] }).stack;
    for (const layer of stack) {
      if (layer.route) {
        const { path, methods } = layer.route;
        if (typeof path !== 'string') {
          throw new Error(`Unsupported route path (use a plain string): ${String(path)}`);
        }
        for (const method of Object.keys(methods)) {
          if (methods[method]) entries.push({ method: method.toUpperCase(), path, scope });
        }
      } else if (Array.isArray(layer.handle?.stack)) {
        throw new Error(
          'Nested routers are not supported. Register each feature router in createRouteRegistry() instead.',
        );
      }
    }
  }

  return entries.sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.path.localeCompare(b.path) ||
      a.method.localeCompare(b.method),
  );
}

/** Converts Express params (`/rides/:id`) to OpenAPI templating (`/rides/{id}`). */
export function toOpenApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}
