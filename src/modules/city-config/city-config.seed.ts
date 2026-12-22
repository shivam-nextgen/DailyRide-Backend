import { AppError } from '../../errors/app-error.js';
import { runWithActor, systemActor } from '../audit/actor.js';
import { listCities } from '../catalog/catalog.service.js';
import { createInitialCityConfig } from './city-config.service.js';
import { CityConfigModel } from './city-config.model.js';

export interface SeedConfigResult {
  created: string[];
  existing: string[];
}

/**
 * Gives every active city that has no configuration its first version, built from the defaults
 * (commission 5%, minimum fare 20 rupees, bike disabled, detour and fare bands unset).
 * A city that already has a configuration is never touched, so changes made by an admin are kept.
 */
export async function seedCityConfigs(): Promise<SeedConfigResult> {
  const result: SeedConfigResult = { created: [], existing: [] };

  await runWithActor(systemActor('seed'), async () => {
    for (let page = 1; ; page += 1) {
      const { items, pagination } = await listCities({
        status: 'active',
        page: String(page),
        limit: '100',
      });
      for (const city of items) {
        const label = `${city.countryCode}-${city.stateCode}-${city.cityCode}`;
        if (await CityConfigModel.exists({ cityId: city.id })) {
          result.existing.push(label);
          continue;
        }
        try {
          await createInitialCityConfig({
            cityId: city.id,
            reason: 'Initial configuration from defaults',
          });
          result.created.push(label);
        } catch (error) {
          // A parallel seed created it first.
          if (error instanceof AppError && error.code === 'CONFLICT') result.existing.push(label);
          else throw error;
        }
      }
      if (!pagination.hasNext) break;
    }
  });
  return result;
}
