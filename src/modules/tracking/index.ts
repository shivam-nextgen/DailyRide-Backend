export {
  calculateRemainingEta,
  DEFAULT_CITY_SPEED_MPS,
  DEFAULT_ROAD_FACTOR,
  estimateEtaBetweenPoints,
  MAX_ETA_SPEED_MPS,
  MIN_ETA_SPEED_MPS,
} from './helpers/eta.helper.js';
export type {
  BookingTrackingView,
  EtaEstimate,
  IngestLocationResult,
  IngestionRejectionReason,
  LocationHotStore,
  LocationIngestionDependencies,
  LocationIngestionService,
  RedisLocationClient,
  RideOwnershipInfo,
  RoomAuthResult,
  SanitizedRideLocation,
  TrackingAuthDependencies,
  TrackingAuthService,
  TrackingAuthStore,
  TrackingPersistenceService,
  TrackingPersistenceStore,
} from './interfaces/tracking.interface.js';
export {
  MAX_TRAIL_POINTS,
  RideTrackingPointModel,
  TRACKING_RETENTION_DAYS,
  TRACKING_RETENTION_SECONDS,
  type RideTrackingPoint,
  type RideTrackingPointDocument,
} from './models/tracking-point.model.js';
export {
  createLocationIngestionService,
  createRedisLocationStore,
  LOCATION_REDIS_TTL_SECONDS,
  locationRedisKey,
  MAX_FUTURE_SKEW_MS,
  MAX_STALE_AGE_MS,
  MIN_LOCATION_INTERVAL_MS,
  OWNERSHIP_CACHE_TTL_MS,
  SAMPLE_PERSIST_INTERVAL_MS,
} from './services/location-ingestion.service.js';
export {
  createTrackingAuthService,
  TRACKABLE_BOOKING_STATUSES,
  TRACKABLE_RIDE_STATUSES,
} from './services/tracking-auth.service.js';
export { createTrackingPersistenceService } from './services/tracking-persistence.service.js';
export {
  driverLocationPayloadSchema,
  MAX_SPEED_MPS,
  type DriverLocationPayload,
} from './validations/location-ingestion.validation.js';
