import type {
  AdminDocumentTypeDto,
  DocumentTypeDto,
  DriverProfileDto,
} from '../interfaces/driver.interface.js';
import type { DocumentTypeDocument } from '../models/document.model.js';
import type { DriverProfileDocument } from '../models/driver.model.js';

/** Serializes a `DriverProfileDocument` into a public `DriverProfileDto`. */
export function toDriverProfileDto(doc: DriverProfileDocument): DriverProfileDto {
  return {
    id: doc._id.toHexString(),
    kycStatus: doc.kycStatus,
    rejectionReason: doc.rejectionReason ?? null,
    rejectionReasonCode: doc.rejectionReasonCode ?? null,
    approvedAt: doc.approvedAt ? doc.approvedAt.toISOString() : null,
    totalRides: doc.totalRides,
    totalEarningsPaise: doc.totalEarningsPaise,
    cancellationStrikeCount: doc.cancellationStrikeCount,
    createdAt: doc.createdAt.toISOString(),
  };
}

/** Serializes a `DocumentTypeDocument` into a driver-facing `DocumentTypeDto`. */
export function toDocumentTypeDto(type: DocumentTypeDocument): DocumentTypeDto {
  return {
    id: type._id.toHexString(),
    code: type.code,
    name: type.name,
    isRequired: type.isRequired,
    hasExpiry: type.hasExpiry,
    hasNumber: type.hasNumber,
    sortOrder: type.sortOrder,
  };
}

/** Serializes a `DocumentTypeDocument` into an admin configuration `AdminDocumentTypeDto`. */
export function toAdminDocumentTypeDto(doc: DocumentTypeDocument): AdminDocumentTypeDto {
  return {
    id: doc._id.toHexString(),
    code: doc.code,
    name: doc.name,
    appliesTo: doc.appliesTo,
    isRequired: doc.isRequired,
    hasExpiry: doc.hasExpiry,
    hasNumber: doc.hasNumber,
    isActive: doc.isActive,
    sortOrder: doc.sortOrder,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}
