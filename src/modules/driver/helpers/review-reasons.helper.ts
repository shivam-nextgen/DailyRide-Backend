import type { ReviewReasonCode } from '@/types/enums.js';
import { MAX_REASON_LENGTH } from './kyc-status.helper.js';

/** Maximum reviewer note appended to a structured rejection reason code. */
export const MAX_NOTE_LENGTH = 300;

/** Human-readable rejection message associated with each stable `ReviewReasonCode`. */
export const REASON_TEXT: Readonly<Record<ReviewReasonCode, string>> = {
  DOCUMENT_UNREADABLE: 'The document is not readable. Upload a clearer photo.',
  DOCUMENT_EXPIRED: 'The document has expired. Upload a valid one.',
  DOCUMENT_MISMATCH: 'The details on the document do not match your profile.',
  DOCUMENT_INVALID: 'The document could not be verified as genuine.',
  DOCUMENT_MISSING: 'A required document is missing.',
  OTHER: '',
};

/** Builds the persisted rejection text combining the standard reason text and optional note. */
export function reasonText(code: ReviewReasonCode, note: string | undefined): string {
  const text = [REASON_TEXT[code], note].filter((part) => part && part.length > 0).join(' ');
  if (text.length === 0 || text.length > MAX_REASON_LENGTH) {
    throw new Error('A review reason must be between 1 and 500 characters');
  }
  return text;
}
