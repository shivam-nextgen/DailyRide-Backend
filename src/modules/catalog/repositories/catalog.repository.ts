import { runInTransaction } from '@/database/index.js';
import { isObjectIdString } from '@/types/ids.js';
import { toCatalogDto } from '../helpers/catalog-mapper.helper.js';
import type {
  CatalogRepository,
  CityDto,
  CountryDto,
  StateDto,
} from '../interfaces/catalog.interface.js';
import { CityModel, CountryModel, StateModel } from '../models/catalog.model.js';

/** Creates the Mongoose-backed repository for countries, states, and cities. */
export function createCatalogRepository(): CatalogRepository {
  return {
    runInTransaction,

    async createCountry(data, session) {
      const [created] = await CountryModel.create([data], { session });
      if (!created) throw new Error('Country was not created');
      return toCatalogDto<CountryDto>(created.toObject());
    },

    async findCountryByCode(countryCode, session) {
      const query = CountryModel.findOne({ countryCode });
      const doc = await (session ? query.session(session) : query).lean();
      return doc ? toCatalogDto<CountryDto>(doc) : null;
    },

    async listCountries(filter, skip, limit) {
      const [docs, total] = await Promise.all([
        CountryModel.find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(),
        CountryModel.countDocuments(filter),
      ]);
      return { items: docs.map((doc) => toCatalogDto<CountryDto>(doc)), total };
    },

    async updateCountryName(countryCode, name, session) {
      const updated = await CountryModel.findOneAndUpdate(
        { countryCode },
        { $set: { name } },
        { returnDocument: 'after', session },
      ).lean();
      return updated ? toCatalogDto<CountryDto>(updated) : null;
    },

    async updateCountryStatus(countryCode, status, session) {
      const updated = await CountryModel.findOneAndUpdate(
        { countryCode },
        { $set: { status } },
        { returnDocument: 'after', session },
      ).lean();
      return updated ? toCatalogDto<CountryDto>(updated) : null;
    },

    async hasActiveStates(countryCode, session) {
      return Boolean(await StateModel.exists({ countryCode, status: 'active' }).session(session));
    },

    async requireActiveCountry(countryCode, session) {
      // Touch `__v` inside the transaction so concurrent parent deactivation conflicts cleanly.
      const result = await CountryModel.updateOne(
        { countryCode, status: 'active' },
        { $inc: { __v: 1 } },
        { session, timestamps: false },
      );
      return result.matchedCount === 1;
    },

    async countryExists(countryCode, session) {
      return Boolean(await CountryModel.exists({ countryCode }).session(session));
    },

    async createState(data, session) {
      const [created] = await StateModel.create([data], { session });
      if (!created) throw new Error('State was not created');
      return toCatalogDto<StateDto>(created.toObject());
    },

    async findStateByCode(countryCode, stateCode, session) {
      const query = StateModel.findOne({ countryCode, stateCode });
      const doc = await (session ? query.session(session) : query).lean();
      return doc ? toCatalogDto<StateDto>(doc) : null;
    },

    async listStates(filter, skip, limit) {
      const [docs, total] = await Promise.all([
        StateModel.find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(),
        StateModel.countDocuments(filter),
      ]);
      return { items: docs.map((doc) => toCatalogDto<StateDto>(doc)), total };
    },

    async updateStateName(countryCode, stateCode, name, session) {
      const updated = await StateModel.findOneAndUpdate(
        { countryCode, stateCode },
        { $set: { name } },
        { returnDocument: 'after', session },
      ).lean();
      return updated ? toCatalogDto<StateDto>(updated) : null;
    },

    async updateStateStatus(countryCode, stateCode, status, session) {
      const updated = await StateModel.findOneAndUpdate(
        { countryCode, stateCode },
        { $set: { status } },
        { returnDocument: 'after', session },
      ).lean();
      return updated ? toCatalogDto<StateDto>(updated) : null;
    },

    async hasActiveCities(countryCode, stateCode, session) {
      return Boolean(
        await CityModel.exists({ countryCode, stateCode, status: 'active' }).session(session),
      );
    },

    async requireActiveState(countryCode, stateCode, session) {
      const result = await StateModel.updateOne(
        { countryCode, stateCode, status: 'active' },
        { $inc: { __v: 1 } },
        { session, timestamps: false },
      );
      return result.matchedCount === 1;
    },

    async stateExists(countryCode, stateCode, session) {
      return Boolean(await StateModel.exists({ countryCode, stateCode }).session(session));
    },

    async createCity(data, session) {
      const [created] = await CityModel.create([data], { session });
      if (!created) throw new Error('City was not created');
      return toCatalogDto<CityDto>(created.toObject());
    },

    async findCityById(id, session) {
      if (!isObjectIdString(id)) return null;
      const query = CityModel.findById(id);
      const doc = await (session ? query.session(session) : query).lean();
      return doc ? toCatalogDto<CityDto>(doc) : null;
    },

    async findCityByCode(countryCode, stateCode, cityCode) {
      const doc = await CityModel.findOne({ countryCode, stateCode, cityCode }).lean();
      return doc ? toCatalogDto<CityDto>(doc) : null;
    },

    async listCities(filter, skip, limit) {
      const [docs, total] = await Promise.all([
        CityModel.find(filter).sort({ name: 1, _id: 1 }).skip(skip).limit(limit).lean(),
        CityModel.countDocuments(filter),
      ]);
      return { items: docs.map((doc) => toCatalogDto<CityDto>(doc)), total };
    },

    async updateCityFields(id, set, session) {
      const updated = await CityModel.findByIdAndUpdate(
        id,
        { $set: set },
        { returnDocument: 'after', session },
      ).lean();
      return updated ? toCatalogDto<CityDto>(updated) : null;
    },

    async updateCityStatus(id, status, session) {
      const updated = await CityModel.findByIdAndUpdate(
        id,
        { $set: { status } },
        { returnDocument: 'after', session },
      ).lean();
      return updated ? toCatalogDto<CityDto>(updated) : null;
    },

    async findActiveCityIds(cityIds) {
      const validIds = [...new Set(cityIds)].filter(isObjectIdString);
      if (validIds.length === 0) return new Set();
      const active = await CityModel.find({ _id: { $in: validIds }, status: 'active' })
        .select('_id')
        .lean();
      return new Set(active.map((city) => city._id.toString()));
    },
  };
}
