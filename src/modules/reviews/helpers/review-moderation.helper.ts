/** Result of automated pre-publish review moderation screening. */
export interface ModerationDecision {
  status: 'visible' | 'flagged';
  reason?: string | undefined;
}

const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_PATTERN = /(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/;
const ABUSE_TERMS = ['scam', 'fraud', 'idiot', 'bastard', 'abuse', 'threat', 'kill'];

/**
 * Deterministic pre-publish moderation rules protecting users from contact-info doxxing,
 * spam links, and abusive language. Flagged reviews remain stored for admin review
 * but stay hidden from public listings and rating averages until approved.
 */
export function evaluateReviewModeration(comment: string | undefined): ModerationDecision {
  if (!comment) return { status: 'visible' };
  const normalized = comment.toLowerCase();

  if (URL_PATTERN.test(comment)) {
    return { status: 'flagged', reason: 'contains_external_link' };
  }
  if (EMAIL_PATTERN.test(comment) || PHONE_PATTERN.test(comment)) {
    return { status: 'flagged', reason: 'contains_contact_info' };
  }
  if (ABUSE_TERMS.some((term) => new RegExp(`\\b${term}\\b`, 'i').test(normalized))) {
    return { status: 'flagged', reason: 'contains_abusive_language' };
  }
  return { status: 'visible' };
}

/** Computes the next running average rounded to 2 decimals without drifting negative. */
export function computeNextRatingAverage(
  currentAvg: number,
  currentCount: number,
  addedRating: number,
): { ratingAvg: number; ratingCount: number } {
  const safeCount = Math.max(0, Math.trunc(currentCount));
  const nextCount = safeCount + 1;
  const rawAvg = (currentAvg * safeCount + addedRating) / nextCount;
  const clamped = Math.min(5, Math.max(0, rawAvg));
  return {
    ratingAvg: Math.round(clamped * 100) / 100,
    ratingCount: nextCount,
  };
}
