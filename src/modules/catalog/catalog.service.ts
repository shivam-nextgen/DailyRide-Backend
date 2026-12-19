import mongoose, { type ClientSession } from 'mongoose';
import type { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import type { ActivationStatus, Language } from '../../types/enums.js';
import { asId, isObjectIdString, type CityId } from '../../types/ids.js';
import { buildPageMeta, paginated, toSkipLimit, type PageMeta } from '../../utils/pagination.js';
import { recordAudit } from '../audit/audit.service.js';
import {
  CityModel,
  CountryModel,
  StateModel,
  type City,
  type Country,
  type LocalNames,
  type State,
} from './catalog.model.js';
import {
  countryCodeSchema,
  createCitySchema,
  createCountrySchema,
  createStateSchema,
  listCitiesQuerySchema,
  listCountriesQuerySchema,
  listStatesQuerySchema,
  stateCodeSchema,
  cityCodeSchema,
  updateCitySchema,
  updateNameSchema,
  type CreateCityInput,
  type CreateCountryInput,
  type CreateStateInput,
  type UpdateCityInput,
} from './catalog.validation.js';

/**
 * Catalog service: create, read, update and activate countries, states and cities.
 *
 * Rules:
 * - Codes are unique and immutable. Nothing is ever deleted; a place leaves service by becoming `inactive`.
 * - A state or city can only be ACTIVE while its parents are active, and a parent cannot be deactivated
 *   while it has active children. Both checks run in a transaction that also writes to the parent, so two
 *   admins acting at the same moment cannot leave a child active under an inactive parent.
 * - Every write records an audit entry in the same transaction, so each call needs an audit actor
 *   (see modules/audit/actor.ts). Callers are responsible for checking the `masterdata.manage` permission.
 */

const DUPLICATE_KEY = 11000;

interface Timestamps {
  createdAt: Date;
  updatedAt: Date;
}
type WithId<T> = T & Timestamps & { id: string };

export type CountryDto = WithId<Country>;
export type StateDto = WithId<State>;
export type CityDto = WithId<City>;

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError('VALIDATION_ERROR', 'Validation failed', {
      errors: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return result.data;
}

async function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result: T | undefined;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result as T;
  } finally {
    await session.endSession();
  }
}

/** Converts a stored document to its API shape: id instead of _id, no internal version fields. */
function toDto<D>(doc: object): D {
  const {
    _id,
    __v: _version,
    schemaVersion: _schemaVersion,
    ...rest
  } = doc as Record<string, unknown>;
  return { ...rest, id: (_id as { toString(): string }).toString() } as D;
}

function conflict(message: string): AppError {
  return new AppError('CONFLICT', message);
}

function duplicateOr(error: unknown, message: string): unknown {
  return (error as { code?: number }).code === DUPLICATE_KEY ? conflict(message) : error;
}

/**
 * Confirms a parent exists and is active AND writes to it. The write makes this transaction conflict with
 * any concurrent transaction that deactivates the same parent, so the check cannot go stale.
 */
async function requireActiveParent(
  model: typeof CountryModel | typeof StateModel,
  filter: Record<string, string>,
  label: string,
  session: ClientSession,
): Promise<void> {
  const result = await model.updateOne(
    { ...filter, status: 'active' },
    { $inc: { __v: 1 } },
    { session, timestamps: false },
  );
  if (result.matchedCount !== 1) throw conflict(`${label} is not active`);
}

async function requireParentExists(
  model: typeof CountryModel | typeof StateModel,
  filter: Record<string, string>,
  path: string,
  label: string,
  session: ClientSession,
): Promise<void> {
  if (!(await model.exists(filter).session(session))) {
    throw new AppError('VALIDATION_ERROR', `Unknown ${label}`, {
      errors: [{ path, message: `Unknown ${label}` }],
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Countries
// ---------------------------------------------------------------------------------------------

export async function createCountry(input: CreateCountryInput): Promise<CountryDto> {
  const data = parse(createCountrySchema, input);
  try {
    return await inTransaction(async (session) => {
      const [created] = await CountryModel.create([data], { session });
      if (!created) throw new Error('Country was not created');
      await recordAudit(
        {
          action: 'catalog.country_created',
          entity: 'country',
          entityId: created.countryCode,
          newValue: data,
        },
        { session },
      );
      return toDto(created.toObject());
    });
  } catch (error) {
    throw duplicateOr(error, `Country ${data.countryCode} already exists`);
  }
}

export async function getCountry(countryCode: string): Promise<CountryDto> {
  const code = parse(countryCodeSchema, countryCode);
  const doc = await CountryModel.findOne({ countryCode: code }).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Country not found');
  return toDto(doc);
}

export async function listCountries(
  query: unknown,
): Promise<{ items: CountryDto[]; pagination: PageMeta }> {
  const { status, ...page } = parse(listCountriesQuerySchema, query);
  const filter = status ? { status } : {};
  const [docs, total] = await Promise.all([
    CountryModel.find(filter)
      .sort({ name: 1, _id: 1 })
      .skip(toSkipLimit(page).skip)
      .limit(page.limit)
      .lean(),
    CountryModel.countDocuments(filter),
  ]);
  return paginated(docs.map(toDto), buildPageMeta(page, total)) as {
    items: CountryDto[];
    pagination: PageMeta;
  };
}

export async function renameCountry(countryCode: string, input: unknown): Promise<CountryDto> {
  const code = parse(countryCodeSchema, countryCode);
  const { name } = parse(updateNameSchema, input);
  return inTransaction(async (session) => {
    const before = await CountryModel.findOne({ countryCode: code }).session(session).lean();
    if (!before) throw new AppError('NOT_FOUND', 'Country not found');
    const after = await CountryModel.findOneAndUpdate(
      { countryCode: code },
      { $set: { name } },
      {
        returnDocument: 'after',
        session,
      },
    ).lean();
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
    return toDto(after as NonNullable<typeof after>);
  });
}

export async function setCountryStatus(
  countryCode: string,
  status: ActivationStatus,
): Promise<CountryDto> {
  const code = parse(countryCodeSchema, countryCode);
  return inTransaction(async (session) => {
    const current = await CountryModel.findOne({ countryCode: code }).session(session).lean();
    if (!current) throw new AppError('NOT_FOUND', 'Country not found');
    if (current.status === status) return toDto(current); // already there: no write, no audit entry

    if (
      status === 'inactive' &&
      (await StateModel.exists({ countryCode: code, status: 'active' }).session(session))
    ) {
      throw conflict('Deactivate the active states of this country first');
    }
    const updated = await CountryModel.findOneAndUpdate(
      { countryCode: code },
      { $set: { status } },
      {
        returnDocument: 'after',
        session,
      },
    ).lean();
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
    return toDto(updated as NonNullable<typeof updated>);
  });
}

// ---------------------------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------------------------

export async function createState(input: CreateStateInput): Promise<StateDto> {
  const data = parse(createStateSchema, input);
  try {
    return await inTransaction(async (session) => {
      if (data.status === 'active') {
        await requireActiveParent(
          CountryModel,
          { countryCode: data.countryCode },
          'Country',
          session,
        );
      } else {
        await requireParentExists(
          CountryModel,
          { countryCode: data.countryCode },
          'countryCode',
          'country',
          session,
        );
      }
      const [created] = await StateModel.create([data], { session });
      if (!created) throw new Error('State was not created');
      await recordAudit(
        {
          action: 'catalog.state_created',
          entity: 'state',
          entityId: `${data.countryCode}-${data.stateCode}`,
          newValue: data,
        },
        { session },
      );
      return toDto(created.toObject());
    });
  } catch (error) {
    throw duplicateOr(error, `State ${data.countryCode}-${data.stateCode} already exists`);
  }
}

export async function getState(countryCode: string, stateCode: string): Promise<StateDto> {
  const doc = await StateModel.findOne({
    countryCode: parse(countryCodeSchema, countryCode),
    stateCode: parse(stateCodeSchema, stateCode),
  }).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'State not found');
  return toDto(doc);
}

export async function listStates(
  query: unknown,
): Promise<{ items: StateDto[]; pagination: PageMeta }> {
  const { status, countryCode, ...page } = parse(listStatesQuerySchema, query);
  const filter = { ...(status ? { status } : {}), ...(countryCode ? { countryCode } : {}) };
  const [docs, total] = await Promise.all([
    StateModel.find(filter)
      .sort({ name: 1, _id: 1 })
      .skip(toSkipLimit(page).skip)
      .limit(page.limit)
      .lean(),
    StateModel.countDocuments(filter),
  ]);
  return paginated(docs.map(toDto), buildPageMeta(page, total)) as {
    items: StateDto[];
    pagination: PageMeta;
  };
}

export async function renameState(
  countryCode: string,
  stateCode: string,
  input: unknown,
): Promise<StateDto> {
  const key = {
    countryCode: parse(countryCodeSchema, countryCode),
    stateCode: parse(stateCodeSchema, stateCode),
  };
  const { name } = parse(updateNameSchema, input);
  return inTransaction(async (session) => {
    const before = await StateModel.findOne(key).session(session).lean();
    if (!before) throw new AppError('NOT_FOUND', 'State not found');
    const after = await StateModel.findOneAndUpdate(
      key,
      { $set: { name } },
      { returnDocument: 'after', session },
    ).lean();
    await recordAudit(
      {
        action: 'catalog.state_updated',
        entity: 'state',
        entityId: `${key.countryCode}-${key.stateCode}`,
        oldValue: { name: before.name },
        newValue: { name },
      },
      { session },
    );
    return toDto(after as NonNullable<typeof after>);
  });
}

export async function setStateStatus(
  countryCode: string,
  stateCode: string,
  status: ActivationStatus,
): Promise<StateDto> {
  const key = {
    countryCode: parse(countryCodeSchema, countryCode),
    stateCode: parse(stateCodeSchema, stateCode),
  };
  return inTransaction(async (session) => {
    const current = await StateModel.findOne(key).session(session).lean();
    if (!current) throw new AppError('NOT_FOUND', 'State not found');
    if (current.status === status) return toDto(current);

    if (status === 'active') {
      await requireActiveParent(CountryModel, { countryCode: key.countryCode }, 'Country', session);
    } else if (await CityModel.exists({ ...key, status: 'active' }).session(session)) {
      throw conflict('Deactivate the active cities of this state first');
    }
    const updated = await StateModel.findOneAndUpdate(
      key,
      { $set: { status } },
      { returnDocument: 'after', session },
    ).lean();
    await recordAudit(
      {
        action: 'catalog.state_status_changed',
        entity: 'state',
        entityId: `${key.countryCode}-${key.stateCode}`,
        oldValue: { status: current.status },
        newValue: { status },
      },
      { session },
    );
    return toDto(updated as NonNullable<typeof updated>);
  });
}

// ---------------------------------------------------------------------------------------------
// Cities
// ---------------------------------------------------------------------------------------------

export async function createCity(input: CreateCityInput): Promise<CityDto> {
  const data = parse(createCitySchema, input);
  const parentKey = { countryCode: data.countryCode, stateCode: data.stateCode };
  try {
    return await inTransaction(async (session) => {
      if (data.status === 'active') {
        await requireActiveParent(
          CountryModel,
          { countryCode: data.countryCode },
          'Country',
          session,
        );
        await requireActiveParent(StateModel, parentKey, 'State', session);
      } else {
        await requireParentExists(StateModel, parentKey, 'stateCode', 'state', session);
      }
      const [created] = await CityModel.create([data], { session });
      if (!created) throw new Error('City was not created');
      await recordAudit(
        {
          action: 'catalog.city_created',
          entity: 'city',
          entityId: created._id.toString(),
          newValue: data,
        },
        { session },
      );
      return toDto(created.toObject());
    });
  } catch (error) {
    throw duplicateOr(
      error,
      `City ${data.countryCode}-${data.stateCode}-${data.cityCode} already exists`,
    );
  }
}

export async function getCityById(id: string): Promise<CityDto> {
  if (!isObjectIdString(id)) throw new AppError('NOT_FOUND', 'City not found');
  const doc = await CityModel.findById(id).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'City not found');
  return toDto(doc);
}

export async function getCityByCode(
  countryCode: string,
  stateCode: string,
  cityCode: string,
): Promise<CityDto> {
  const doc = await CityModel.findOne({
    countryCode: parse(countryCodeSchema, countryCode),
    stateCode: parse(stateCodeSchema, stateCode),
    cityCode: parse(cityCodeSchema, cityCode),
  }).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'City not found');
  return toDto(doc);
}

export async function listCities(
  query: unknown,
): Promise<{ items: CityDto[]; pagination: PageMeta }> {
  const { status, countryCode, stateCode, ...page } = parse(listCitiesQuerySchema, query);
  const filter = {
    ...(status ? { status } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(stateCode ? { stateCode } : {}),
  };
  const [docs, total] = await Promise.all([
    CityModel.find(filter)
      .sort({ name: 1, _id: 1 })
      .skip(toSkipLimit(page).skip)
      .limit(page.limit)
      .lean(),
    CityModel.countDocuments(filter),
  ]);
  return paginated(docs.map(toDto), buildPageMeta(page, total)) as {
    items: CityDto[];
    pagination: PageMeta;
  };
}

/** Updates the editable fields of a city (name, local names, languages). Codes and status are not editable here. */
export async function updateCity(id: string, input: UpdateCityInput): Promise<CityDto> {
  const patch = parse(updateCitySchema, input);
  if (!isObjectIdString(id)) throw new AppError('NOT_FOUND', 'City not found');
  return inTransaction(async (session) => {
    const before = await CityModel.findById(id).session(session).lean();
    if (!before) throw new AppError('NOT_FOUND', 'City not found');

    const set: Partial<{ name: string; localNames: LocalNames; supportedLanguages: Language[] }> =
      {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.localNames !== undefined) set.localNames = patch.localNames;
    if (patch.supportedLanguages !== undefined) set.supportedLanguages = patch.supportedLanguages;

    const after = await CityModel.findByIdAndUpdate(
      id,
      { $set: set },
      { returnDocument: 'after', session },
    ).lean();
    await recordAudit(
      {
        action: 'catalog.city_updated',
        entity: 'city',
        entityId: id,
        oldValue: Object.fromEntries(
          Object.keys(set).map((key) => [key, before[key as keyof typeof before]]),
        ),
        newValue: set,
      },
      { session },
    );
    return toDto(after as NonNullable<typeof after>);
  });
}

export async function setCityStatus(id: string, status: ActivationStatus): Promise<CityDto> {
  if (!isObjectIdString(id)) throw new AppError('NOT_FOUND', 'City not found');
  return inTransaction(async (session) => {
    const current = await CityModel.findById(id).session(session).lean();
    if (!current) throw new AppError('NOT_FOUND', 'City not found');
    if (current.status === status) return toDto(current);

    if (status === 'active') {
      await requireActiveParent(
        CountryModel,
        { countryCode: current.countryCode },
        'Country',
        session,
      );
      await requireActiveParent(
        StateModel,
        { countryCode: current.countryCode, stateCode: current.stateCode },
        'State',
        session,
      );
    }
    const updated = await CityModel.findByIdAndUpdate(
      id,
      { $set: { status } },
      { returnDocument: 'after', session },
    ).lean();
    await recordAudit(
      {
        action: 'catalog.city_status_changed',
        entity: 'city',
        entityId: id,
        oldValue: { status: current.status },
        newValue: { status },
      },
      { session },
    );
    return toDto(updated as NonNullable<typeof updated>);
  });
}

/** Typed city id for other modules that store a city reference. */
export const cityIdOf = (city: Pick<CityDto, 'id'>): CityId => asId<'City'>(city.id);
