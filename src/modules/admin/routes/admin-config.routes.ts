import { Router, type RequestHandler } from 'express';
import { actorContext } from '@/middlewares/actor-context.js';
import { requirePermission } from '@/middlewares/authorize.js';
import { validate, validateBody, validateParams, validateQuery } from '@/middlewares/validate.js';
import {
  createCitySchema,
  listCitiesQuerySchema,
  updateCitySchema,
} from '@/modules/catalog/catalog.validation.js';
import { publishCityConfigSchema } from '@/modules/city-config/city-config.validation.js';
import {
  createDocumentTypeSchema,
  listAdminDocumentTypesQuerySchema,
  updateDocumentTypeSchema,
} from '@/modules/driver/document-type.service.js';
import { listServiceAreasSchema } from '@/modules/service-areas/service-area.validation.js';
import {
  createVehicleTypeSchema,
  updateVehicleTypeConfigSchema,
  vehicleTypeCodeParamsSchema,
} from '@/modules/vehicles/vehicle-type.service.js';
import type { Permission } from '@/types/permissions.js';
import { createAdminConfigController } from '../controllers/admin-config.controller.js';
import type { AdminConfigService } from '../interfaces/admin-config.interface.js';
import {
  areaParamsSchema,
  cityParamsSchema,
  createZoneBodySchema,
  documentTypeParamsSchema,
  initialCityConfigBodySchema,
  setCityStatusBodySchema,
  updateBookingSettingsBodySchema,
} from '../validations/admin-config.validation.js';

export interface AdminConfigRouterDependencies {
  config: AdminConfigService;
  authenticateAdmin: RequestHandler;
}

/**
 * Admin configuration routes. Every route runs behind
 * `authenticateAdmin -> actorContext -> requirePermission(...)` and delegates to `AdminConfigController`.
 */
export function createAdminConfigRouter({
  config,
  authenticateAdmin,
}: AdminConfigRouterDependencies): Router {
  const router = Router();
  const controller = createAdminConfigController(config);
  const guard = (permission: Permission): RequestHandler[] => [
    authenticateAdmin,
    actorContext,
    requirePermission(permission),
  ];

  // --- Cities ---
  router.get(
    '/admin/cities',
    ...guard('masterdata.manage'),
    validateQuery(listCitiesQuerySchema),
    controller.listCities,
  );
  router.post(
    '/admin/cities',
    ...guard('masterdata.manage'),
    validateBody(createCitySchema),
    controller.createCity,
  );
  router.put(
    '/admin/cities/:cityId',
    ...guard('masterdata.manage'),
    validate({ params: cityParamsSchema, body: updateCitySchema }),
    controller.updateCity,
  );
  router.put(
    '/admin/cities/:cityId/status',
    ...guard('masterdata.manage'),
    validate({ params: cityParamsSchema, body: setCityStatusBodySchema }),
    controller.setCityStatus,
  );

  // --- Service areas ---
  router.get(
    '/admin/service-areas',
    ...guard('masterdata.manage'),
    validateQuery(listServiceAreasSchema),
    controller.listServiceAreas,
  );
  router.post(
    '/admin/service-areas',
    ...guard('masterdata.manage'),
    validateBody(createZoneBodySchema),
    controller.createServiceAreaDraft,
  );
  router.post(
    '/admin/service-areas/:areaId/activate',
    ...guard('masterdata.manage'),
    validateParams(areaParamsSchema),
    controller.activateServiceArea,
  );
  router.post(
    '/admin/service-areas/:areaId/retire',
    ...guard('masterdata.manage'),
    validateParams(areaParamsSchema),
    controller.retireServiceArea,
  );

  // --- City configuration ---
  router.get(
    '/admin/cities/:cityId/config',
    ...guard('settings.read'),
    validateParams(cityParamsSchema),
    controller.getActiveCityConfig,
  );
  router.post(
    '/admin/cities/:cityId/config',
    ...guard('settings.manage'),
    validate({ params: cityParamsSchema, body: initialCityConfigBodySchema }),
    controller.createInitialCityConfig,
  );
  router.put(
    '/admin/cities/:cityId/config',
    ...guard('settings.manage'),
    validate({ params: cityParamsSchema, body: publishCityConfigSchema }),
    controller.publishCityConfig,
  );

  // --- Global booking settings ---
  router.get('/admin/settings/booking', ...guard('settings.read'), controller.getBookingSettings);
  router.put(
    '/admin/settings/booking',
    ...guard('settings.manage'),
    validateBody(updateBookingSettingsBodySchema),
    controller.updateBookingSettings,
  );

  // --- Document types ---
  router.get(
    '/admin/document-types',
    ...guard('masterdata.manage'),
    validateQuery(listAdminDocumentTypesQuerySchema),
    controller.listDocumentTypes,
  );
  router.post(
    '/admin/document-types',
    ...guard('masterdata.manage'),
    validateBody(createDocumentTypeSchema),
    controller.createDocumentType,
  );
  router.put(
    '/admin/document-types/:documentTypeId',
    ...guard('masterdata.manage'),
    validate({ params: documentTypeParamsSchema, body: updateDocumentTypeSchema }),
    controller.updateDocumentType,
  );

  // --- Vehicle types ---
  router.get('/admin/vehicle-types', ...guard('masterdata.manage'), controller.listVehicleTypes);
  router.post(
    '/admin/vehicle-types',
    ...guard('masterdata.manage'),
    validateBody(createVehicleTypeSchema),
    controller.createVehicleType,
  );
  router.put(
    '/admin/vehicle-types/:code',
    ...guard('masterdata.manage'),
    validate({ params: vehicleTypeCodeParamsSchema, body: updateVehicleTypeConfigSchema }),
    controller.updateVehicleType,
  );

  return router;
}

/** Dependencies for listing routes (OpenAPI coverage checks) without a database. */
export function inertAdminConfigDependencies(): AdminConfigRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert admin config dependencies cannot handle requests');
  };
  return {
    config: {
      listCities: unavailable,
      createCity: unavailable,
      updateCity: unavailable,
      setCityStatus: unavailable,
      listServiceAreas: unavailable,
      createServiceAreaDraft: unavailable,
      activateServiceArea: unavailable,
      retireServiceArea: unavailable,
      getActiveCityConfig: unavailable,
      createInitialCityConfig: unavailable,
      publishCityConfig: unavailable,
      getBookingSettings: unavailable,
      updateBookingSettings: unavailable,
      listDocumentTypes: unavailable,
      createDocumentType: unavailable,
      updateDocumentType: unavailable,
      listVehicleTypes: unavailable,
      createVehicleType: unavailable,
      updateVehicleType: unavailable,
    },
    authenticateAdmin: (_req, _res, next) => {
      next(new Error('Inert admin config dependencies cannot handle requests'));
    },
  };
}
