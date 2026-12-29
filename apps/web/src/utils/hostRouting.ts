export const RESERVED_SHOWCASE_HANDLES = new Set<string>([
  'app',
  'api',
  'auth',
  'dcv',
  'www',
  'admin',
  'status',
  'docs',
  'cdn',
  'static',
  'mail',
  'blog',
  'support',
  'help',
  'billing',
  'staging',
  'dev',
  'test',
  'root',
  'exorig',
  'showcase',
  'public',
  'assets',
  'releases',
]);

const HANDLE_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;

export interface PublicShowcaseRoute {
  mode: 'showcase';
  handle: string;
  slug?: string;
  basePath: string;
}

export function isReservedShowcaseHandle(handle: string): boolean {
  return RESERVED_SHOWCASE_HANDLES.has(handle.trim().toLowerCase());
}

export function isValidShowcaseHandle(handle: string): boolean {
  const clean = handle.trim().toLowerCase();
  return HANDLE_REGEX.test(clean) && !RESERVED_SHOWCASE_HANDLES.has(clean);
}

/**
 * Resolves whether the current host + pathname should render the standalone
 * unauthenticated Public Project Showcase portal:
 *  1) `https://<handle>.exorig.dev[/<slug>]` where `<handle>` is non-reserved
 *  2) `/u/<handle>[/<slug>]` on any host (preview on app.exorig.dev / localhost)
 */
export function resolvePublicShowcaseRoute(
  hostname: string,
  pathname: string,
): PublicShowcaseRoute | null {
  const cleanHost = hostname.trim().toLowerCase().replace(/\.$/, '');
  const cleanPath = (pathname || '/').trim();

  // Case A: Subdomain `<handle>.exorig.dev`
  const subMatch = /^([a-z0-9-]+)\.exorig\.dev$/.exec(cleanHost);
  if (subMatch) {
    const candidate = subMatch[1];
    if (isValidShowcaseHandle(candidate)) {
      const segments = cleanPath
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      const slug = segments[0] ? decodeURIComponent(segments[0]) : undefined;
      return {
        mode: 'showcase',
        handle: candidate,
        ...(slug ? { slug } : {}),
        basePath: '',
      };
    }
    return null;
  }

  // Case B: Preview path `/u/:handle` or `/u/:handle/:slug`
  const pathMatch = /^\/u\/([a-z0-9-]+)(?:\/([^/?#]+))?\/?$/i.exec(cleanPath);
  if (pathMatch) {
    const candidate = pathMatch[1].toLowerCase();
    if (isValidShowcaseHandle(candidate)) {
      const slug = pathMatch[2] ? decodeURIComponent(pathMatch[2]) : undefined;
      return {
        mode: 'showcase',
        handle: candidate,
        ...(slug ? { slug } : {}),
        basePath: `/u/${candidate}`,
      };
    }
  }

  return null;
}

export function getPublicShowcaseApiBaseUrl(): string {
  const envBase = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_API_BASE_URL;
  return (envBase?.trim() || 'https://api.exorig.dev').replace(/\/+$/, '');
}

const CONSOLE_RESERVED_PATHS = [
  '/auth/callback',
  '/cli-auth',
  '/invite',
  '/github/callback',
  '/docs',
];

/**
 * Resolves whether the current host + pathname should render the flagship
 * product landing page (`https://exorig.dev`):
 *  1) `/landing` on ANY host (preview on app.exorig.dev / localhost)
 *  2) Apex `exorig.dev` or `www.exorig.dev` EXCEPT auth/callback/docs/showcase paths
 */
export function resolveLandingRoute(hostname: string, pathname: string): boolean {
  const cleanHost = hostname.trim().toLowerCase().replace(/\.$/, '');
  const cleanPath = (pathname || '/').trim() || '/';

  if (cleanPath === '/landing' || cleanPath.startsWith('/landing/')) {
    return true;
  }

  if (cleanHost === 'exorig.dev' || cleanHost === 'www.exorig.dev') {
    if (cleanPath.startsWith('/u/')) {
      return false;
    }
    for (const reserved of CONSOLE_RESERVED_PATHS) {
      if (cleanPath === reserved || cleanPath.startsWith(`${reserved}/`)) {
        return false;
      }
    }
    return true;
  }

  return false;
}
