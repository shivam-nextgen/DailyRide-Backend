import { z } from 'zod';
import { ServiceAreaStatus } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';
import { pageQuerySchema } from '@/utils/pagination.js';
import { ZONE_CODE } from '../models/service-area.model.js';

/** Validates and uppercases a service zone code inside a city. */
export const zoneCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    ZONE_CODE,
    'Zone code must be 2 to 16 letters, digits or underscores, starting with a letter',
  );

/** Request schema for creating a new draft service-area boundary version. */
export const createServiceAreaSchema = z
  .object({
    cityId: idSchema<'City'>(),
    zoneCode: zoneCodeSchema,
    name: z.string().trim().min(1).max(100),
    boundary: z.unknown(),
    source: z.string().trim().min(1).max(500).optional(),
    notes: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

/** Validates a WGS 84 `[longitude, latitude]` coordinate pair. */
export const pointSchema = z
  .tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)])
  .refine(
    ([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat),
    'Coordinates must be finite',
  );

/** Spatial containment query input schema. */
export const locateSchema = z
  .object({ point: pointSchema, cityId: idSchema<'City'>().optional() })
  .strict();

/** Paginated list query schema for service-area versions. */
export const listServiceAreasSchema = pageQuerySchema.and(
  z.object({
    cityId: idSchema<'City'>().optional(),
    zoneCode: zoneCodeSchema.optional(),
    status: ServiceAreaStatus.schema.optional(),
  }),
);

export type CreateServiceAreaInput = z.input<typeof createServiceAreaSchema>;

/** Schema validating GeoJSON boundary seed files stored under `data/service-areas/`. */
export const boundaryFileSchema = z.object({
  type: z.literal('Feature'),
  properties: z.object({
    countryCode: z.string(),
    stateCode: z.string(),
    cityCode: z.string(),
    zoneCode: zoneCodeSchema,
    name: z.string().min(1),
    source: z.string().optional(),
    notes: z.string().optional(),
  }),
  geometry: z.unknown(),
});
