import { BoardError } from './types.js';

export const MAX_BOARD_PAYLOAD_BYTES = 16 * 1024;

const DATA_URI_BASE64_PATTERN =
  /data:[a-z0-9.+_-]+\/[a-z0-9.+_-]+(?:;[a-z0-9=._-]+)*;base64,/i;

const SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'Anthropic API key', regex: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/ },
  { label: 'OpenAI project API key', regex: /\bsk-proj-[A-Za-z0-9_-]{8,}\b/ },
  { label: 'Secret API key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { label: 'GitHub token', regex: /\bgh[posu]_[A-Za-z0-9]{16,}\b/ },
  { label: 'AWS access key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    label: 'Private key block',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  { label: 'ExoRig board token', regex: /\bexb_[a-f0-9]{16,}\b/i },
  { label: 'Slack token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    label: 'Bearer credential',
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i,
  },
  {
    label: 'OAuth token secret',
    regex:
      /(?:"|')?(?:refresh_token|access_token)(?:"|')?\s*[:=]\s*(?:"|')?[A-Za-z0-9._~+/-]{16,}/i,
  },
];

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectStrings(val, out);
    }
  }
}

/**
 * Validates that a board event/task payload contains no secrets, no inline base64
 * data URIs, and does not exceed 16 KB serialized UTF-8 bytes.
 * Never echoes matched secret material in error messages.
 */
export function assertBoardPayloadSafe(payload: unknown): void {
  const serialized = JSON.stringify(payload ?? {});
  if (Buffer.byteLength(serialized, 'utf8') > MAX_BOARD_PAYLOAD_BYTES) {
    throw new BoardError(
      `Board payload exceeds ${MAX_BOARD_PAYLOAD_BYTES} bytes limit; upload large files as artifacts and pass artifact_urls instead`,
      400,
      'inline_binary_not_allowed',
    );
  }

  const strings: string[] = [];
  collectStrings(payload, strings);

  for (const str of strings) {
    if (DATA_URI_BASE64_PATTERN.test(str)) {
      throw new BoardError(
        'Inline base64 data URIs are not allowed on the board; upload media as artifacts and pass artifact_urls instead',
        400,
        'inline_binary_not_allowed',
      );
    }
    for (const rule of SECRET_PATTERNS) {
      if (rule.regex.test(str)) {
        throw new BoardError(
          `Board payload rejected: detected potential secret (${rule.label}). Remove credentials before posting.`,
          400,
          'secret_detected',
        );
      }
    }
  }
}
