import type { RecurringRideRepository } from '../interfaces/rides.interface.js';
import { RecurringRideModel, type RecurringRideDocument } from '../models/recurring-ride.model.js';
import { RideModel } from '../models/ride.model.js';

/** Creates the Mongoose-backed repository for recurring commute templates and occurrence deduplication. */
export function createRecurringRideRepository(): RecurringRideRepository {
  return {
    async create(doc) {
      const created = await RecurringRideModel.create(doc);
      return created.toObject() as unknown as RecurringRideDocument;
    },

    async existsOccurrence(occurrenceKey) {
      const existing = await RideModel.exists({ recurringOccurrenceKey: occurrenceKey });
      return existing !== null;
    },
  };
}
