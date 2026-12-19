import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { runWithActor, systemActor } from '../audit/actor.js';
import { getCityByCode } from '../catalog/catalog.service.js';
import { normalizeBoundary } from './boundary.js';
import { ServiceAreaModel } from './service-area.model.js';
import { activateServiceArea, createServiceAreaDraft } from './service-area.service.js';
import { zoneCodeSchema } from './service-area.validation.js';

/**
 * One boundary file: a GeoJSON Feature whose properties say which city and zone it belongs to.
 * The files live in `data/service-areas/` and are produced by `npm run service-area:build`.
 */
export const boundaryFileSchema = z.object({
  type: z.literal('Feature'),
  properties: z.object({
    countryCode: z.string(),
    stateCode: z.string(),
    cityCode: z.string(),
    zoneCode: zoneCodeSchema,
    name: z.string().min(1),
    source: z.string().optional(),
    notes: z.string().optional(),
  }),
  geometry: z.unknown(),
});

export interface SeedAreaResult {
  created: string[];
  unchanged: string[];
}

/**
 * Loads every `*.geojson` file in `directory` and makes it the live version of its zone.
 * Idempotent: if a version with the same boundary already exists, nothing is created. A changed
 * boundary becomes the next version and replaces the live one, so the history is kept.
 */
export async function seedServiceAreas(directory: string): Promise<SeedAreaResult> {
  const result: SeedAreaResult = { created: [], unchanged: [] };
  const files = (await readdir(directory)).filter((name) => name.endsWith('.geojson')).sort();

  await runWithActor(systemActor('seed'), async () => {
    for (const file of files) {
      const parsed = boundaryFileSchema.parse(
        JSON.parse(await readFile(join(directory, file), 'utf8')),
      );
      const { countryCode, stateCode, cityCode, zoneCode, name, source, notes } = parsed.properties;
      const label = `${countryCode}-${stateCode}-${cityCode}/${zoneCode}`;

      const city = await getCityByCode(countryCode, stateCode, cityCode); // fails clearly if the catalog lacks it
      const { hash } = normalizeBoundary(parsed.geometry, { countryCode });
      const existing = await ServiceAreaModel.findOne({
        cityId: city.id,
        zoneCode,
        boundaryHash: hash,
      })
        .select('version status')
        .lean();

      if (existing) {
        if (existing.status !== 'active') {
          // The same boundary exists but is not live (for example it was retired on purpose): leave it.
          result.unchanged.push(`${label} v${String(existing.version)} (${existing.status})`);
        } else {
          result.unchanged.push(`${label} v${String(existing.version)} (active)`);
        }
        continue;
      }

      try {
        const draft = await createServiceAreaDraft({
          cityId: city.id,
          zoneCode,
          name,
          boundary: parsed.geometry,
          ...(source ? { source } : {}),
          ...(notes ? { notes } : {}),
        });
        const live = await activateServiceArea(draft.id);
        result.created.push(`${label} v${String(live.version)}`);
      } catch (error) {
        // A parallel seed created the same version first.
        if (error instanceof AppError && error.code === 'CONFLICT')
          result.unchanged.push(`${label} (created by another run)`);
        else throw error;
      }
    }
  });
  return result;
}
