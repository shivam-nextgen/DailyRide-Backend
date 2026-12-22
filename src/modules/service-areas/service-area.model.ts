import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';
import { ServiceAreaStatus } from '../../types/enums.js';

export const ZONE_CODE = /^[A-Z][A-Z0-9_]{1,15}$/; // for example MAIN or SOUTH_EXT

/**
 * One VERSION of a city's service zone. A boundary is never edited: a change is a new version
 * (draft, then activated), and the previous version is retired. Rides and bookings store the id of
 * the version they were created under, so history stays reproducible.
 */
export interface ServiceArea {
  cityId: Types.ObjectId;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  zoneCode: string;
  name: string;
  version: number;
  status: ServiceAreaStatus;
  boundary: { type: 'Polygon' | 'MultiPolygon'; coordinates: unknown };
  boundaryHash: string;
  vertexCount: number;
  polygonCount: number;
  areaKm2: number;
  bbox: number[];
  source?: string | undefined;
  notes?: string | undefined;
  effectiveFrom?: Date | undefined;
  effectiveTo?: Date | undefined;
}

const boundarySchema = new Schema(
  {
    type: { type: String, enum: ['Polygon', 'MultiPolygon'], required: true },
    // Nested arrays of positions. Shape and ranges are validated by normalizeBoundary() and
    // MongoDB's 2dsphere index, so Mongoose stores them as given.
    coordinates: { type: Schema.Types.Mixed, required: true },
  },
  { _id: false, strict: 'throw' },
);

const serviceAreaSchema = createSchema(
  {
    cityId: { ...refField('cities'), immutable: true },
    countryCode: { type: String, required: true, immutable: true },
    stateCode: { type: String, required: true, immutable: true },
    cityCode: { type: String, required: true, immutable: true },
    zoneCode: { type: String, required: true, immutable: true, match: ZONE_CODE },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    version: { ...countField({ min: 1 }), immutable: true },
    status: enumField(ServiceAreaStatus, { default: 'draft' }),
    boundary: { type: boundarySchema, required: true, immutable: true },
    boundaryHash: { type: String, required: true, immutable: true, match: /^[0-9a-f]{64}$/ },
    vertexCount: { ...countField({ min: 4 }), immutable: true },
    polygonCount: { ...countField({ min: 1 }), immutable: true },
    areaKm2: { type: Number, required: true, min: 0, immutable: true },
    bbox: { type: [Number], required: true, immutable: true },
    source: { type: String, maxlength: 500 },
    notes: { type: String, maxlength: 1000 },
    effectiveFrom: { type: Date },
    effectiveTo: { type: Date },
  },
  { collection: 'serviceAreas' },
);

// Identity and geometry are write-once: a change is a new version, never an edit.
lockFields(serviceAreaSchema, [
  'cityId',
  'countryCode',
  'stateCode',
  'cityCode',
  'zoneCode',
  'version',
  'boundary',
  'boundaryHash',
  'vertexCount',
  'polygonCount',
  'areaKm2',
  'bbox',
]);

export const ServiceAreaModel = defineModel<ServiceArea>('ServiceArea', serviceAreaSchema);
