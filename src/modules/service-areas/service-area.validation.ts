import { z } from 'zod';
import { ServiceAreaStatus } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { pageQuerySchema } from '../../utils/pagination.js';
import { ZONE_CODE } from './service-area.model.js';

export const zoneCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    ZONE_CODE,
    'Zone code must be 2 to 16 letters, digits or underscores, starting with a letter',
  );

export const createServiceAreaSchema = z
  .object({
    cityId: idSchema<'City'>(),
    zoneCode: zoneCodeSchema,
    name: z.string().trim().min(1).max(100),
    /** GeoJSON Polygon or MultiPolygon. Checked in depth by normalizeBoundary(). */
    boundary: z.unknown(),
    source: z.string().trim().min(1).max(500).optional(),
    notes: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

/** `[longitude, latitude]` */
export const pointSchema = z
  .tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)])
  .refine(
    ([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat),
    'Coordinates must be finite',
  );

export const locateSchema = z
  .object({ point: pointSchema, cityId: idSchema<'City'>().optional() })
  .strict();

export const listServiceAreasSchema = pageQuerySchema.and(
  z.object({
    cityId: idSchema<'City'>().optional(),
    zoneCode: zoneCodeSchema.optional(),
    status: ServiceAreaStatus.schema.optional(),
  }),
);

export type CreateServiceAreaInput = z.input<typeof createServiceAreaSchema>;
