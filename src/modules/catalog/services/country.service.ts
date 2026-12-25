import type { ClientSession } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/index.js';
import { buildPageMeta, paginated, toSkipLimit } from '@/utils/pagination.js';
import { parseInput as parse } from '@/utils/validation.js';
import type { CatalogRepository, CatalogService } from '../interfaces/catalog.interface.js';
import {
  countryCodeSchema,
  createCountrySchema,
  listCountriesQuerySchema,
  updateNameSchema,
} from '../validations/catalog.validation.js';

export type CountryCatalogService = Pick<
  CatalogService,
  'createCountry' | 'getCountry' | 'listCountries' | 'renameCountry' | 'setCountryStatus'
>;

/** Verifies inside an active session that the given country exists and is active. */
export async function requireActiveCountry(
  repository: CatalogRepository,
  countryCode: string,
  session: ClientSession,
): Promise<void> {
  if (!(await repository.requireActiveCountry(countryCode, session))) {
    throw new AppError('CONFLICT', 'Country is not active');
  }
}

/** Creates the country catalog domain service with transactional writes and audit logging. */
export function createCountryService(repository: CatalogRepository): CountryCatalogService {
  return {
    async createCountry(input) {
      const data = parse(createCountrySchema, input);
      try {
        return await repository.runInTransaction(async (session) => {
          const created = await repository.createCountry(data, session);
          await recordAudit(
            {
              action: 'catalog.country_created',
              entity: 'country',
              entityId: created.countryCode,
              newValue: data,
            },
            { session },
          );
          return created;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw new AppError('CONFLICT', `Country ${data.countryCode} already exists`);
        }
        throw error;
      }
    },

    async getCountry(countryCode) {
      const code = parse(countryCodeSchema, countryCode);
      const country = await repository.findCountryByCode(code);
      if (!country) throw new AppError('NOT_FOUND', 'Country not found');
      return country;
    },

    async listCountries(query) {
      const { status, ...page } = parse(listCountriesQuerySchema, query);
      const { items, total } = await repository.listCountries(
        status ? { status } : {},
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(items, buildPageMeta(page, total));
    },

    async renameCountry(countryCode, input) {
      const code = parse(countryCodeSchema, countryCode);
      const { name } = parse(updateNameSchema, input);
      return repository.runInTransaction(async (session) => {
        const before = await repository.findCountryByCode(code, session);
        if (!before) throw new AppError('NOT_FOUND', 'Country not found');
        const after = await repository.updateCountryName(code, name, session);
        await recordAudit(
          {
            action: 'catalog.country_updated',
            entity: 'country',
            entityId: code,
            oldValue: { name: before.name },
            newValue: { name },
          },
          { session },
        );
        return after as NonNullable<typeof after>;
      });
    },

    async setCountryStatus(countryCode, status) {
      const code = parse(countryCodeSchema, countryCode);
      return repository.runInTransaction(async (session) => {
        const current = await repository.findCountryByCode(code, session);
        if (!current) throw new AppError('NOT_FOUND', 'Country not found');
        if (current.status === status) return current;

        if (status === 'inactive' && (await repository.hasActiveStates(code, session))) {
          throw new AppError('CONFLICT', 'Deactivate the active states of this country first');
        }
        const updated = await repository.updateCountryStatus(code, status, session);
        await recordAudit(
          {
            action: 'catalog.country_status_changed',
            entity: 'country',
            entityId: code,
            oldValue: { status: current.status },
            newValue: { status },
          },
          { session },
        );
        return updated as NonNullable<typeof updated>;
      });
    },
  };
}
