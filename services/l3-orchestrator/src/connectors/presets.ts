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
      'Serverless generative media inference API (queue, sync, and status endpoints).',
    default_host: 'queue.fal.run',
    allowed_hosts: ['fal.run', 'queue.fal.run', 'rest.alpha.fal.ai'],
    auth_scheme: 'header',
    header_name: 'Authorization',
    header_prefix: 'Key ',
    example_call:
      'exorig tool call fal POST /fal-ai/flux/schnell --data \'{"prompt":"architectural concrete atrium"}\'',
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
