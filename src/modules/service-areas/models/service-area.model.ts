import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '@/database/index.js';
import { ServiceAreaStatus } from '@/types/enums.js';

/** Service zone code pattern inside a city (e.g. `MAIN`, `SOUTH_EXT`). */
export const ZONE_CODE = /^[A-Z][A-Z0-9_]{1,15}$/;

/**
 * Immutable versioned GeoJSON boundary document for a city's service zone stored in `serviceAreas`.
 * Boundaries are never edited in place; updates publish a new version.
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

/** Mongoose model for service-area boundary versions. */
export const ServiceAreaModel = defineModel<ServiceArea>('ServiceArea', serviceAreaSchema);
