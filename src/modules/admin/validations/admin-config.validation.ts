import { z } from 'zod';
import { cityConfigPatchSchema } from '@/modules/city-config/city-config.validation.js';
import { createServiceAreaSchema } from '@/modules/service-areas/service-area.validation.js';
import { ActivationStatus } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';
import { bookingSettingsPatchSchema } from './booking-settings.validation.js';

/** Path params for city config / city status endpoints. */
export const cityParamsSchema = z.object({ cityId: idSchema<'City'>() });
export type CityParams = z.output<typeof cityParamsSchema>;

/** Path params for service-area lifecycle endpoints. */
export const areaParamsSchema = z.object({ areaId: idSchema<'ServiceArea'>() });
export type AreaParams = z.output<typeof areaParamsSchema>;

/** Path params for document-type management endpoints. */
export const documentTypeParamsSchema = z.object({
  documentTypeId: idSchema<'DocumentType'>(),
});
export type DocumentTypeParams = z.output<typeof documentTypeParamsSchema>;

/** Body schema for updating a city's activation status. */
export const setCityStatusBodySchema = z.object({ status: ActivationStatus.schema }).strict();
export type SetCityStatusBody = z.output<typeof setCityStatusBodySchema>;

/** Body schema for creating the initial version of a city's configuration. */
export const initialCityConfigBodySchema = z
  .object({
    values: cityConfigPatchSchema.optional(),
    reason: z.string().trim().min(3).max(500).default('Initial configuration'),
  })
  .strict();
export type InitialCityConfigBody = z.output<typeof initialCityConfigBodySchema>;

/** Body schema for drafting a new GeoJSON service area. */
export const createZoneBodySchema = createServiceAreaSchema;

/** Body schema for updating global booking settings with a mandatory audit reason. */
export const updateBookingSettingsBodySchema = z
  .object({
    patch: bookingSettingsPatchSchema,
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
export type UpdateBookingSettingsBody = z.output<typeof updateBookingSettingsBodySchema>;
