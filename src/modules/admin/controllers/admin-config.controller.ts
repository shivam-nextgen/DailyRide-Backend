import type { RequestHandler } from 'express';
import type { z } from 'zod';
import type {
  CreateCityInput,
  listCitiesQuerySchema,
  UpdateCityInput,
} from '@/modules/catalog/catalog.validation.js';
import type {
  CreateDocumentTypeInput,
  UpdateDocumentTypeInput,
} from '@/modules/driver/document-type.service.js';
import type {
  CreateServiceAreaInput,
  listServiceAreasSchema,
} from '@/modules/service-areas/service-area.validation.js';
import type {
  CreateVehicleTypeInput,
  UpdateVehicleTypeConfigInput,
} from '@/modules/vehicles/vehicle-type.service.js';
import type { VehicleTypeCode } from '@/types/enums.js';
import { successBody } from '@/utils/response.js';
import type { AdminConfigService } from '../interfaces/admin-config.interface.js';
import type {
  AreaParams,
  CityParams,
  DocumentTypeParams,
  InitialCityConfigBody,
  SetCityStatusBody,
  UpdateBookingSettingsBody,
} from '../validations/admin-config.validation.js';

export interface AdminConfigController {
  listCities: RequestHandler;
  createCity: RequestHandler;
  updateCity: RequestHandler;
  setCityStatus: RequestHandler;
  listServiceAreas: RequestHandler;
  createServiceAreaDraft: RequestHandler;
  activateServiceArea: RequestHandler;
  retireServiceArea: RequestHandler;
  getActiveCityConfig: RequestHandler;
  createInitialCityConfig: RequestHandler;
  publishCityConfig: RequestHandler;
  getBookingSettings: RequestHandler;
  updateBookingSettings: RequestHandler;
  listDocumentTypes: RequestHandler;
  createDocumentType: RequestHandler;
  updateDocumentType: RequestHandler;
  listVehicleTypes: RequestHandler;
  createVehicleType: RequestHandler;
  updateVehicleType: RequestHandler;
}

/** Creates HTTP controller handlers for admin configuration and master-data endpoints. */
export function createAdminConfigController(config: AdminConfigService): AdminConfigController {
  return {
    async listCities(req, res) {
      const data = await config.listCities(
        req.query as unknown as z.output<typeof listCitiesQuerySchema>,
      );
      res.status(200).json(successBody(data, 'OK'));
    },

    async createCity(req, res) {
      const city = await config.createCity(req.body as CreateCityInput);
      res.status(201).json(successBody(city, 'City created'));
    },

    async updateCity(req, res) {
      const { cityId } = req.params as CityParams;
      const city = await config.updateCity(cityId, req.body as UpdateCityInput);
      res.status(200).json(successBody(city, 'City updated'));
    },

    async setCityStatus(req, res) {
      const { cityId } = req.params as CityParams;
      const { status } = req.body as SetCityStatusBody;
      const city = await config.setCityStatus(cityId, status);
      res.status(200).json(successBody(city, 'City status updated'));
    },

    async listServiceAreas(req, res) {
      const data = await config.listServiceAreas(
        req.query as unknown as z.output<typeof listServiceAreasSchema>,
      );
      res.status(200).json(successBody(data, 'OK'));
    },

    async createServiceAreaDraft(req, res) {
      const area = await config.createServiceAreaDraft(req.body as CreateServiceAreaInput);
      res.status(201).json(successBody(area, 'Service area draft created'));
    },

    async activateServiceArea(req, res) {
      const { areaId } = req.params as AreaParams;
      const area = await config.activateServiceArea(areaId);
      res.status(200).json(successBody(area, 'Service area activated'));
    },

    async retireServiceArea(req, res) {
      const { areaId } = req.params as AreaParams;
      const area = await config.retireServiceArea(areaId);
      res.status(200).json(successBody(area, 'Service area retired'));
    },

    async getActiveCityConfig(req, res) {
      const { cityId } = req.params as CityParams;
      const cfg = await config.getActiveCityConfig(cityId);
      res.status(200).json(successBody(cfg, 'OK'));
    },

    async createInitialCityConfig(req, res) {
      const { cityId } = req.params as CityParams;
      const body = req.body as InitialCityConfigBody;
      const cfg = await config.createInitialCityConfig({ cityId, ...body });
      res.status(201).json(successBody(cfg, 'Initial city configuration created'));
    },

    async publishCityConfig(req, res) {
      const { cityId } = req.params as CityParams;
      const result = await config.publishCityConfig(cityId, req.body);
      res.status(200).json(successBody(result, 'City configuration published'));
    },

    async getBookingSettings(_req, res) {
      const settings = await config.getBookingSettings();
      res.status(200).json(successBody(settings, 'OK'));
    },

    async updateBookingSettings(req, res) {
      const body = req.body as UpdateBookingSettingsBody;
      const settings = await config.updateBookingSettings({
        patch: body.patch,
        reason: body.reason,
      });
      res.status(200).json(successBody(settings, 'Booking settings updated'));
    },

    async listDocumentTypes(req, res) {
      const data = await config.listDocumentTypes(req.query);
      res.status(200).json(successBody(data, 'OK'));
    },

    async createDocumentType(req, res) {
      const docType = await config.createDocumentType(req.body as CreateDocumentTypeInput);
      res.status(201).json(successBody(docType, 'Document type created'));
    },

    async updateDocumentType(req, res) {
      const { documentTypeId } = req.params as DocumentTypeParams;
      const docType = await config.updateDocumentType(
        documentTypeId,
        req.body as UpdateDocumentTypeInput,
      );
      res.status(200).json(successBody(docType, 'Document type updated'));
    },

    async listVehicleTypes(_req, res) {
      const data = await config.listVehicleTypes();
      res.status(200).json(successBody(data, 'OK'));
    },

    async createVehicleType(req, res) {
      const data = await config.createVehicleType(req.body as CreateVehicleTypeInput);
      res.status(201).json(successBody(data, 'Vehicle type created'));
    },

    async updateVehicleType(req, res) {
      const { code } = req.params as { code: VehicleTypeCode };
      const data = await config.updateVehicleType(code, req.body as UpdateVehicleTypeConfigInput);
      res.status(200).json(successBody(data, 'Vehicle type updated'));
    },
  };
}
