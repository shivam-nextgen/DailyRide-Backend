import { getLogger } from '../../config/logger.js';
import { DocumentTypeModel, type DocumentType } from './document.model.js';

/**
 * The document types asked of a driver, as a first version. They are master data: once a type exists in the
 * database it is never overwritten by this seed, so a change made there stays.
 *
 * Which documents Daily Ride must collect is a legal and operational decision that still has to be confirmed.
 * Aadhaar numbers must not be stored, which is why the government ID has no number field. The vehicle
 * documents (RC, insurance, PUC) come with the vehicle task (C09).
 */
export const DEFAULT_DRIVER_DOCUMENT_TYPES: readonly DocumentType[] = [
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
    code: 'GOVERNMENT_ID',
    name: 'Government ID (Aadhaar, PAN or Voter ID)',
    appliesTo: 'driver',
    isRequired: true,
    hasExpiry: false,
    hasNumber: false,
    isActive: true,
    sortOrder: 2,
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
