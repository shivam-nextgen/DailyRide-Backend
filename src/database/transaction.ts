import mongoose, { type ClientSession } from 'mongoose';

/**
 * Runs work in a MongoDB transaction and returns its result. Transient conflicts are retried by
 * the driver (withTransaction). Everything done with session commits together or not at all.
 */
export async function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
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
