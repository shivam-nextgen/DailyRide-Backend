import type { AdminVehicleTypeDto, VehicleDto } from '../interfaces/vehicles.interface.js';
import type { VehicleDocument, VehicleTypeDocument } from '../models/vehicle.model.js';

/** Serializes a `VehicleDocument` into a public `VehicleDto`. */
export function toVehicleDto(doc: VehicleDocument): VehicleDto {
  return {
    id: doc._id.toHexString(),
    vehicleTypeCode: doc.vehicleTypeCode,
    make: doc.make,
    model: doc.model,
    color: doc.color,
    year: doc.year,
    fuelType: doc.fuelType ?? null,
    plateNumber: doc.plateNumber,
    declaredPassengerSeats: doc.declaredPassengerSeats,
    passengerSeatCapacity: doc.passengerSeatCapacity ?? null,
    acAvailable: doc.acAvailable,
    status: doc.status,
    rejectionReason: doc.rejectionReason ?? null,
    rejectionReasonCode: doc.rejectionReasonCode ?? null,
    approvedAt: doc.approvedAt ? doc.approvedAt.toISOString() : null,
    isDefault: doc.isDefault,
    createdAt: doc.createdAt.toISOString(),
  };
}

/** Backwards-compatible mapper alias. */
export const toVehicleView = toVehicleDto;

/** Serializes a `VehicleTypeDocument` into an admin configuration `AdminVehicleTypeDto`. */
export function toAdminVehicleTypeDto(doc: VehicleTypeDocument): AdminVehicleTypeDto {
  return {
    id: doc._id.toHexString(),
    code: doc.code,
    name: doc.name,
    defaultPassengerSeats: doc.defaultPassengerSeats ?? 1,
    maxPassengerSeats: doc.maxPassengerSeats,
    requiredDocCodes: [...(doc.requiredDocCodes ?? [])],
    optionalDocCodes: [...(doc.optionalDocCodes ?? [])],
    isActive: doc.isActive,
    sortOrder: doc.sortOrder,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}
