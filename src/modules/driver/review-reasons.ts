import { z } from 'zod';
import { ReviewReasonCode } from '../../types/enums.js';
import { MAX_REASON_LENGTH } from './kyc-status.js';

/** The longest written note a reviewer can add. The code, the sentence below and the note must fit MAX_REASON_LENGTH. */
export const MAX_NOTE_LENGTH = 300;

/** The sentence shown to the driver for each code (English). Apps can show their own text for the code. */
export const REASON_TEXT: Readonly<Record<ReviewReasonCode, string>> = {
  DOCUMENT_UNREADABLE: 'The document is not readable. Upload a clearer photo.',
  DOCUMENT_EXPIRED: 'The document has expired. Upload a valid one.',
  DOCUMENT_MISMATCH: 'The details on the document do not match your profile.',
  DOCUMENT_INVALID: 'The document could not be verified as genuine.',
  DOCUMENT_MISSING: 'A required document is missing.',
  OTHER: '',
};

/** The text stored and shown: the sentence of the code, then the reviewer's note when there is one. */
export function reasonText(code: ReviewReasonCode, note: string | undefined): string {
  const text = [REASON_TEXT[code], note].filter((part) => part && part.length > 0).join(' ');
  if (text.length === 0 || text.length > MAX_REASON_LENGTH) {
    throw new Error('A review reason must be between 1 and 500 characters');
  }
  return text;
}

/**
 * The body of a rejection. Unknown fields are refused. `OTHER` needs a note, since it says nothing by itself.
 * A note is plain text: control characters (line breaks, tabs) are refused.
 */
export const rejectBodySchema = z
  .object({
    reason_code: ReviewReasonCode.schema,
    note: z
      .string()
      .refine((value) => !/\p{Cc}/u.test(value), 'The note has invalid characters')
      .transform((value) => value.trim().replace(/\s+/g, ' '))
      .pipe(z.string().min(1, 'The note is empty').max(MAX_NOTE_LENGTH, 'The note is too long'))
      .optional(),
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

export type RejectBody = z.output<typeof rejectBodySchema>;
