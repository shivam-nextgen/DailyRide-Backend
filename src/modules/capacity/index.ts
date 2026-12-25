export {
  DEFAULT_BIN_SIZE_METERS,
  MAX_BINS_PER_RIDE,
  canFitSeats,
  computeBinCount,
  findOverlappingSegmentIndexes,
  generateCapacityBins,
  minAvailableSeats,
  segmentsOverlap,
  type CapacityBinSpec,
  type SegmentAvailabilityLike,
} from './helpers/segment-bins.helper.js';
export type {
  CapacityRepository,
  CapacityReservationDto,
  CapacityReservationView,
  CapacityService,
  CapacityServiceDependencies,
  CapacityStore,
  ConfirmReservationInput,
  ConfirmReservationResult,
  InitializeRideSegmentsInput,
  InitializeRideSegmentsResult,
  ReleaseExpiredHoldsInput,
  ReleaseExpiredHoldsResult,
  ReleaseOutcome,
  ReleaseReservationInput,
  ReleaseReservationResult,
  ReserveSegmentsInput,
  ReserveSegmentsResult,
} from './interfaces/capacity.interface.js';
export type {
  CapacityReservation,
  CapacityReservationDocument,
  RideCapacitySegment,
  RideCapacitySegmentDocument,
} from './models/capacity.model.js';
export { CapacityReservationModel, RideCapacitySegmentModel } from './models/capacity.model.js';
export { createCapacityRepository } from './repositories/capacity.repository.js';
export { createCapacityService } from './services/capacity.service.js';
