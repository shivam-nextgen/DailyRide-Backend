import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Validator } from '@seriousme/openapi-schema-validator';
import YAML from 'yaml';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export const OPENAPI_PATH = fileURLToPath(new URL('../src/docs/openapi.yaml', import.meta.url));
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolvePointer(document: JsonObject, ref: string): boolean {
  let current: unknown = document;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isObject(current) && !Array.isArray(current)) return false;
    current = (current as Record<string, unknown>)[key];
    if (current === undefined) return false;
  }
  return true;
}

function collectRefs(node: unknown, path: string, out: { ref: string; path: string }[]): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectRefs(item, `${path}/${String(index)}`, out));
  } else if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') out.push({ ref: value, path });
      else collectRefs(value, `${path}/${key}`, out);
    }
  }
}

/**
 * Validates an OpenAPI 3.x document and applies project rules. Returns human-readable
 * problems; an empty array means the document passes.
 *
 * Project rules: every operation has a unique operationId, a summary, declared tags,
 * an explicit success response and at least one error response; every local $ref resolves.
 */
export async function lintOpenApi(document: unknown): Promise<string[]> {
  if (!isObject(document)) return ['The document is not an object'];

  const problems: string[] = [];

  const refs: { ref: string; path: string }[] = [];
  collectRefs(document, '', refs);
  for (const { ref, path } of refs) {
    if (!ref.startsWith('#/'))
      problems.push(`${path}: only local $ref values are allowed (${ref})`);
    else if (!resolvePointer(document, ref)) problems.push(`${path}: unresolved $ref ${ref}`);
  }

  const result = await new Validator().validate(document);
  if (!result.valid) {
    const errors = result.errors;
    if (typeof errors === 'string') problems.push(`Schema: ${errors}`);
    else {
      for (const error of errors ?? []) {
        problems.push(`Schema: ${error.instancePath || '/'} ${error.message ?? 'is invalid'}`);
      }
    }
    return problems; // structural errors make the operation rules below unreliable
  }

  const declaredTags = new Set(
    (Array.isArray(document['tags']) ? document['tags'] : [])
      .filter(isObject)
      .map((tag) => tag['name'])
      .filter((name): name is string => typeof name === 'string'),
  );
  const seenOperationIds = new Map<string, string>();
  const paths = isObject(document['paths']) ? document['paths'] : {};

  for (const [route, pathItem] of Object.entries(paths)) {
    if (!isObject(pathItem)) continue;
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!isObject(operation)) continue;
      const where = `${method.toUpperCase()} ${route}`;

      const operationId = operation['operationId'];
      if (typeof operationId !== 'string' || operationId === '') {
        problems.push(`${where}: missing operationId`);
      } else if (seenOperationIds.has(operationId)) {
        problems.push(
          `${where}: duplicate operationId "${operationId}" (also ${seenOperationIds.get(operationId) ?? ''})`,
        );
      } else {
        seenOperationIds.set(operationId, where);
      }

      if (typeof operation['summary'] !== 'string' || operation['summary'].trim() === '') {
        problems.push(`${where}: missing summary`);
      }

      const tags = Array.isArray(operation['tags']) ? operation['tags'] : [];
      if (tags.length === 0) problems.push(`${where}: missing tags`);
      for (const tag of tags) {
        if (typeof tag === 'string' && !declaredTags.has(tag)) {
          problems.push(`${where}: tag "${tag}" is not declared in the top-level tags`);
        }
      }

      const responses = isObject(operation['responses']) ? operation['responses'] : {};
      const codes = Object.keys(responses);
      if (!codes.some((code) => code.startsWith('2'))) {
        problems.push(`${where}: no 2xx success response`);
      }
      if (!codes.some((code) => /^[45]/.test(code) || code === 'default')) {
        problems.push(`${where}: no 4xx/5xx error response documented`);
      }
    }
  }

  return problems;
}

export function loadOpenApiFile(path: string = OPENAPI_PATH): unknown {
  return YAML.parse(readFileSync(path, 'utf8'));
}

async function main(): Promise<void> {
  const problems = await lintOpenApi(loadOpenApiFile());
  if (problems.length > 0) {
    console.error(`OpenAPI lint failed with ${String(problems.length)} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.info('OpenAPI lint passed');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error('OpenAPI lint crashed', err);
    process.exit(1);
  });
}
