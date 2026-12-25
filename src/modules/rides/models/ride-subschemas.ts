import { Schema } from 'mongoose';
import { countField, geoPointSchema } from '@/database/index.js';

/** Shared address + GeoJSON point sub-schema used by rides and recurring ride templates. */
export const rideLocationSchema = new Schema(
  {
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
  },
  { _id: false, strict: 'throw' },
);

/** Shared ordered waypoint sub-schema used by rides and recurring ride templates. */
export const rideWaypointSchema = new Schema(
  {
    sequence: countField({ min: 1 }),
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
  },
  { _id: false, strict: 'throw' },
);
