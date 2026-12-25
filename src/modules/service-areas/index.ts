export {
  BoundaryError,
  COUNTRY_BOUNDS,
  LIMITS,
  normalizeBoundary,
  signedArea,
  type BoundaryGeometry,
  type NormalizedBoundary,
  type Position,
  type Ring,
} from './helpers/boundary.helper.js';
export type {
  EligibilityDependencies,
  EligibleZoneMatch,
  PickupDropEligibilityResult,
  SeedAreaResult,
  ServiceAreaDetail,
  ServiceAreaEligibilityService,
  ServiceAreaRepository,
  ServiceAreaService,
  ServiceAreaSummary,
  TripEligibilityResult,
} from './interfaces/service-area.interface.js';
export { ServiceAreaModel, ZONE_CODE, type ServiceArea } from './models/service-area.model.js';
export {
  createServiceAreaEligibilityService,
  sampleInteriorFractions,
} from './services/eligibility.service.js';
export { seedServiceAreas } from './services/service-area-seed.service.js';
export {
  activateServiceArea,
  createServiceAreaDraft,
  createServiceAreaService,
  getServiceArea,
  listServiceAreas,
  locateServiceArea,
  retireServiceArea,
} from './services/service-area.service.js';
export {
  boundaryFileSchema,
  createServiceAreaSchema,
  listServiceAreasSchema,
  locateSchema,
  pointSchema,
  zoneCodeSchema,
  type CreateServiceAreaInput,
} from './validations/service-area.validation.js';
