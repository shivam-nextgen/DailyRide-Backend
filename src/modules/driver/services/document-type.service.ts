import { getLogger } from '@/config/logger.js';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import { toAdminDocumentTypeDto } from '../helpers/driver-mapper.helper.js';
import type {
  AdminDocumentTypeDto,
  DocumentTypeRepository,
  SeedDocumentTypesResult,
} from '../interfaces/driver.interface.js';
import type { DocumentType } from '../models/document.model.js';
import { createDocumentTypeRepository } from '../repositories/document.repository.js';
import type {
  CreateDocumentTypeInput,
  ListAdminDocumentTypesQuery,
  UpdateDocumentTypeInput,
} from '../validations/document-type.validation.js';

const LIST_LIMIT = 200;
const defaultRepository: DocumentTypeRepository = createDocumentTypeRepository();

/** Default driver and vehicle document catalog types inserted idempotently on seed. */
export const DEFAULT_DRIVER_DOCUMENT_TYPES: readonly DocumentType[] = [
  {
    code: 'DRIVER_SELFIE',
    name: 'Live selfie verification',
    appliesTo: 'driver',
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

/** Inserts missing default document types without modifying existing database entries. */
export async function seedDocumentTypes(
  repository: DocumentTypeRepository = defaultRepository,
): Promise<SeedDocumentTypesResult> {
  const result: SeedDocumentTypesResult = { created: [], existing: [] };
  for (const type of DEFAULT_DRIVER_DOCUMENT_TYPES) {
    const inserted = await repository.upsertDefaultType(type);
    (inserted ? result.created : result.existing).push(type.code);
  }
  getLogger().info(result, 'Document types seeded');
  return result;
}

/** Lists document types filtered optionally by target scope and active state. */
export async function listAdminDocumentTypes(
  query: ListAdminDocumentTypesQuery,
  repository: DocumentTypeRepository = defaultRepository,
): Promise<AdminDocumentTypeDto[]> {
  const filter: Record<string, unknown> = {};
  if (query.applies_to !== undefined) filter['appliesTo'] = query.applies_to;
  if (query.is_active !== undefined) filter['isActive'] = query.is_active;
  const docs = await repository.list(filter, LIST_LIMIT);
  return docs.map(toAdminDocumentTypeDto);
}

/** Creates a new admin-configured driver or vehicle document type inside an audited transaction. */
export async function createDocumentType(
  input: CreateDocumentTypeInput,
  repository: DocumentTypeRepository = defaultRepository,
): Promise<AdminDocumentTypeDto> {
  try {
    return await repository.runInTransaction(async (session) => {
      const created = await repository.create(
        {
          code: input.code,
          name: input.name,
          appliesTo: input.applies_to,
          isRequired: input.is_required,
          hasExpiry: input.has_expiry,
          hasNumber: input.has_number,
          isActive: input.is_active,
          sortOrder: input.sort_order,
        },
        session,
      );
      const dto = toAdminDocumentTypeDto(created);
      await recordAudit(
        {
          action: 'document_type.created',
          entity: 'documentType',
          entityId: dto.id,
          newValue: dto,
        },
        { session },
      );
      return dto;
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError('CONFLICT', 'A document type with this code already exists');
    }
    throw error;
  }
}

/** Updates configuration properties of an existing document type inside an audited transaction. */
export async function updateDocumentType(
  documentTypeId: string,
  input: UpdateDocumentTypeInput,
  repository: DocumentTypeRepository = defaultRepository,
): Promise<AdminDocumentTypeDto> {
  const set: Record<string, unknown> = {};
  if (input.name !== undefined) set['name'] = input.name;
  if (input.is_required !== undefined) set['isRequired'] = input.is_required;
  if (input.has_expiry !== undefined) set['hasExpiry'] = input.has_expiry;
  if (input.has_number !== undefined) set['hasNumber'] = input.has_number;
  if (input.is_active !== undefined) set['isActive'] = input.is_active;
  if (input.sort_order !== undefined) set['sortOrder'] = input.sort_order;

  return repository.runInTransaction(async (session) => {
    const before = await repository.findByIdLean(documentTypeId, session);
    if (!before) throw new AppError('NOT_FOUND', 'Document type not found');

    const updated = await repository.updateById(documentTypeId, set, session);
    if (!updated) throw new AppError('NOT_FOUND', 'Document type not found');

    const oldDto = toAdminDocumentTypeDto(before);
    const newDto = toAdminDocumentTypeDto(updated);
    await recordAudit(
      {
        action: 'document_type.updated',
        entity: 'documentType',
        entityId: newDto.id,
        oldValue: oldDto,
        newValue: newDto,
      },
      { session },
    );
    return newDto;
  });
}
