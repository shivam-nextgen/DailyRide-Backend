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
export function registerSwagger(app: Express, options: { enabled: boolean }): void {
  if (!options.enabled) return;
  const document = loadOpenApiDocument();

  app.get('/docs.json', (_req, res) => {
    res.json(document);
  });

  // Helmet's default CSP already suits Swagger UI (same-origin scripts, inline styles allowed),
  // so /docs needs no relaxed policy.
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(document, {
      explorer: false,
      customSiteTitle: 'Daily Ride API Documentation',
      swaggerOptions: { persistAuthorization: false, displayRequestDuration: true },
    }),
  );
}
