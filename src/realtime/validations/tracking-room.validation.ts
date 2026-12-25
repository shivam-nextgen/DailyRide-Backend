import { z } from 'zod';
import { isObjectIdString } from '@/types/ids.js';

/** Payload schema shared by `ride:join` and `ride:leave` Socket.IO room commands. */
export const rideRoomPayloadSchema = z
  .object({
    ride_id: z.string().refine(isObjectIdString, 'Invalid ride_id'),
  })
  .strict();

export type RideRoomPayload = z.output<typeof rideRoomPayloadSchema>;
