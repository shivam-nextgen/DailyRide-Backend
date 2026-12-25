import { z } from 'zod';

const DOCUMENT_TYPE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,49}$/;

/** Query schema for listing document types in Admin configuration views. */
export const listAdminDocumentTypesQuerySchema = z
  .object({
    applies_to: z.enum(['driver', 'vehicle']).optional(),
    is_active: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
  })
  .strict();

/** Request body schema for creating a new document type via Admin. */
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
            DOCUMENT_TYPE_CODE_PATTERN,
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

/** Request body schema for updating an existing document type configuration via Admin. */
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
