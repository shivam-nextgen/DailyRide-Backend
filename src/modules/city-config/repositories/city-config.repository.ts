import { runInTransaction } from '@/database/index.js';
import type {
  CityConfigRepository,
  StoredCityConfigRecord,
} from '../interfaces/city-config.interface.js';
import { CityConfigModel } from '../models/city-config.model.js';

/** Creates the Mongoose-backed repository for versioned `cityConfigs` documents. */
export function createCityConfigRepository(): CityConfigRepository {
  return {
    runInTransaction,

    async findActiveByCityId(cityId, session) {
      const query = CityConfigModel.findOne({ cityId, status: 'active' });
      const doc = await (session ? query.session(session) : query).lean();
      return (doc as StoredCityConfigRecord | null) ?? null;
    },

    async findVersion(cityId, version) {
      const doc = await CityConfigModel.findOne({ cityId, version }).lean();
      return (doc as StoredCityConfigRecord | null) ?? null;
    },

    async listVersions(cityId, skip, limit) {
      const [docs, total] = await Promise.all([
        CityConfigModel.find({ cityId }).sort({ version: -1 }).skip(skip).limit(limit).lean(),
        CityConfigModel.countDocuments({ cityId }),
      ]);
      return { docs: docs as unknown as StoredCityConfigRecord[], total };
    },

    async existsForCity(cityId, session) {
      const query = CityConfigModel.exists({ cityId });
      return Boolean(await (session ? query.session(session) : query));
    },

    async createVersion(record, session) {
      const [created] = await CityConfigModel.create([record], { session });
      if (!created) throw new Error('City configuration was not created');
      return created.toObject() as unknown as StoredCityConfigRecord;
    },

    async retireVersion(configId, retiredAt, session) {
      await CityConfigModel.updateOne(
        { _id: configId, status: 'active' },
        { $set: { status: 'retired', effectiveTo: retiredAt } },
        { session },
      );
    },
  };
}
