import { z } from 'zod';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { recordAudit } from '../audit/audit.service.js';
import { DocumentTypeModel, type DocumentTypeDocument } from './document.model.js';

const DUPLICATE_KEY = 11000;
const LIST_LIMIT = 200;
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,49}$/;

export interface AdminDocumentTypeDto {
  id: string;
  code: string;
  name: string;
  appliesTo: 'driver' | 'vehicle';
  isRequired: boolean;
  hasExpiry: boolean;
  hasNumber: boolean;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export const listAdminDocumentTypesQuerySchema = z
  .object({
    applies_to: z.enum(['driver', 'vehicle']).optional(),
    is_active: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
  })
  .strict();

export const createDocumentTypeSchema = z
  .object({
    code: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(
        z
          .string()
          .regex(
            CODE_PATTERN,
            'Use uppercase letters, digits and underscores (2-50 chars), starting with a letter',
          ),
      ),
    name: z.string().trim().min(1, 'Name is required').max(100, 'Name is too long'),
    applies_to: z.enum(['driver', 'vehicle']),
    is_required: z.boolean().default(false),
    has_expiry: z.boolean().default(false),
    has_number: z.boolean().default(false),
    is_active: z.boolean().default(true),
    sort_order: z.number().int().min(0).max(10_000).default(0),
  })
  .strict();

export const updateDocumentTypeSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(100, 'Name is too long').optional(),
    is_required: z.boolean().optional(),
    has_expiry: z.boolean().optional(),
    has_number: z.boolean().optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Send at least one field to change',
  });

export type ListAdminDocumentTypesQuery = z.output<typeof listAdminDocumentTypesQuerySchema>;
export type CreateDocumentTypeInput = z.output<typeof createDocumentTypeSchema>;
export type UpdateDocumentTypeInput = z.output<typeof updateDocumentTypeSchema>;

function toAdminDocumentTypeDto(doc: DocumentTypeDocument): AdminDocumentTypeDto {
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

export async function listAdminDocumentTypes(
  query: ListAdminDocumentTypesQuery,
): Promise<AdminDocumentTypeDto[]> {
  const filter: Record<string, unknown> = {};
  if (query.applies_to !== undefined) filter['appliesTo'] = query.applies_to;
  if (query.is_active !== undefined) filter['isActive'] = query.is_active;

  const docs = (await DocumentTypeModel.find(filter)
    .sort({ appliesTo: 1, sortOrder: 1, code: 1 })
    .limit(LIST_LIMIT)
    .lean()) as unknown as DocumentTypeDocument[];

  return docs.map(toAdminDocumentTypeDto);
}

export async function createDocumentType(
  input: CreateDocumentTypeInput,
): Promise<AdminDocumentTypeDto> {
  try {
    return await inTransaction(async (session) => {
      const [created] = await DocumentTypeModel.create(
        [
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
        ],
        { session },
      );
      if (!created) throw new AppError('INTERNAL_ERROR', 'Could not create document type');
      const dto = toAdminDocumentTypeDto(created.toObject() as unknown as DocumentTypeDocument);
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
    if ((error as { code?: number }).code === DUPLICATE_KEY) {
      throw new AppError('CONFLICT', 'A document type with this code already exists');
    }
    throw error;
  }
}

export async function updateDocumentType(
  documentTypeId: string,
  input: UpdateDocumentTypeInput,
): Promise<AdminDocumentTypeDto> {
  const set: Record<string, unknown> = {};
  if (input.name !== undefined) set['name'] = input.name;
  if (input.is_required !== undefined) set['isRequired'] = input.is_required;
  if (input.has_expiry !== undefined) set['hasExpiry'] = input.has_expiry;
  if (input.has_number !== undefined) set['hasNumber'] = input.has_number;
  if (input.is_active !== undefined) set['isActive'] = input.is_active;
  if (input.sort_order !== undefined) set['sortOrder'] = input.sort_order;

  return inTransaction(async (session) => {
    const before = (await DocumentTypeModel.findById(documentTypeId)
      .session(session)
      .lean()) as unknown as DocumentTypeDocument | null;
    if (!before) throw new AppError('NOT_FOUND', 'Document type not found');

    const updated = (await DocumentTypeModel.findOneAndUpdate(
      { _id: documentTypeId },
      { $set: set },
      { returnDocument: 'after', session },
    ).lean()) as unknown as DocumentTypeDocument | null;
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
