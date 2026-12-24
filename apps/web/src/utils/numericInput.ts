/**
 * Sanitizes a user-edited integer input draft so:
 * - Clearing the field to "" stays "" (never snaps back to "0")
 * - Typing digits never leaves an undeletable leading zero ("0250" -> "250")
 * - Entering "0" alone remains "0" until replaced by another digit
 */
export function sanitizeIntegerDraft(raw: string): string {
  const digits = raw.replace(/\D+/g, '');
  if (digits === '') return '';
  return digits.replace(/^0+(?=\d)/, '');
}

/**
 * Validates and parses an integer draft on submit.
 */
export function validateIntegerDraft(
  draft: string,
  label: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = draft.trim();
  if (trimmed === '') {
    return { ok: false, error: `${label} is required (${min}–${max}).` };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    return { ok: false, error: `${label} must be a valid whole number.` };
  }
  if (parsed < min || parsed > max) {
    return { ok: false, error: `${label} must be between ${min} and ${max}.` };
  }
  return { ok: true, value: parsed };
}

/**
 * Normalizes a numeric draft on blur when non-empty (leaves empty string intact
 * if the user intentionally cleared it before typing a replacement).
 */
export function normalizeIntegerDraftOnBlur(draft: string, min: number, max: number): string {
  const cleaned = sanitizeIntegerDraft(draft);
  if (cleaned === '') return '';
  const parsed = Number.parseInt(cleaned, 10);
  if (!Number.isFinite(parsed)) return '';
  const clamped = Math.min(max, Math.max(min, parsed));
  return String(clamped);
}

/**
 * Formats USD spend cleanly, preserving 4 decimal places for sub-cent live accruals
 * (e.g. $0.0042) so newly booted cloud machines don't appear as $0.00.
 */
export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}
