import { readFileSync } from 'node:fs';
import type { Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yaml';

/** Location of the contract. `build` copies it next to the compiled code (dist/docs). */
const OPENAPI_FILE = new URL('./openapi.yaml', import.meta.url);

export type OpenApiDocument = Record<string, unknown>;

export function loadOpenApiDocument(file: URL | string = OPENAPI_FILE): OpenApiDocument {
  return YAML.parse(readFileSync(file, 'utf8')) as OpenApiDocument;
}

/**
 * Serves the OpenAPI contract: Swagger UI at `/docs` and the raw JSON at `/docs.json`.
 * `openapi.yaml` is the single source of truth. When disabled (the production default),
 * neither route exists and requests fall through to the 404 handler.
 */
/** The contract does not change while the process runs, so it is read and parsed once, not for every app. */
let cached: OpenApiDocument | undefined;

export function registerSwagger(
  app: Express,
  options: { enabled: boolean; apiPrefix?: string },
): void {
  if (!options.enabled) return;
  cached ??= loadOpenApiDocument();
  const document = cached;
  const prefix = `/${(options.apiPrefix ?? 'api/v1').replace(/^\/+|\/+$/g, '')}`;
  const rawServers = document['servers'];
  const existingServers: unknown[] = Array.isArray(rawServers) ? (rawServers as unknown[]) : [];
  // Serve the raw untouched contract at /docs.json, while Swagger UI defaults to the current host
  // so "Execute" works automatically on localhost, Render, and staging domains without CORS/localhost errors.
  const uiDocument: OpenApiDocument = {
    ...document,
    servers: [{ url: prefix, description: 'Current server' }, ...existingServers],
  };

  app.get('/docs.json', (_req, res) => {
    res.json(document);
  });

  // Helmet's default CSP already suits Swagger UI (same-origin scripts, inline styles allowed),
  // so /docs needs no relaxed policy.
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(uiDocument, {
      explorer: false,
      customSiteTitle: 'Daily Ride API Documentation',
      swaggerOptions: { persistAuthorization: false, displayRequestDuration: true },
    }),
  );
}
