import type { z } from 'zod';
import type { ActivationStatus, VehicleTypeCode } from '@/types/enums.js';
import type { CityDto } from '@/modules/catalog/catalog.service.js';
import type {
  CreateCityInput,
  listCitiesQuerySchema,
  UpdateCityInput,
} from '@/modules/catalog/catalog.validation.js';
import type { CityConfigDto } from '@/modules/city-config/city-config.service.js';
import type {
  AdminDocumentTypeDto,
  CreateDocumentTypeInput,
  ListAdminDocumentTypesQuery,
  UpdateDocumentTypeInput,
} from '@/modules/driver/document-type.service.js';
import type {
  ServiceAreaDetail,
  ServiceAreaSummary,
} from '@/modules/service-areas/service-area.service.js';
import type {
  CreateServiceAreaInput,
  listServiceAreasSchema,
} from '@/modules/service-areas/service-area.validation.js';
import type {
  AdminVehicleTypeDto,
  CreateVehicleTypeInput,
  UpdateVehicleTypeConfigInput,
} from '@/modules/vehicles/vehicle-type.service.js';
import type { BookingSettings, BookingSettingsPatch } from './booking-settings.interface.js';

/** Admin configuration facade aggregating catalog, zones, city configs, booking settings, and master types. */
export interface AdminConfigService {
  listCities(query: z.output<typeof listCitiesQuerySchema>): Promise<unknown>;
  createCity(input: CreateCityInput): Promise<CityDto>;
  updateCity(cityId: string, input: UpdateCityInput): Promise<CityDto>;
  setCityStatus(cityId: string, status: ActivationStatus): Promise<CityDto>;
  listServiceAreas(query: z.output<typeof listServiceAreasSchema>): Promise<unknown>;
  createServiceAreaDraft(input: CreateServiceAreaInput): Promise<ServiceAreaDetail>;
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
