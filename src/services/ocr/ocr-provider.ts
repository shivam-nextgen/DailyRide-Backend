import { startOfUtcDay } from '../../utils/date.js';
import { normalizePlateNumber } from '../../modules/vehicles/vehicle-rules.js';

export type OcrDocumentKind =
  | 'DRIVING_LICENCE'
  | 'AADHAAR_CARD'
  | 'PAN_CARD'
  | 'VEHICLE_RC'
  | 'VEHICLE_INSURANCE'
  | 'VEHICLE_PUC'
  | 'OTHER';

export type OcrStatus =
  'not_started' | 'queued' | 'processing' | 'completed' | 'failed' | 'mismatch';

export interface OcrExtractedFields {
  /** Non-Aadhaar identifier (e.g. DL/PAN/policy/certificate number). Never store full Aadhaar here. */
  documentNumber?: string | undefined;
  /** Masked representation (for Aadhaar: `XXXX-XXXX-1234`). */
  maskedIdNumber?: string | undefined;
  holderName?: string | undefined;
  ownerName?: string | undefined;
  dob?: string | undefined;
  issueDate?: string | undefined;
  expiryDate?: string | undefined;
  validUntilDate?: string | undefined;
  vehicleClass?: string | undefined;
  plateNumber?: string | undefined;
  vehicleType?: string | undefined;
  manufacturer?: string | undefined;
  model?: string | undefined;
  registrationDate?: string | undefined;
  fuelType?: string | undefined;
  policyNumber?: string | undefined;
  insurerName?: string | undefined;
  certificateNumber?: string | undefined;
}

export interface OcrExtractInput {
  documentKind: OcrDocumentKind;
  contentType: string;
  bytes: Buffer;
}

export interface OcrResult {
  provider: string;
  /** Confidence score in `[0, 1]`. */
  confidence: number;
  fields: OcrExtractedFields;
}

export interface OcrProvider {
  readonly name: string;
  extract(input: OcrExtractInput): Promise<OcrResult>;
}

/** Below this confidence, the document is flagged for manual admin review. */
export const DEFAULT_OCR_LOW_CONFIDENCE_THRESHOLD = 0.75;
const PAN_FORMAT = /^[A-Z]{5}\d{4}[A-Z]$/;
const AADHAAR_12_DIGITS = /\b(\d{4})[\s-]?(\d{4})[\s-]?(\d{4})\b/;

/** Strips any full 12-digit Aadhaar number and keeps only masked `XXXX-XXXX-1234`. */
export function sanitizeAadhaarFields(fields: OcrExtractedFields): OcrExtractedFields {
  const next: OcrExtractedFields = { ...fields };
  const candidate = next.maskedIdNumber ?? next.documentNumber;
  if (candidate) {
    const match = AADHAAR_12_DIGITS.exec(candidate);
    if (match?.[3]) {
      next.maskedIdNumber = `XXXX-XXXX-${match[3]}`;
    } else if (/^\d{4}$/.test(candidate.trim())) {
      next.maskedIdNumber = `XXXX-XXXX-${candidate.trim()}`;
    }
  }
  // Never retain full Aadhaar number in OCR extracted fields.
  delete next.documentNumber;
  return next;
}

export interface OcrEvaluation {
  needsManualReview: boolean;
  mismatchFlags: string[];
  sanitizedFields: OcrExtractedFields;
}

/**
 * Evaluates OCR extraction quality, safety masking, expiry, and plate/format mismatches.
 * OCR never auto-approves a document — this only produces safe flags for the Admin reviewer.
 */
export function evaluateOcrResult(input: {
  result: OcrResult;
  documentKind: OcrDocumentKind;
  submittedPlateNumber?: string | undefined;
  today?: Date | undefined;
  confidenceThreshold?: number | undefined;
}): OcrEvaluation {
  const threshold = input.confidenceThreshold ?? DEFAULT_OCR_LOW_CONFIDENCE_THRESHOLD;
  const mismatchFlags: string[] = [];
  const sanitizedFields =
    input.documentKind === 'AADHAAR_CARD'
      ? sanitizeAadhaarFields(input.result.fields)
      : { ...input.result.fields };

  if (input.result.confidence < threshold) {
    mismatchFlags.push('LOW_CONFIDENCE');
  }

  if (input.documentKind === 'PAN_CARD') {
    const pan = sanitizedFields.documentNumber?.trim().toUpperCase();
    if (!pan || !PAN_FORMAT.test(pan)) {
      mismatchFlags.push('INVALID_PAN_FORMAT');
    } else {
      sanitizedFields.documentNumber = pan;
    }
  }

  if (
    input.documentKind === 'VEHICLE_RC' ||
    input.documentKind === 'VEHICLE_INSURANCE' ||
    input.documentKind === 'VEHICLE_PUC'
  ) {
    const extractedPlate = sanitizedFields.plateNumber
      ? normalizePlateNumber(sanitizedFields.plateNumber)
      : null;
    if (extractedPlate) {
      sanitizedFields.plateNumber = extractedPlate;
    }
    if (input.documentKind === 'VEHICLE_RC' && !extractedPlate) {
      mismatchFlags.push('PLATE_UNREADABLE');
    } else if (extractedPlate && input.submittedPlateNumber) {
      const submittedNormalized = normalizePlateNumber(input.submittedPlateNumber);
      if (submittedNormalized && extractedPlate !== submittedNormalized) {
        mismatchFlags.push('PLATE_MISMATCH');
      }
    }
  }

  const expiryCandidate = sanitizedFields.expiryDate ?? sanitizedFields.validUntilDate;
  if (expiryCandidate && /^\d{4}-\d{2}-\d{2}$/.test(expiryCandidate)) {
    const expiryTime = new Date(`${expiryCandidate}T00:00:00.000Z`).getTime();
    const todayTime = startOfUtcDay(input.today ?? new Date()).getTime();
    if (!Number.isNaN(expiryTime) && expiryTime < todayTime) {
      mismatchFlags.push('DOCUMENT_EXPIRED');
    }
  }

  return {
    needsManualReview: mismatchFlags.length > 0,
    mismatchFlags,
    sanitizedFields,
  };
}
