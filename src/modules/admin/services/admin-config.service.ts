import {
  createCity,
  listCities,
  setCityStatus,
  updateCity,
} from '@/modules/catalog/catalog.service.js';
import {
  createInitialCityConfig,
  getActiveCityConfig,
  publishCityConfig,
} from '@/modules/city-config/city-config.service.js';
import {
  createDocumentType,
  listAdminDocumentTypes,
  updateDocumentType,
} from '@/modules/driver/document-type.service.js';
import {
  activateServiceArea,
  createServiceAreaDraft,
  listServiceAreas,
  retireServiceArea,
} from '@/modules/service-areas/service-area.service.js';
import {
  createVehicleType,
  listAdminVehicleTypes,
  updateVehicleTypeConfig,
} from '@/modules/vehicles/vehicle-type.service.js';
import type { AdminConfigService } from '../interfaces/admin-config.interface.js';
import { createBookingSettingsService } from './booking-settings.service.js';

/** Builds the default admin configuration facade delegating to domain services. */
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
