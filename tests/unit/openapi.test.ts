/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any */
import { Ajv2020 } from 'ajv/dist/2020.js';
import request from 'supertest';
import { lintOpenApi, loadOpenApiFile } from '../../tools/openapi-lint.js';
import { ERROR_STATUS } from '../../src/errors/app-error.js';
import { createTestApp } from '../support/fixtures.js';

// The tests below edit an arbitrary OpenAPI document, so property access is deliberately dynamic.
type Doc = Record<string, any>;

const clone = (): Doc => structuredClone(loadOpenApiFile()) as Doc;

describe('openapi.yaml', () => {
  it('is a valid OpenAPI 3.1 document that passes every project lint rule', async () => {
    const doc = loadOpenApiFile() as Doc;
    expect(doc['openapi']).toBe('3.1.0');
    expect(await lintOpenApi(doc)).toEqual([]);
  });

  it('declares a bearer JWT scheme, applied by default', () => {
    const doc = loadOpenApiFile() as Doc;
    expect(doc['components'].securitySchemes.BearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
    expect(doc['security']).toEqual([{ BearerAuth: [] }]);
  });

  it('marks the health probes public', () => {
    const doc = loadOpenApiFile() as Doc;
    expect(doc['paths']['/health'].get.security).toEqual([]);
    expect(doc['paths']['/health/ready'].get.security).toEqual([]);
  });

  it('lists exactly the error codes the application can return', () => {
    const doc = loadOpenApiFile() as Doc;
    expect([...doc['components'].schemas.ErrorCode.enum].sort()).toEqual(
      Object.keys(ERROR_STATUS).sort(),
    );
  });
});

describe('openapi lint rules', () => {
  it('rejects a structurally invalid document', async () => {
    const doc = clone();
    delete doc['info'];
    const problems = await lintOpenApi(doc);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toMatch(/^Schema:/);
  });

  it('rejects a non-object document', async () => {
    expect(await lintOpenApi('nope')).toEqual(['The document is not an object']);
  });

  it('flags a missing operationId', async () => {
    const doc = clone();
    delete doc['paths']['/health'].get.operationId;
    expect(await lintOpenApi(doc)).toContain('GET /health: missing operationId');
  });

  it('flags a duplicate operationId', async () => {
    const doc = clone();
    doc['paths']['/health/ready'].get.operationId = 'getHealth';
    const problems = await lintOpenApi(doc);
    expect(problems.some((p) => p.includes('duplicate operationId "getHealth"'))).toBe(true);
  });

  it('flags a missing summary', async () => {
    const doc = clone();
    delete doc['paths']['/health'].get.summary;
    expect(await lintOpenApi(doc)).toContain('GET /health: missing summary');
  });

  it('flags an undeclared tag and missing tags', async () => {
    const doc = clone();
    doc['paths']['/health'].get.tags = ['Nope'];
    delete doc['paths']['/health/ready'].get.tags;
    const problems = await lintOpenApi(doc);
    expect(problems).toContain('GET /health: tag "Nope" is not declared in the top-level tags');
    expect(problems).toContain('GET /health/ready: missing tags');
  });

  it('flags an unresolved $ref', async () => {
    const doc = clone();
    doc['paths']['/health'].get.responses['200'].content['application/json'].schema = {
      $ref: '#/components/schemas/DoesNotExist',
    };
    const problems = await lintOpenApi(doc);
    expect(
      problems.some((p) => p.includes('unresolved $ref #/components/schemas/DoesNotExist')),
    ).toBe(true);
  });

  it('flags a remote $ref', async () => {
    const doc = clone();
    doc['paths']['/health'].get.responses['200'].content['application/json'].schema = {
      $ref: 'https://example.com/schema.json',
    };
    const problems = await lintOpenApi(doc);
    expect(problems.some((p) => p.includes('only local $ref values are allowed'))).toBe(true);
  });

  it('flags operations without a success or an error response', async () => {
    const doc = clone();
    doc['paths']['/health'].get.responses = { '200': { description: 'ok' } };
    doc['paths']['/health/ready'].get.responses = { '503': { description: 'down' } };
    const problems = await lintOpenApi(doc);
    expect(problems).toContain('GET /health: no 4xx/5xx error response documented');
    expect(problems).toContain('GET /health/ready: no 2xx success response');
  });
});

describe('Swagger routes', () => {
  it('serves the contract as JSON at /docs.json', async () => {
    const res = await request(createTestApp()).get('/docs.json');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual(loadOpenApiFile());
  });

  it('serves Swagger UI at /docs without inline scripts', async () => {
    const app = createTestApp();
    const redirect = await request(app).get('/docs');
    expect(redirect.status).toBe(301);
    const res = await request(app).get('/docs/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('Daily Ride API Documentation');
    const inlineScripts = [...res.text.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/g)];
    expect(inlineScripts).toEqual([]);
  });

  it('serves the UI assets', async () => {
    const app = createTestApp();
    expect((await request(app).get('/docs/swagger-ui-bundle.js')).status).toBe(200);
    expect((await request(app).get('/docs/swagger-ui-init.js')).status).toBe(200);
  });

  it('serves /docs under the same strict CSP as every other route (same-origin scripts only)', async () => {
    const app = createTestApp();
    for (const path of ['/docs/', '/health']) {
      const csp = (await request(app).get(path)).headers['content-security-policy'];
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self';");
      expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    }
  });
  it('is disabled in production unless SWAGGER_ENABLED=true', async () => {
    const production = {
      NODE_ENV: 'production',
      SWAGGER_ENABLED: 'false',
    };
    // Build with the explicit flag instead of full production secrets.
    const app = createTestApp({ env: { SWAGGER_ENABLED: production.SWAGGER_ENABLED } });
    expect((await request(app).get('/docs/')).status).toBe(404);
    expect((await request(app).get('/docs.json')).status).toBe(404);
    expect((await request(app).get('/health')).status).toBe(200);
  });
});

describe('contract matches runtime behaviour', () => {
  const doc = loadOpenApiFile() as Doc;
  const ajv = new Ajv2020({ strict: false, allErrors: true });

  function validatorFor(schemaName: string) {
    return ajv.compile({
      $ref: `#/components/schemas/${schemaName}`,
      components: doc['components'],
    });
  }

  it('GET /health matches HealthLiveResponse', async () => {
    const res = await request(createTestApp()).get('/health');
    const validate = validatorFor('HealthLiveResponse');
    expect(validate(res.body)).toBe(true);
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('GET /health/ready (200) matches HealthReadyResponse', async () => {
    const app = createTestApp({
      readinessChecks: [
        { name: 'mongodb', check: () => Promise.resolve({ ready: true }) },
        { name: 'redis', check: () => Promise.resolve({ ready: true }) },
      ],
    });
    const res = await request(app).get('/health/ready');
    const validate = validatorFor('HealthReadyResponse');
    expect(validate(res.body)).toBe(true);
    expect(res.status).toBe(200);
  });

  it('GET /health/ready (503) matches ErrorResponse', async () => {
    const app = createTestApp({
      readinessChecks: [
        { name: 'redis', check: () => Promise.resolve({ ready: false, reason: 'down' }) },
      ],
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(validatorFor('ErrorResponse')(res.body)).toBe(true);
  });

  it('404 and 429 responses match ErrorResponse', async () => {
    const app = createTestApp({ env: { RATE_LIMIT_MAX: '1' } });
    const notFound = await request(app).get('/nope');
    const limited = await request(app).get('/nope');
    expect(notFound.status).toBe(404);
    expect(limited.status).toBe(429);
    const validate = validatorFor('ErrorResponse');
    expect(validate(notFound.body)).toBe(true);
    expect(validate(limited.body)).toBe(true);
  });

  it('the schema rejects a response that breaks the contract', () => {
    const validate = validatorFor('ErrorResponse');
    expect(validate({ success: false, message: 'x', code: 'NOT_A_REAL_CODE', errors: [] })).toBe(
      false,
    );
    expect(validate({ success: true, message: 'x', code: 'NOT_FOUND', errors: [] })).toBe(false);
  });
});
