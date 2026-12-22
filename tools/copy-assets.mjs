// Copies non-TypeScript runtime assets into dist/ after tsc (tsc does not copy them).
import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist/docs', { recursive: true });
cpSync('src/docs/openapi.yaml', 'dist/docs/openapi.yaml');
console.info('Copied openapi.yaml to dist/docs');
