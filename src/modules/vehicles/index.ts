export {
  toAdminVehicleTypeDto,
  toVehicleDto,
  toVehicleView,
} from './helpers/vehicle-mapper.helper.js';
export {
  BIKE_PASSENGER_SEATS,
  EDITABLE_STATES,
  KEY_VEHICLE_FIELDS,
  MAX_PASSENGER_SEATS_ANY_TYPE,
  MAX_VEHICLES_PER_DRIVER,
  MAX_VEHICLES_PER_TYPE,
  VEHICLE_TRANSITIONS,
  canTransitionVehicle,
  maxPassengerSeats,
  normalizePlateNumber,
  vehiclePredecessors,
} from './helpers/vehicle-rules.helper.js';
export type {
  AdminVehicleTypeDto,
  OwnedVehicle,
  RideVehicle,
  SeedVehicleTypesResult,
  VehicleDto,
  VehicleRepository,
  VehicleRouterDependencies,
  VehicleService,
  VehicleServiceDependencies,
  VehicleTransitionInput,
  VehicleTypeDto,
  VehicleTypeRepository,
  VehicleTypeView,
  VehicleView,
} from './interfaces/vehicles.interface.js';
export {
  VehicleModel,
  VehicleTypeModel,
  mayWidenBikeSeats,
  type Vehicle,
  type VehicleDocument,
  type VehicleType,
  type VehicleTypeDocument,
} from './models/vehicle.model.js';
export {
  createVehicleRepository,
  createVehicleTypeRepository,
} from './repositories/vehicle.repository.js';
export { createVehicleRouter, inertVehicleDependencies } from './routes/vehicle.routes.js';
export {
  DEFAULT_VEHICLE_TYPES,
  createVehicleType,
  listAdminVehicleTypes,
  listVehicleTypes,
  seedVehicleTypes,
  setVehicleTypeActive,
  setVehicleTypeMaxSeats,
  updateVehicleTypeConfig,
} from './services/vehicle-type.service.js';
export { createVehicleService } from './services/vehicle.service.js';
export {
  MAX_VEHICLE_TYPE_REASON_LENGTH,
  createVehicleTypeSchema,
  updateVehicleTypeConfigSchema,
  vehicleTypeCodeParamsSchema,
  type CreateVehicleTypeInput,
  type UpdateVehicleTypeConfigInput,
} from './validations/vehicle-type.validation.js';
export {
  MIN_VEHICLE_YEAR,
  createVehicleBodySchema,
  fuelTypeSchema,
  plateNumberSchema,
  updateVehicleBodySchema,
  vehicleParamsSchema,
  type CreateVehicleBody,
  type UpdateVehicleBody,
} from './validations/vehicle.validation.js';
