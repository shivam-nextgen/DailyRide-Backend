import type { SosAlertDto } from '../interfaces/sos.interface.js';
import type { SosAlertDocument } from '../models/sos.model.js';

/** Converts a persisted `SosAlertDocument` into its API `SosAlertDto` representation. */
export function toSosAlertDto(doc: SosAlertDocument): SosAlertDto {
  const [lng, lat] = doc.location.coordinates;
  return {
    id: doc._id.toHexString(),
    alertCode: doc.alertCode,
    triggeredByUserId: doc.triggeredByUserId.toHexString(),
    triggeredByRole: doc.triggeredByRole,
    rideId: doc.rideId?.toHexString() ?? null,
    bookingId: doc.bookingId?.toHexString() ?? null,
    location: { lat, lng },
    status: doc.status,
    severity: doc.severity,
    note: doc.note ?? null,
    emergencyContactsNotified: doc.emergencyContactsNotified,
    operationsNotified: doc.operationsNotified,
    escalationLevel: doc.escalationLevel,
    escalationReason: doc.escalationReason ?? null,
    escalatedAt: doc.escalatedAt?.toISOString() ?? null,
    resolvedBy: doc.resolvedBy?.toHexString() ?? null,
    resolvedAt: doc.resolvedAt?.toISOString() ?? null,
    resolutionNote: doc.resolutionNote ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}
