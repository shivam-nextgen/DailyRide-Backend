import type { RequestHandler } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { DriverService } from '@/modules/driver/index.js';
import type { ReviewReasonCode, VehicleStatus, VehicleTypeCode } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PageMeta, PageQuery } from '@/utils/pagination.js';
import type {
  Vehicle,
  VehicleDocument,
  VehicleType,
  VehicleTypeDocument,
} from '../models/vehicle.model.js';
import type { CreateVehicleBody, UpdateVehicleBody } from '../validations/vehicle.validation.js';

/** Driver-visible active vehicle type catalog entry. */
export interface VehicleTypeDto {
  code: VehicleTypeCode;
  name: string;
  maxPassengerSeats: number;
}

/** Backwards-compatible alias for `VehicleTypeDto`. */
export type VehicleTypeView = VehicleTypeDto;

/** Public driver vehicle DTO returned by `/driver/vehicles` endpoints. */
export interface VehicleDto {
  id: string;
  vehicleTypeCode: VehicleTypeCode;
  make: string;
  model: string;
  color: string;
  year: number;
  fuelType: 'petrol' | 'diesel' | 'cng' | 'ev' | null;
  plateNumber: string;
  declaredPassengerSeats: number;
  /** The verified number of passenger seats. Null until the vehicle is approved. */
  passengerSeatCapacity: number | null;
  acAvailable: boolean;
  status: VehicleStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  approvedAt: string | null;
  isDefault: boolean;
  createdAt: string;
}

/** Backwards-compatible alias for `VehicleDto`. */
export type VehicleView = VehicleDto;

/** Compact vehicle summary exposed to document and booking services. */
export interface OwnedVehicle {
  id: string;
  driverId: string;
  vehicleTypeCode: VehicleTypeCode;
  status: VehicleStatus;
}

/** Input payload for audited vehicle status transitions. */
export interface VehicleTransitionInput {
  vehicleId: string;
  to: VehicleStatus;
  reason?: string | undefined;
  reasonCode?: ReviewReasonCode | undefined;
  /** Required when approving: the passenger seats the reviewer verified. */
  approvedSeats?: number | undefined;
  /** Only move from these states (in addition to the state machine arrows). */
  onlyFrom?: readonly VehicleStatus[] | undefined;
  /** Run inside the caller's transaction. */
  session?: ClientSession | undefined;
}

/** Vehicle readiness snapshot used when publishing or validating a commute ride. */
export interface RideVehicle {
  id: string;
  driverId: string;
  vehicleTypeCode: VehicleTypeCode;
  status: VehicleStatus;
  /** Verified passenger seat capacity from the RC. Null until approved. */
  passengerSeatCapacity: number | null;
  /** Master-data switch for the vehicle type (e.g. Bike legal approval). */
  typeIsActive: boolean;
}

/** Admin DTO for vehicle type configuration endpoints. */
export interface AdminVehicleTypeDto {
  id: string;
  code: VehicleTypeCode;
  name: string;
  defaultPassengerSeats: number;
  maxPassengerSeats: number;
  requiredDocCodes: string[];
  optionalDocCodes: string[];
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/** Summary of default vehicle type seed execution. */
export interface SeedVehicleTypesResult {
  created: string[];
  existing: string[];
}

/** Mongoose persistence contract for driver vehicles and review queues. */
export interface VehicleRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findVehicleTypeByCode(
    code: VehicleTypeCode,
    session?: ClientSession,
  ): Promise<VehicleTypeDocument | null>;
  findVehicleTypeById(
    typeId: Types.ObjectId,
    session?: ClientSession,
  ): Promise<VehicleTypeDocument | null>;
  listActiveVehicleTypes(): Promise<VehicleTypeDocument[]>;
  listDriverSlots(driverId: Types.ObjectId): Promise<
    {
      slot: number;
      isDefault: boolean;
      isActive: boolean;
      vehicleTypeCode: VehicleTypeCode;
    }[]
  >;
  createVehicle(
    doc: Omit<
      Vehicle,
      | 'passengerSeatCapacity'
      | 'rejectionReason'
      | 'rejectionReasonCode'
      | 'approvedBy'
      | 'approvedAt'
    >,
  ): Promise<VehicleDocument>;
  findOwnedActive(driverId: string, vehicleId: string): Promise<VehicleDocument | null>;
  listOwnedActive(driverId: string): Promise<VehicleDocument[]>;
  clearDefaultFlagExcept(
    driverId: Types.ObjectId,
    excludeVehicleId: Types.ObjectId,
    session: ClientSession,
  ): Promise<void>;
  updateVehicleAtomically(input: {
    vehicleId: Types.ObjectId;
    allowedStatuses?: readonly VehicleStatus[] | undefined;
    set: Record<string, unknown>;
    unset?: Record<string, 1> | undefined;
    returnDocument: 'before' | 'after';
    session: ClientSession;
  }): Promise<VehicleDocument | null>;
  findActiveStatusById(
    vehicleId: Types.ObjectId,
    session: ClientSession,
  ): Promise<{ status: VehicleStatus } | null>;
  findByIdLean(vehicleId: Types.ObjectId, session?: ClientSession): Promise<VehicleDocument | null>;
  findActiveByIdLean(vehicleId: string, session?: ClientSession): Promise<VehicleDocument | null>;
  listForReview(input: {
    status: VehicleStatus;
    skip: number;
    limit: number;
    platePattern?: string | undefined;
  }): Promise<{ docs: VehicleDocument[]; total: number }>;
}

/** Mongoose persistence contract for vehicle type master configuration. */
export interface VehicleTypeRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  upsertDefaultType(type: VehicleType): Promise<boolean>;
  listAllTypes(): Promise<VehicleTypeDocument[]>;
  findByCode(code: string, session?: ClientSession): Promise<VehicleTypeDocument | null>;
  updateActiveAtomically(input: {
    id: Types.ObjectId;
    expectedActive: boolean;
    nextActive: boolean;
    session: ClientSession;
  }): Promise<VehicleTypeDocument | null>;
  updateMaxSeatsBefore(input: {
    code: VehicleTypeCode;
    seats: number;
    session: ClientSession;
  }): Promise<VehicleTypeDocument | null>;
  findByIdLean(id: Types.ObjectId, session?: ClientSession): Promise<VehicleTypeDocument | null>;
  findExistingVehicleDocCodes(codes: readonly string[]): Promise<Set<string>>;
  createType(doc: VehicleType, session: ClientSession): Promise<VehicleTypeDocument>;
  updateTypeById(
    id: Types.ObjectId,
    set: Record<string, unknown>,
    session: ClientSession,
  ): Promise<VehicleTypeDocument | null>;
}

/** Domain service managing driver vehicles, slots, ride eligibility, and review state transitions. */
export interface VehicleService {
  listTypes(userId: string): Promise<VehicleTypeDto[]>;
  create(userId: string, input: CreateVehicleBody): Promise<VehicleDto>;
  list(userId: string): Promise<VehicleDto[]>;
  get(userId: string, vehicleId: string): Promise<VehicleDto>;
  update(userId: string, vehicleId: string, patch: UpdateVehicleBody): Promise<VehicleDto>;
  /** The driver's own active vehicle, or 404. */
  requireOwned(userId: string, vehicleId: string): Promise<OwnedVehicle>;
  /** The driver's own vehicle plus verified capacity and master-type switch, or 404. */
  getForRide(userId: string, vehicleId: string): Promise<RideVehicle>;
  /** Moves a vehicle along the permitted status state-machine transitions inside an audit actor. */
  transitionStatus(input: VehicleTransitionInput): Promise<VehicleDto>;
  /** Lists vehicles for admin review ordered oldest-updated first. */
  listForReview(input: {
    status: VehicleStatus;
    page: PageQuery;
    search?: string | undefined;
  }): Promise<{
    items: (VehicleDto & { driverId: string })[];
    pagination: PageMeta;
  }>;
  /** Loads vehicle details with seat cap and active-type status for admin review. */
  getForReview(
    vehicleId: string,
    session?: ClientSession,
  ): Promise<
    (VehicleDto & { driverId: string; maxPassengerSeats: number; typeIsActive: boolean }) | null
  >;
}

/** Dependencies accepted by `createVehicleService`. */
export interface VehicleServiceDependencies {
  driver: DriverService;
  repository?: VehicleRepository;
  clock?: Clock;
}

/** Dependencies accepted by `createVehicleRouter` and `createVehicleController`. */
export interface VehicleRouterDependencies {
  vehicles: VehicleService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
}
