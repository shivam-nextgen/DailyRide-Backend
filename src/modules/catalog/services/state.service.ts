import type { ClientSession } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/index.js';
import { buildPageMeta, paginated, toSkipLimit } from '@/utils/pagination.js';
import { parseInput as parse } from '@/utils/validation.js';
import type { CatalogRepository, CatalogService } from '../interfaces/catalog.interface.js';
import {
  countryCodeSchema,
  createStateSchema,
  listStatesQuerySchema,
  stateCodeSchema,
  updateNameSchema,
} from '../validations/catalog.validation.js';
import { requireActiveCountry } from './country.service.js';

export type StateCatalogService = Pick<
  CatalogService,
  'createState' | 'getState' | 'listStates' | 'renameState' | 'setStateStatus'
>;

/** Verifies inside an active session that the given state exists and is active. */
export async function requireActiveState(
  repository: CatalogRepository,
  countryCode: string,
  stateCode: string,
  session: ClientSession,
): Promise<void> {
  if (!(await repository.requireActiveState(countryCode, stateCode, session))) {
    throw new AppError('CONFLICT', 'State is not active');
  }
}

/** Creates the state catalog domain service enforcing parent country activation rules. */
export function createStateService(repository: CatalogRepository): StateCatalogService {
  return {
    async createState(input) {
      const data = parse(createStateSchema, input);
      try {
        return await repository.runInTransaction(async (session) => {
          if (data.status === 'active') {
            await requireActiveCountry(repository, data.countryCode, session);
          } else if (!(await repository.countryExists(data.countryCode, session))) {
            throw new AppError('VALIDATION_ERROR', 'Unknown country', {
              errors: [{ path: 'countryCode', message: 'Unknown country' }],
            });
          }
          const created = await repository.createState(data, session);
          await recordAudit(
            {
              action: 'catalog.state_created',
              entity: 'state',
              entityId: `${data.countryCode}-${data.stateCode}`,
              newValue: data,
            },
            { session },
          );
          return created;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw new AppError(
            'CONFLICT',
            `State ${data.countryCode}-${data.stateCode} already exists`,
          );
        }
        throw error;
      }
    },

    async getState(countryCode, stateCode) {
      const doc = await repository.findStateByCode(
        parse(countryCodeSchema, countryCode),
        parse(stateCodeSchema, stateCode),
      );
      if (!doc) throw new AppError('NOT_FOUND', 'State not found');
      return doc;
    },

    async listStates(query) {
      const { status, countryCode, ...page } = parse(listStatesQuerySchema, query);
      const { items, total } = await repository.listStates(
        { ...(status ? { status } : {}), ...(countryCode ? { countryCode } : {}) },
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(items, buildPageMeta(page, total));
    },

    async renameState(countryCode, stateCode, input) {
      const parsedCountry = parse(countryCodeSchema, countryCode);
      const parsedState = parse(stateCodeSchema, stateCode);
      const { name } = parse(updateNameSchema, input);
      return repository.runInTransaction(async (session) => {
        const before = await repository.findStateByCode(parsedCountry, parsedState, session);
        if (!before) throw new AppError('NOT_FOUND', 'State not found');
        const after = await repository.updateStateName(parsedCountry, parsedState, name, session);
        await recordAudit(
          {
            action: 'catalog.state_updated',
            entity: 'state',
            entityId: `${parsedCountry}-${parsedState}`,
            oldValue: { name: before.name },
            newValue: { name },
          },
          { session },
        );
        return after as NonNullable<typeof after>;
      });
    },

    async setStateStatus(countryCode, stateCode, status) {
      const parsedCountry = parse(countryCodeSchema, countryCode);
      const parsedState = parse(stateCodeSchema, stateCode);
      return repository.runInTransaction(async (session) => {
        const current = await repository.findStateByCode(parsedCountry, parsedState, session);
        if (!current) throw new AppError('NOT_FOUND', 'State not found');
        if (current.status === status) return current;

        if (status === 'active') {
          await requireActiveCountry(repository, parsedCountry, session);
        } else if (await repository.hasActiveCities(parsedCountry, parsedState, session)) {
          throw new AppError('CONFLICT', 'Deactivate the active cities of this state first');
        }
        const updated = await repository.updateStateStatus(
          parsedCountry,
          parsedState,
          status,
          session,
        );
        await recordAudit(
          {
            action: 'catalog.state_status_changed',
            entity: 'state',
            entityId: `${parsedCountry}-${parsedState}`,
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
