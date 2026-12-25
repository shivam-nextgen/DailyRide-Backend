export {
  DEFAULT_SNAP_TOLERANCE_METERS,
  checkPassengerDetour,
  evaluateRoadDetour,
  evaluateStraightLineDetour,
  validateDriverDetourLimit,
  type DetourRejectionReason,
  type RoadDetourResult,
  type StraightLineDetourResult,
} from './helpers/detour-policy.helper.js';
export {
  SEGMENT_PRICING_VERSION,
  calculateSegmentFareQuote,
  type FareQuoteInput,
  type FareQuoteSnapshot,
} from './helpers/fare-quote.helper.js';
export {
  addCalendarDays,
  buildOccurrenceKey,
  calendarDayOfWeek,
  generateRecurringOccurrences,
  getLocalParts,
  resolveLocalDateTimeToUtc,
  toLocalDateString,
  type LocalDateTimeParts,
  type RecurringOccurrence,
} from './helpers/recurrence.helper.js';
export { MIN_RIDE_DISTANCE_METERS } from './helpers/ride-publish-guard.helper.js';
export {
  EDITABLE_RIDE_STATUSES,
  OVERLAP_BLOCKING_RIDE_STATUSES,
  RIDE_TRANSITIONS,
  TERMINAL_RIDE_STATUSES,
  allowedRidePredecessors,
  canTransitionRide,
  isEditableRideStatus,
  isTerminalRideStatus,
} from './helpers/ride-status.helper.js';
export {
  DEFAULT_SNAPPING_TOLERANCE_METERS,
  MIN_SEGMENT_DISTANCE_METERS,
  matchCandidateRides,
  matchPickupDropToRoute,
  type MatchPickupDropInput,
  type MatchedCandidateRide,
  type MatchedStop,
  type RouteMatchFailure,
  type RouteMatchRejectionReason,
  type RouteMatchResult,
  type RouteMatchSuccess,
} from './helpers/route-matching.helper.js';
export type {
  CandidateQueryInput,
  CandidateRepository,
  CandidateSearchDependencies,
  CandidateSearchInput,
  CandidateSearchResult,
  CandidateSearchService,
  CandidateStore,
  GenerateSummary,
  ProjectedAvailability,
  RecurringRideDependencies,
  RecurringRideDto,
  RecurringRideRepository,
  RecurringRideService,
  RecurringRideStore,
  RecurringRideView,
  RideDto,
  RideRepository,
  RideRouterDependencies,
  RideSearchInput,
  RideSearchResultItem,
  RideSearchResponse,
  RideSearchService,
  RideSearchServiceDependencies,
  RideService,
  RideServiceDependencies,
  RideStore,
  RideView,
} from './interfaces/rides.interface.js';
export type {
  RecurringRide,
  RecurringRideDocument,
  RecurringRideTemplate,
} from './models/recurring-ride.model.js';
export { RecurringRideModel } from './models/recurring-ride.model.js';
export type {
  Ride,
  RideDocument,
  RideLocationPoint,
  RidePricingSnapshot,
  RideRoute,
  RideWaypoint,
} from './models/ride.model.js';
export { RideModel } from './models/ride.model.js';
export {
  CANDIDATE_PROJECTION,
  MAX_CANDIDATE_RESULTS,
  buildCandidateQuery,
  createCandidateRepository,
} from './repositories/candidate-search.repository.js';
export { createRecurringRideRepository } from './repositories/recurring-ride.repository.js';
export { createRideRepository } from './repositories/ride.repository.js';
export { createRideRouter, inertRideDependencies } from './routes/ride.routes.js';
export {
  DEFAULT_CANDIDATE_LIMIT,
  DEFAULT_MATCH_RADIUS_METERS,
  DEFAULT_TIME_WINDOW_MINUTES,
  MAX_MATCH_RADIUS_METERS,
  MAX_TIME_WINDOW_MINUTES,
  createCandidateSearchService,
} from './services/candidate-search.service.js';
export { createRecurringRideService } from './services/recurring-ride.service.js';
export { MAX_EARLY_START_MINUTES, createRideService } from './services/ride.service.js';
export {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  createRideSearchService,
  projectSearchResults,
  projectSegmentAvailability,
} from './services/search-availability.service.js';
export {
  MAX_RECURRING_SPAN_DAYS,
  createRecurringRideBodySchema,
  type CreateRecurringRideBody,
} from './validations/recurring-ride.validation.js';
export {
  MAX_DEPARTURE_ADVANCE_DAYS,
  MAX_FULL_ROUTE_PRICE_PAISE,
  MAX_RIDE_WAYPOINTS,
  MIN_DEPARTURE_LEAD_MINUTES,
  cancelRideBodySchema,
  createRideBodySchema,
  listDriverRidesQuerySchema,
  locationPointSchema,
  lngLatSchema,
  rideParamsSchema,
  ridePlainTextSchema,
  searchRidesBodySchema,
  updateRideBodySchema,
  type CancelRideBody,
  type CreateRideBody,
  type ListDriverRidesQuery,
  type SearchRidesBody,
  type UpdateRideBody,
} from './validations/ride.validation.js';
