import {
  ConnectorError,
  type ConnectorAuthScheme,
  type ConnectorTemplate,
  type ConnectorTemplateId,
} from './types.js';

export const CONNECTOR_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

const VALID_DNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_OR_HEX_IP = /^(?:0x[0-9a-f]+|\d+)$/i;

const FORBIDDEN_HOST_EXACT = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

const FORBIDDEN_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.corp',
  '.intranet',
];

export const CONNECTOR_TEMPLATES: readonly ConnectorTemplate[] = [
  {
    id: 'fal',
    name: 'fal.ai',
    description:
      'Serverless generative media inference API (queue, sync, and platform catalog/pricing endpoints).',
    default_host: 'queue.fal.run',
    allowed_hosts: [
      'queue.fal.run',
      'fal.run',
      'api.fal.ai',
      'rest.alpha.fal.ai',
    ],
    auth_scheme: 'header',
    header_name: 'Authorization',
    header_prefix: 'Key ',
    example_call:
      'exorig tool run fal fal-ai/flux/schnell --data \'{"prompt":"architectural concrete atrium"}\' --save-dir /tmp/fal-out',
    usage_guide: [
      '# fal.ai Connector Usage Guide',
      '',
      '- **Zero-leak auth**: NEVER look for or ask for `FAL_KEY`. Hub injects authentication automatically. Always call via `exorig tool ...` or `$EXORIG_BOARD_API_URL/api/v1/tool-proxy/fal/...` with `Authorization: Bearer $EXORIG_BOARD_TOKEN`.',
      '- **Search / list models & OpenAPI schemas**:',
      '  - `exorig tool call fal GET "/v1/models?q=flux&expand=openapi-3.0" --host api.fal.ai`',
      '  - `exorig tool call fal GET "/v1/models?category=text-to-image" --host api.fal.ai`',
      '  - `exorig tool call fal GET "/v1/models?endpoint_id=fal-ai/flux/schnell&expand=openapi-3.0" --host api.fal.ai`',
      '- **Check pricing & account usage**:',
      '  - `exorig tool call fal GET "/v1/models/pricing?endpoint_id=fal-ai/flux/schnell" --host api.fal.ai`',
      '  - `exorig tool call fal GET "/v1/models/usage" --host api.fal.ai`',
      '  - `exorig tool call fal GET "/v1/models/analytics" --host api.fal.ai`',
      '- **Run any model (async queue auto-poll + media download)**:',
      '  - `exorig tool run fal <endpoint-id> --data \'{...}\' --save-dir /tmp/fal-out [--upload-artifact]`',
      '  - For fast synchronous endpoints: `exorig tool run fal <endpoint-id> --sync --host fal.run --data \'{...}\' --save-dir /tmp/fal-out`',
    ].join('\n'),
  },
  {
    id: 'openai',
    name: 'OpenAI',
    description: 'OpenAI REST API for models, embeddings, audio, and images.',
    default_host: 'api.openai.com',
    allowed_hosts: ['api.openai.com'],
    auth_scheme: 'bearer',
    example_call:
      'exorig tool call openai POST /v1/responses --data \'{"model":"gpt-4o-mini","input":"Summarize status"}\'',
    usage_guide: [
      '# OpenAI Connector Usage Guide',
      '',
      '- **Zero-leak auth**: NEVER look for or ask for `OPENAI_API_KEY`. Always call via `exorig tool ...` or `$EXORIG_BOARD_API_URL/api/v1/tool-proxy/openai/...` with `Authorization: Bearer $EXORIG_BOARD_TOKEN`.',
      '- **List available models**: `exorig tool call openai GET /v1/models`',
      '- **Invoke Responses API**: `exorig tool call openai POST /v1/responses --data \'{"model":"gpt-4o-mini","input":"..."}\'`',
      '- **Generate images / audio**: `exorig tool run openai v1/images/generations --sync --data \'{"model":"gpt-image-1","prompt":"..."}\' --save-dir /tmp/openai-out`',
    ].join('\n'),
  },
  {
    id: 'replicate',
    name: 'Replicate',
    description: 'Replicate predictions and hosted model API.',
    default_host: 'api.replicate.com',
    allowed_hosts: ['api.replicate.com'],
    auth_scheme: 'bearer',
    example_call:
      'exorig tool call replicate GET /v1/predictions',
    usage_guide: [
      '# Replicate Connector Usage Guide',
      '',
      '- **Zero-leak auth**: NEVER look for or ask for `REPLICATE_API_TOKEN`. Always call via `exorig tool ...` or `$EXORIG_BOARD_API_URL/api/v1/tool-proxy/replicate/...` with `Authorization: Bearer $EXORIG_BOARD_TOKEN`.',
      '- **Inspect model versions**: `exorig tool call replicate GET "/v1/models/<owner>/<name>"`',
      '- **Run a prediction**: `exorig tool call replicate POST /v1/predictions --data \'{"version":"...","input":{...}}\'`',
      '- **Poll prediction status**: `exorig tool call replicate GET "/v1/predictions/<id>"`',
    ].join('\n'),
  },
  {
    id: 'elevenlabs',
    name: 'ElevenLabs',
    description: 'ElevenLabs text-to-speech and audio synthesis API.',
    default_host: 'api.elevenlabs.io',
    allowed_hosts: ['api.elevenlabs.io'],
    auth_scheme: 'header',
    header_name: 'xi-api-key',
    header_prefix: '',
    example_call:
      'exorig tool call elevenlabs GET /v1/voices',
    usage_guide: [
      '# ElevenLabs Connector Usage Guide',
      '',
      '- **Zero-leak auth**: NEVER look for or ask for `ELEVENLABS_API_KEY`. Always call via `exorig tool ...` or `$EXORIG_BOARD_API_URL/api/v1/tool-proxy/elevenlabs/...` with `Authorization: Bearer $EXORIG_BOARD_TOKEN`.',
      '- **List voices**: `exorig tool call elevenlabs GET /v1/voices`',
      '- **List models**: `exorig tool call elevenlabs GET /v1/models`',
      '- **Synthesize speech to file**: `exorig tool call elevenlabs POST "/v1/text-to-speech/<voice_id>" --data \'{"text":"Hello"}\' --output /tmp/speech.mp3`',
    ].join('\n'),
  },
  {
    id: 'custom',
    name: 'Custom HTTP',
    description:
      'Any public HTTPS API with custom allowlisted hostnames and header/bearer/basic/query auth.',
    default_host: '',
    allowed_hosts: [],
    auth_scheme: 'bearer',
    example_call:
      'exorig tool call my-api GET /v1/status',
    usage_guide: [
      '# Custom HTTP Connector Usage Guide',
      '',
      '- **Zero-leak auth**: NEVER look for or ask for raw API keys. Always call via `exorig tool call <connector> <METHOD> <path>` (or `$EXORIG_BOARD_API_URL/api/v1/tool-proxy/<connector>/...` with `Authorization: Bearer $EXORIG_BOARD_TOKEN`).',
      '- **Select allowlisted host**: Pass `--host <allowed-host>` (or header `X-Exorig-Target-Host`) to target any host in `allowed_hosts`.',
      '- **Async jobs & media**: Use `exorig tool run <connector> <path> --data \'{...}\' --save-dir /tmp/out` when the endpoint returns async queue URLs or media outputs.',
    ].join('\n'),
  },
];

const TEMPLATE_MAP = new Map<ConnectorTemplateId, ConnectorTemplate>(
  CONNECTOR_TEMPLATES.map((t) => [t.id, t]),
);

export function getConnectorTemplate(
  id: string | undefined,
): ConnectorTemplate | undefined {
  if (!id) return undefined;
  return TEMPLATE_MAP.get(id.trim().toLowerCase() as ConnectorTemplateId);
}

export function isConnectorTemplateId(
  value: string,
): value is ConnectorTemplateId {
  return TEMPLATE_MAP.has(value as ConnectorTemplateId);
}

export function isConnectorAuthScheme(
  value: string,
): value is ConnectorAuthScheme {
  return (
    value === 'header' ||
    value === 'bearer' ||
    value === 'basic' ||
    value === 'query'
  );
}

export function validateConnectorName(raw: string): string {
  const name = (raw ?? '').trim().toLowerCase();
  if (!CONNECTOR_NAME_PATTERN.test(name)) {
    throw new ConnectorError(
      'Connector name must match ^[a-z0-9][a-z0-9-]{0,31}$ (lowercase alphanumeric and hyphens, 1-32 chars)',
      400,
      'invalid_connector_name',
    );
  }
  return name;
}

/**
 * Validates that a hostname is a strict public DNS hostname suitable for HTTPS egress.
 * Rejects URLs/paths/ports, IPv4/IPv6/numeric IP literals, localhost, link-local/metadata,
 * and private/internal domain suffixes.
 */
export function normalizeAndValidatePublicHost(rawHost: string): string {
  const trimmed = (rawHost ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!trimmed || trimmed.length > 253) {
    throw new ConnectorError(
      `Invalid target hostname "${rawHost}"`,
      400,
      'invalid_host',
    );
  }

  if (
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@') ||
    trimmed.includes(':') ||
    trimmed.includes('[') ||
    trimmed.includes(']') ||
    /\s/.test(trimmed)
  ) {
    throw new ConnectorError(
      `Hostname "${rawHost}" must be a bare public HTTPS hostname without scheme, port, or path`,
      400,
      'invalid_host',
    );
  }

  if (
    FORBIDDEN_HOST_EXACT.has(trimmed) ||
    FORBIDDEN_HOST_SUFFIXES.some((suffix) => trimmed.endsWith(suffix))
  ) {
    throw new ConnectorError(
      `Hostname "${rawHost}" is a private/local/internal host and is forbidden`,
      400,
      'forbidden_host',
    );
  }

  if (IPV4_LITERAL.test(trimmed) || NUMERIC_OR_HEX_IP.test(trimmed)) {
    throw new ConnectorError(
      `IP literal "${rawHost}" is forbidden; specify a public HTTPS DNS hostname`,
      400,
      'forbidden_host',
    );
  }

  // Also reject dotted octal/hex IP encodings (e.g. 0x7f.0.0.1, 0177.0.0.1)
  const labels = trimmed.split('.');
  if (labels.every((l) => /^(?:0x[0-9a-f]+|\d+)$/i.test(l))) {
    throw new ConnectorError(
      `Numeric IP encoding "${rawHost}" is forbidden`,
      400,
      'forbidden_host',
    );
  }

  const tld = labels[labels.length - 1];
  if (!VALID_DNS_HOSTNAME.test(trimmed) || /^\d+$/.test(tld)) {
    throw new ConnectorError(
      `Hostname "${rawHost}" is not a valid public DNS hostname`,
      400,
      'invalid_host',
    );
  }

  return trimmed;
}

export function computeSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length < 4) {
    return '••••';
  }
  return `••••${trimmed.slice(-4)}`;
}
