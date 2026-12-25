import { getLogger } from '../../config/logger.js';
import { DocumentTypeModel, type DocumentType } from './document.model.js';

/**
 * The document types asked of a driver, as a first version. They are master data: once a type exists in the
 * database it is never overwritten by this seed, so a change made there stays.
 *
 * Which documents Daily Ride must collect is a legal and operational decision that still has to be confirmed.
 * Aadhaar numbers must not be stored, which is why the government ID has no number field. The vehicle
 * documents (RC, insurance, PUC, photo) are asked for each vehicle.
 */
export const DEFAULT_DRIVER_DOCUMENT_TYPES: readonly DocumentType[] = [
  {
    code: 'DRIVER_SELFIE',
    name: 'Live selfie verification',
    appliesTo: 'driver',
    // Separate mandatory KYC selfie (distinct from the profile photo on PUT /users/me).
    isRequired: true,
    hasExpiry: false,
    hasNumber: false,
    isActive: true,
    sortOrder: 0,
  },
  {
    code: 'DRIVING_LICENCE',
    name: 'Driving licence',
    appliesTo: 'driver',
    isRequired: true,
    hasExpiry: true,
    hasNumber: true,
    isActive: true,
    sortOrder: 1,
  },
  {
    code: 'AADHAAR_CARD',
    name: 'Aadhaar card',
    appliesTo: 'driver',
    isRequired: true,
    hasExpiry: false,
    // Full Aadhaar numbers are never stored unnecessarily (masked last-4 only when extracted).
    hasNumber: false,
    isActive: true,
    sortOrder: 2,
  },
  {
    code: 'PAN_CARD',
    name: 'PAN card',
    appliesTo: 'driver',
    isRequired: true,
    hasExpiry: false,
    hasNumber: true,
    isActive: true,
    sortOrder: 3,
  },
  {
    code: 'VEHICLE_RC',
    name: 'Registration certificate (RC)',
    appliesTo: 'vehicle',
    isRequired: true,
    hasExpiry: true,
    hasNumber: true,
    isActive: true,
    sortOrder: 11,
  },
  {
    code: 'VEHICLE_INSURANCE',
    name: 'Insurance certificate',
    appliesTo: 'vehicle',
    // Optional for initial onboarding; configurable by Admin anytime.
    isRequired: false,
    hasExpiry: true,
    hasNumber: true,
    isActive: true,
    sortOrder: 12,
  },
  {
    code: 'VEHICLE_PUC',
    name: 'Pollution under control (PUC) certificate',
    appliesTo: 'vehicle',
    // Optional for initial onboarding; configurable by Admin anytime.
    isRequired: false,
    hasExpiry: true,
    hasNumber: false,
    isActive: true,
    sortOrder: 13,
  },
  {
    code: 'VEHICLE_PHOTO',
    name: 'Photo of the vehicle with the number plate visible',
    appliesTo: 'vehicle',
    isRequired: true,
    hasExpiry: false,
    hasNumber: false,
    isActive: true,
    sortOrder: 14,
  },
];

export interface SeedDocumentTypesResult {
  created: string[];
  existing: string[];
}

/** Creates the types that are missing. Existing ones are left exactly as they are. Safe to run again. */
export async function seedDocumentTypes(): Promise<SeedDocumentTypesResult> {
  const result: SeedDocumentTypesResult = { created: [], existing: [] };
  for (const type of DEFAULT_DRIVER_DOCUMENT_TYPES) {
    const outcome = await DocumentTypeModel.updateOne(
      { code: type.code },
      { $setOnInsert: type },
      { upsert: true },
    );
    (outcome.upsertedCount === 1 ? result.created : result.existing).push(type.code);
  }
  getLogger().info(result, 'Document types seeded');
  return result;
}
