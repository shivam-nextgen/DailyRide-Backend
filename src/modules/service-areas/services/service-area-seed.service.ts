import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError } from '@/errors/app-error.js';
import { runWithActor, systemActor } from '@/modules/audit/index.js';
import { getCityByCode } from '@/modules/catalog/index.js';
import { normalizeBoundary } from '../helpers/boundary.helper.js';
import type { SeedAreaResult } from '../interfaces/service-area.interface.js';
import { createServiceAreaRepository } from '../repositories/service-area.repository.js';
import { zoneCodeSchema } from '../validations/service-area.validation.js';
import { activateServiceArea, createServiceAreaDraft } from './service-area.service.js';

/** Schema validating GeoJSON boundary seed files stored under `data/service-areas/`. */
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

/**
 * Loads every `*.geojson` boundary file in `directory` and promotes changed boundaries
 * as new active versions while preserving historical boundary versions.
 */
export async function seedServiceAreas(directory: string): Promise<SeedAreaResult> {
  const result: SeedAreaResult = { created: [], unchanged: [] };
  const files = (await readdir(directory)).filter((name) => name.endsWith('.geojson')).sort();
  const repository = createServiceAreaRepository();

  await runWithActor(systemActor('seed'), async () => {
    for (const file of files) {
      const parsed = boundaryFileSchema.parse(
        JSON.parse(await readFile(join(directory, file), 'utf8')),
      );
      const { countryCode, stateCode, cityCode, zoneCode, name, source, notes } = parsed.properties;
      const label = `${countryCode}-${stateCode}-${cityCode}/${zoneCode}`;

      const city = await getCityByCode(countryCode, stateCode, cityCode);
      const { hash } = normalizeBoundary(parsed.geometry, { countryCode });
      const existing = await repository.findSeedVersionByHash(city.id, zoneCode, hash);

      if (existing) {
        result.unchanged.push(`${label} v${String(existing.version)} (${existing.status})`);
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
        if (error instanceof AppError && error.code === 'CONFLICT') {
          result.unchanged.push(`${label} (created by another run)`);
        } else {
          throw error;
        }
      }
    }
  });
  return result;
}
