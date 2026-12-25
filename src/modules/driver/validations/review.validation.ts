import { z } from 'zod';
import { KycStatus, ReviewReasonCode, VehicleStatus } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';
import { pageQuerySchema, type PageQuery } from '@/utils/pagination.js';
import { plainTextSchema } from '@/utils/validation.js';
import { MAX_NOTE_LENGTH } from '../helpers/review-reasons.helper.js';

/**
 * Admin rejection request body schema. Requires a structured reason code and requires an
 * accompanying `note` when `reason_code === 'OTHER'`.
 */
export const rejectBodySchema = z
  .object({
    reason_code: ReviewReasonCode.schema,
    note: plainTextSchema(MAX_NOTE_LENGTH, 'The note').optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.reason_code === 'OTHER' && !body.note) {
      ctx.addIssue({
        code: 'custom',
        path: ['note'],
        message: 'A note is required when the reason is OTHER',
      });
    }
  });

/** Query schema for listing drivers in the admin KYC review queue. */
export const listReviewDriversQuerySchema = z.intersection(
  pageQuerySchema,
  z.object({
    status: KycStatus.schema.default('pending'),
    search: z.string().trim().min(1).max(60).optional(),
  }),
);

/** Query schema for listing vehicles in the admin review queue. */
export const listReviewVehiclesQuerySchema = z.intersection(
  pageQuerySchema,
  z.object({
    status: VehicleStatus.schema.default('pending'),
    search: z.string().trim().min(1).max(60).optional(),
  }),
);

/** Route params for admin driver review operations. */
export const reviewDriverParamsSchema = z.object({ userId: idSchema<'User'>() });
/** Route params for admin document review operations. */
export const reviewDocumentParamsSchema = z.object({ documentId: idSchema<'DriverDocument'>() });
/** Route params for admin vehicle review operations. */
export const reviewVehicleParamsSchema = z.object({ vehicleId: idSchema<'Vehicle'>() });

/** Request body schema for suspending an approved driver or vehicle. */
export const suspendReviewBodySchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/** Request body schema for approving a vehicle with RC-verified passenger seats. */
export const approveVehicleBodySchema = z
  .object({
    passenger_seats: z
      .number()
      .int('Seats must be a whole number')
      .min(1, 'At least one passenger seat'),
  })
  .strict();

export type RejectBody = z.output<typeof rejectBodySchema>;
export type ListReviewDriversQuery = PageQuery & {
  status: z.output<typeof KycStatus.schema>;
  search?: string | undefined;
};
export type ListReviewVehiclesQuery = PageQuery & {
  status: z.output<typeof VehicleStatus.schema>;
  search?: string | undefined;
};
export type SuspendReviewBody = z.output<typeof suspendReviewBodySchema>;
export type ApproveVehicleBody = z.output<typeof approveVehicleBodySchema>;
