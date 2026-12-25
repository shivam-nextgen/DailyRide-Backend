import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { actorContext } from '../../middlewares/actor-context.js';
import { requirePermission } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { ActivationStatus } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { successBody } from '../../utils/response.js';
import {
  createCity,
  listCities,
  setCityStatus,
  updateCity,
  type CityDto,
} from '../catalog/catalog.service.js';
import {
  createCitySchema,
  listCitiesQuerySchema,
  updateCitySchema,
  type CreateCityInput,
  type UpdateCityInput,
} from '../catalog/catalog.validation.js';
import {
  createInitialCityConfig,
  getActiveCityConfig,
  publishCityConfig,
  type CityConfigDto,
} from '../city-config/city-config.service.js';
import {
  cityConfigPatchSchema,
  publishCityConfigSchema,
} from '../city-config/city-config.validation.js';
import {
  activateServiceArea,
  createServiceAreaDraft,
  listServiceAreas,
  retireServiceArea,
  type ServiceAreaDetail,
  type ServiceAreaSummary,
} from '../service-areas/service-area.service.js';
import {
  createServiceAreaSchema,
  listServiceAreasSchema,
} from '../service-areas/service-area.validation.js';
import {
  createDocumentType,
  createDocumentTypeSchema,
  listAdminDocumentTypes,
  listAdminDocumentTypesQuerySchema,
  updateDocumentType,
  updateDocumentTypeSchema,
  type AdminDocumentTypeDto,
  type CreateDocumentTypeInput,
  type ListAdminDocumentTypesQuery,
  type UpdateDocumentTypeInput,
} from '../driver/document-type.service.js';
import {
  createVehicleType,
  createVehicleTypeSchema,
  listAdminVehicleTypes,
  updateVehicleTypeConfig,
  updateVehicleTypeConfigSchema,
  vehicleTypeCodeParamsSchema,
  type AdminVehicleTypeDto,
  type CreateVehicleTypeInput,
  type UpdateVehicleTypeConfigInput,
} from '../vehicles/vehicle-type.service.js';
import type { VehicleTypeCode } from '../../types/enums.js';
import {
  bookingSettingsPatchSchema,
  createBookingSettingsService,
  type BookingSettings,
  type BookingSettingsPatch,
} from './app-setting.model.js';

export interface AdminConfigService {
  listCities(query: z.output<typeof listCitiesQuerySchema>): Promise<unknown>;
  createCity(input: CreateCityInput): Promise<CityDto>;
  updateCity(cityId: string, input: UpdateCityInput): Promise<CityDto>;
  setCityStatus(cityId: string, status: ActivationStatus): Promise<CityDto>;
  listServiceAreas(query: z.output<typeof listServiceAreasSchema>): Promise<unknown>;
  createServiceAreaDraft(
    input: z.input<typeof createServiceAreaSchema>,
  ): Promise<ServiceAreaDetail>;
  activateServiceArea(areaId: string): Promise<ServiceAreaSummary>;
  retireServiceArea(areaId: string): Promise<ServiceAreaSummary>;
  getActiveCityConfig(cityId: string): Promise<CityConfigDto>;
  createInitialCityConfig(input: unknown): Promise<CityConfigDto>;
  publishCityConfig(cityId: string, input: unknown): Promise<unknown>;
  getBookingSettings(): Promise<BookingSettings>;
  updateBookingSettings(input: {
    patch: BookingSettingsPatch;
    reason: string;
  }): Promise<BookingSettings>;
  listDocumentTypes(query: ListAdminDocumentTypesQuery): Promise<AdminDocumentTypeDto[]>;
  createDocumentType(input: CreateDocumentTypeInput): Promise<AdminDocumentTypeDto>;
  updateDocumentType(
    documentTypeId: string,
    input: UpdateDocumentTypeInput,
  ): Promise<AdminDocumentTypeDto>;
  listVehicleTypes(): Promise<AdminVehicleTypeDto[]>;
  createVehicleType(input: CreateVehicleTypeInput): Promise<AdminVehicleTypeDto>;
  updateVehicleType(
    code: VehicleTypeCode,
    input: UpdateVehicleTypeConfigInput,
  ): Promise<AdminVehicleTypeDto>;
}

export function createDefaultAdminConfigService(): AdminConfigService {
  const bookingSettings = createBookingSettingsService();
  return {
    listCities: (query) => listCities(query),
    createCity: (input) => createCity(input),
    updateCity: (cityId, input) => updateCity(cityId, input),
    setCityStatus: (cityId, status) => setCityStatus(cityId, status),
    listServiceAreas: (query) => listServiceAreas(query),
    createServiceAreaDraft: (input) => createServiceAreaDraft(input),
    activateServiceArea: (areaId) => activateServiceArea(areaId),
    retireServiceArea: (areaId) => retireServiceArea(areaId),
    getActiveCityConfig: (cityId) => getActiveCityConfig(cityId),
    createInitialCityConfig: (input) => createInitialCityConfig(input),
    publishCityConfig: (cityId, input) => publishCityConfig(cityId, input),
    getBookingSettings: () => bookingSettings.get(),
    updateBookingSettings: (input) => bookingSettings.update(input),
    listDocumentTypes: (query) => listAdminDocumentTypes(query),
    createDocumentType: (input) => createDocumentType(input),
    updateDocumentType: (documentTypeId, input) => updateDocumentType(documentTypeId, input),
    listVehicleTypes: () => listAdminVehicleTypes(),
    createVehicleType: (input) => createVehicleType(input),
    updateVehicleType: (code, input) => updateVehicleTypeConfig(code, input),
  };
}

export interface AdminConfigRouterDependencies {
  config: AdminConfigService;
  authenticateAdmin: RequestHandler;
}

const cityParamsSchema = z.object({ cityId: idSchema<'City'>() });
const areaParamsSchema = z.object({ areaId: idSchema<'ServiceArea'>() });
const documentTypeParamsSchema = z.object({ documentTypeId: idSchema<'DocumentType'>() });
const setCityStatusBodySchema = z.object({ status: ActivationStatus.schema }).strict();

const initialCityConfigBodySchema = z
  .object({
    values: cityConfigPatchSchema.optional(),
    reason: z.string().trim().min(3).max(500).default('Initial configuration'),
  })
  .strict();

const createZoneBodySchema = createServiceAreaSchema;

const updateBookingSettingsBodySchema = z
  .object({
    patch: bookingSettingsPatchSchema,
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/**
 * Admin configuration routes (H01). Every mutation runs behind
 * `authenticateAdmin -> actorContext -> requirePermission(...)` and delegates to the existing
 * transactional, audited domain services.
 */
export function createAdminConfigRouter({
  config,
  authenticateAdmin,
}: AdminConfigRouterDependencies): Router {
  const router = Router();
  const canMasterdata = requirePermission('masterdata.manage');
  const canReadSettings = requirePermission('settings.read');
  const canManageSettings = requirePermission('settings.manage');

  // --- Cities ---
  router.get(
    '/admin/cities',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ query: listCitiesQuerySchema }),
    async (req, res) => {
      const query = req.query as unknown as z.output<typeof listCitiesQuerySchema>;
      const data = await config.listCities(query);
      res.status(200).json(successBody(data, 'OK'));
    },
  );

  router.post(
    '/admin/cities',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ body: createCitySchema }),
    async (req, res) => {
      const city = await config.createCity(req.body as CreateCityInput);
      res.status(201).json(successBody(city, 'City created'));
    },
  );

  router.put(
    '/admin/cities/:cityId',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ params: cityParamsSchema, body: updateCitySchema }),
    async (req, res) => {
      const { cityId } = req.params as { cityId: string };
      const city = await config.updateCity(cityId, req.body as UpdateCityInput);
      res.status(200).json(successBody(city, 'City updated'));
    },
  );

  router.put(
    '/admin/cities/:cityId/status',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ params: cityParamsSchema, body: setCityStatusBodySchema }),
    async (req, res) => {
      const { cityId } = req.params as { cityId: string };
      const { status } = req.body as z.output<typeof setCityStatusBodySchema>;
      const city = await config.setCityStatus(cityId, status);
      res.status(200).json(successBody(city, 'City status updated'));
    },
  );

  // --- Service areas ---
  router.get(
    '/admin/service-areas',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ query: listServiceAreasSchema }),
    async (req, res) => {
      const query = req.query as unknown as z.output<typeof listServiceAreasSchema>;
      const data = await config.listServiceAreas(query);
      res.status(200).json(successBody(data, 'OK'));
    },
  );

  router.post(
    '/admin/service-areas',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ body: createZoneBodySchema }),
    async (req, res) => {
      const area = await config.createServiceAreaDraft(
        req.body as z.input<typeof createServiceAreaSchema>,
      );
      res.status(201).json(successBody(area, 'Service area draft created'));
    },
  );

  router.post(
    '/admin/service-areas/:areaId/activate',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ params: areaParamsSchema }),
    async (req, res) => {
      const { areaId } = req.params as { areaId: string };
      const area = await config.activateServiceArea(areaId);
      res.status(200).json(successBody(area, 'Service area activated'));
    },
  );

  router.post(
    '/admin/service-areas/:areaId/retire',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ params: areaParamsSchema }),
    async (req, res) => {
      const { areaId } = req.params as { areaId: string };
      const area = await config.retireServiceArea(areaId);
      res.status(200).json(successBody(area, 'Service area retired'));
    },
  );

  // --- City configuration (fare, commission, detour, vehicles) ---
  router.get(
    '/admin/cities/:cityId/config',
    authenticateAdmin,
    actorContext,
    canReadSettings,
    validate({ params: cityParamsSchema }),
    async (req, res) => {
      const { cityId } = req.params as { cityId: string };
      const cfg = await config.getActiveCityConfig(cityId);
      res.status(200).json(successBody(cfg, 'OK'));
    },
  );

  router.post(
    '/admin/cities/:cityId/config',
    authenticateAdmin,
    actorContext,
    canManageSettings,
    validate({ params: cityParamsSchema, body: initialCityConfigBodySchema }),
    async (req, res) => {
      const { cityId } = req.params as { cityId: string };
      const body = req.body as z.output<typeof initialCityConfigBodySchema>;
      const cfg = await config.createInitialCityConfig({ cityId, ...body });
      res.status(201).json(successBody(cfg, 'Initial city configuration created'));
    },
  );

  router.put(
    '/admin/cities/:cityId/config',
    authenticateAdmin,
    actorContext,
    canManageSettings,
    validate({ params: cityParamsSchema, body: publishCityConfigSchema }),
    async (req, res) => {
      const { cityId } = req.params as { cityId: string };
      const result = await config.publishCityConfig(cityId, req.body);
      res.status(200).json(successBody(result, 'City configuration published'));
    },
  );

  // --- Global booking settings ---
  router.get(
    '/admin/settings/booking',
    authenticateAdmin,
    actorContext,
    canReadSettings,
    async (_req, res) => {
      const settings = await config.getBookingSettings();
      res.status(200).json(successBody(settings, 'OK'));
    },
  );

  router.put(
    '/admin/settings/booking',
    authenticateAdmin,
    actorContext,
    canManageSettings,
    validate({ body: updateBookingSettingsBodySchema }),
    async (req, res) => {
      const body = req.body as z.output<typeof updateBookingSettingsBodySchema>;
      const settings = await config.updateBookingSettings({
        patch: body.patch,
        reason: body.reason,
      });
      res.status(200).json(successBody(settings, 'Booking settings updated'));
    },
  );

  // --- Document types (driver & vehicle KYC requirements) ---
  router.get(
    '/admin/document-types',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ query: listAdminDocumentTypesQuerySchema }),
    async (req, res) => {
      const query = req.query as unknown as ListAdminDocumentTypesQuery;
      const data = await config.listDocumentTypes(query);
      res.status(200).json(successBody(data, 'OK'));
    },
  );

  router.post(
    '/admin/document-types',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ body: createDocumentTypeSchema }),
    async (req, res) => {
      const docType = await config.createDocumentType(req.body as CreateDocumentTypeInput);
      res.status(201).json(successBody(docType, 'Document type created'));
    },
  );

  router.put(
    '/admin/document-types/:documentTypeId',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ params: documentTypeParamsSchema, body: updateDocumentTypeSchema }),
    async (req, res) => {
      const { documentTypeId } = req.params as { documentTypeId: string };
      const docType = await config.updateDocumentType(
        documentTypeId,
        req.body as UpdateDocumentTypeInput,
      );
      res.status(200).json(successBody(docType, 'Document type updated'));
    },
  );

  // --- Vehicle types (capacity & document requirements) ---
  router.get(
    '/admin/vehicle-types',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    async (_req, res) => {
      const data = await config.listVehicleTypes();
      res.status(200).json(successBody(data, 'OK'));
    },
  );

  router.post(
    '/admin/vehicle-types',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ body: createVehicleTypeSchema }),
    async (req, res) => {
      const data = await config.createVehicleType(req.body as CreateVehicleTypeInput);
      res.status(201).json(successBody(data, 'Vehicle type created'));
    },
  );

  router.put(
    '/admin/vehicle-types/:code',
    authenticateAdmin,
    actorContext,
    canMasterdata,
    validate({ params: vehicleTypeCodeParamsSchema, body: updateVehicleTypeConfigSchema }),
    async (req, res) => {
      const { code } = req.params as { code: VehicleTypeCode };
      const data = await config.updateVehicleType(code, req.body as UpdateVehicleTypeConfigInput);
      res.status(200).json(successBody(data, 'Vehicle type updated'));
    },
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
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
