import { Types } from 'mongoose';
import { z } from 'zod';

/** Maximum plausible road speed (m/s, ~216 km/h) used to filter GPS spikes. */
export const MAX_SPEED_MPS = 60;

/** Validation schema for driver Socket.IO live GPS telemetry payloads. */
export const driverLocationPayloadSchema = z
  .object({
    ride_id: z.string().refine((val) => Types.ObjectId.isValid(val), 'Invalid ride_id'),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    speed: z.number().finite().min(0).max(MAX_SPEED_MPS),
    bearing: z.number().finite().min(0).max(360),
    ts: z.number().int().finite().positive(),
  })
  .strict();

export type DriverLocationPayload = z.output<typeof driverLocationPayloadSchema>;
