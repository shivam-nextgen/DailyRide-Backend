import { AppError } from '@/errors/app-error.js';
import { runWithActor, systemActor } from '@/modules/audit/actor.js';
import type { SeedResult } from '../interfaces/catalog.interface.js';
import {
  createCity,
  createCountry,
  createState,
  getCityByCode,
  getCountry,
  getState,
} from './catalog.service.js';

async function ensure(
  label: string,
  find: () => Promise<unknown>,
  create: () => Promise<unknown>,
  result: SeedResult,
): Promise<void> {
  try {
    await find();
    result.existing.push(label);
    return;
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'NOT_FOUND') throw error;
  }
  try {
    await create();
    result.created.push(label);
  } catch (error) {
    // Another run created it between the lookup and the insert.
    if (error instanceof AppError && error.code === 'CONFLICT') result.existing.push(label);
    else throw error;
  }
}

/**
 * Seeds the launch catalog (India, Gujarat, and Surat in active state). Idempotent across concurrent
 * runs; never overwrites an existing entry modified later by an admin.
 */
export async function seedCatalog(): Promise<SeedResult> {
  const result: SeedResult = { created: [], existing: [] };

  await runWithActor(systemActor('seed'), async () => {
    await ensure(
      'country IN',
      () => getCountry('IN'),
      () => createCountry({ countryCode: 'IN', name: 'India', status: 'active' }),
      result,
    );
    await ensure(
      'state IN-GJ',
      () => getState('IN', 'GJ'),
      () => createState({ countryCode: 'IN', stateCode: 'GJ', name: 'Gujarat', status: 'active' }),
      result,
    );
    await ensure(
      'city IN-GJ-SUR',
      () => getCityByCode('IN', 'GJ', 'SUR'),
      () =>
        createCity({
          countryCode: 'IN',
          stateCode: 'GJ',
          cityCode: 'SUR',
          name: 'Surat',
          localNames: { en: 'Surat', hi: 'सूरत', gu: 'સુરત' },
          supportedLanguages: ['en', 'hi', 'gu'],
          status: 'active',
        }),
      result,
    );
  });
  return result;
}
