/**
 * Builds a safe, human-readable per-user folder name for private object storage:
 * `<first-5-digits-of-mobile>_<first-name>` (for example `+919876543210` + `"Asha Patel"` -> `98765_Asha`).
 *
 * Keeps keys compatible with `assertSafeKey` by stripping non-ASCII / punctuation from the first name
 * and falling back to `user` when the name is unset or non-Latin (for example Gujarati/Hindi script).
 */
export function buildUserStorageFolder(mobile?: string | null, name?: string | null): string {
  const digits = (mobile ?? '').replace(/\D/g, '');
  // Indian E.164 numbers are 12 digits starting with `91`; take the 10 local subscriber digits first.
  const localDigits = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  const prefix5 = localDigits.slice(0, 5) || '00000';

  const firstWord = (name ?? '').trim().split(/\s+/)[0] ?? '';
  const safeName = firstWord.replace(/[^A-Za-z0-9]/g, '').slice(0, 30) || 'user';

  return `${prefix5}_${safeName}`;
}
