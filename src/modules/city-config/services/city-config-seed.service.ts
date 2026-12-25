import { AppError } from '@/errors/app-error.js';
import { runWithActor, systemActor } from '@/modules/audit/index.js';
import { listCities } from '@/modules/catalog/index.js';
import type { SeedConfigResult } from '../interfaces/city-config.interface.js';
import { createCityConfigRepository } from '../repositories/city-config.repository.js';
import { createInitialCityConfig } from './city-config.service.js';

/**
 * Gives every active city without a configuration its version 1 from defaults.
 * Safe and idempotent across concurrent seed runs; never overwrites admin-edited configs.
 */
export async function seedCityConfigs(): Promise<SeedConfigResult> {
  const result: SeedConfigResult = { created: [], existing: [] };
  const repository = createCityConfigRepository();

  await runWithActor(systemActor('seed'), async () => {
    for (let page = 1; ; page += 1) {
      const { items, pagination } = await listCities({
        status: 'active',
        page: String(page),
        limit: '100',
      });
      for (const city of items) {
        const label = `${city.countryCode}-${city.stateCode}-${city.cityCode}`;
        if (await repository.existsForCity(city.id)) {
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
          if (error instanceof AppError && error.code === 'CONFLICT') result.existing.push(label);
          else throw error;
        }
      }
      if (!pagination.hasNext) break;
    }
  });
  return result;
}
