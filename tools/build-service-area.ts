import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import polygonClipping from 'polygon-clipping';
import { normalizeBoundary, type Position } from '../src/modules/service-areas/boundary.js';

const USAGE = `Usage: service-area:build <input.geojson> <output.geojson> --city IN-GJ-SUR --zone MAIN --name "Surat" [--source "..."] [--notes "..."]

Reads a GeoJSON FeatureCollection (or Feature or geometry) of Polygon/MultiPolygon shapes, for example
municipal wards, merges them into ONE outline, validates it, and writes a single Feature that
"npm run seed:service-areas" can load. Wards that touch are fused. Separate parts become a MultiPolygon.`;

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

type Polygon = Position[][];

function collectPolygons(json: unknown): Polygon[] {
  const out: Polygon[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const { type } = node as { type?: string };
    if (type === 'FeatureCollection') (node as { features: unknown[] }).features.forEach(visit);
    else if (type === 'Feature') visit((node as { geometry: unknown }).geometry);
    else if (type === 'Polygon') out.push((node as { coordinates: Polygon }).coordinates);
    else if (type === 'MultiPolygon') out.push(...(node as { coordinates: Polygon[] }).coordinates);
    else throw new Error(`Unsupported GeoJSON type: ${String(type)}`);
  };
  visit(json);
  return out;
}

function main(): number {
  const args = process.argv.slice(2);
  const [input, output] = args;
  const city = flag(args, 'city');
  const zone = flag(args, 'zone');
  const name = flag(args, 'name');
  if (!input || !output || !city || !zone || !name) {
    console.error(USAGE);
    return 2;
  }
  const [countryCode, stateCode, cityCode] = city.split('-');
  if (!countryCode || !stateCode || !cityCode) {
    console.error('--city must look like IN-GJ-SUR');
    return 2;
  }

  const raw = readFileSync(input);
  const polygons = collectPolygons(JSON.parse(raw.toString('utf8')));
  if (polygons.length === 0) throw new Error('The file contains no Polygon or MultiPolygon shapes');

  const [first, ...rest] = polygons as [Polygon, ...Polygon[]];
  const merged = polygonClipping.union(first, ...(rest as never[]));
  const geometry =
    merged.length === 1
      ? { type: 'Polygon' as const, coordinates: merged[0] }
      : { type: 'MultiPolygon' as const, coordinates: merged };

  const normalized = normalizeBoundary(geometry, { countryCode });
  const feature = {
    type: 'Feature',
    properties: {
      countryCode,
      stateCode,
      cityCode,
      zoneCode: flag(args, 'zone'),
      name,
      source: flag(args, 'source') ?? `Built from ${basename(input)}`,
      ...(flag(args, 'notes') ? { notes: flag(args, 'notes') } : {}),
      // Provenance, so the result can be traced to and reproduced from the original file.
      inputFile: basename(input),
      inputSha256: createHash('sha256').update(raw).digest('hex'),
      inputShapes: polygons.length,
      boundaryHash: normalized.hash,
      areaKm2: normalized.areaKm2,
    },
    geometry: normalized.geometry,
  };

  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(feature)}\n`);

  console.info(
    `Merged ${String(polygons.length)} shapes into ${String(normalized.polygonCount)} separate part(s).`,
  );
  console.info(
    `Vertices: ${String(normalized.vertexCount)}, area about ${String(normalized.areaKm2)} km2`,
  );
  console.info(`Bounding box: ${normalized.bbox.map((n) => n.toFixed(4)).join(', ')}`);
  for (const warning of normalized.warnings) console.info(`Note: ${warning}`);
  console.info(`Wrote ${output}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (error) {
    console.error('service-area:build failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
