import { guard } from '@/guard';
import { sentry } from '@/sentry';
import { getTokenFromOrigin, handleOptions } from '@/options';

/**
 * Used as config structure to match Origin header regex to StoryBlok token.
 */
export interface OriginToken {
  regex: string;
  token: string;
}

/**
 * Main requests handler that routes OPTIONS requests, errors or StoryBlok API requests.
 */
export async function handleAllRequests(
  request: Request,
  bindings: Bindings,
  ctx: ExecutionContext,
): Promise<Response> {
  try {
    if (request.method === 'OPTIONS') {
      return handleOptions(request, bindings);
    }
    // Must await: otherwise rejections (e.g. a failing upstream fetch) escape
    // this try/catch and never reach Sentry.
    return await guard(request, bindings, handleApiRequests);
  } catch (err: unknown) {
    return sentry(request, bindings, ctx, err);
  }
}

/**
 * Proxies requests to StoryBlok if possible.
 */
async function handleApiRequests(
  request: Request,
  bindings: Bindings,
): Promise<Response> {
  const url = new URL(request.url);
  // Browsers omit the Origin header on same-origin GET requests, e.g. when the
  // worker is served on a route of the website itself, so fall back to the
  // origin the request was sent to.
  const origin = request.headers.get('origin') ?? url.origin;
  const token = getTokenFromOrigin(origin, bindings);
  if (token instanceof Error) {
    return new Response(`${token.message}`, { status: 400 });
  }

  // Set Storyblok token based on Origin.
  url.searchParams.set('token', token);
  // Remove leading and trailing slashes of the pathname for cleanliness.
  const path = stripPathPrefix(url.pathname, bindings.PATH_PREFIX).replace(
    /^\/+|\/+$/g,
    '',
  );
  const query = url.searchParams.toString();
  const fullPath = `${bindings.STORYBLOK_HOST}/${path}?${query}`;

  // Remove Okta auth token and website cookies (sent when served same-origin)
  // but leave other headers for StoryBlok.
  const newHeaders = new Headers(request.headers);
  newHeaders.delete('authorization');
  newHeaders.delete('cookie');
  const options: RequestInit = {
    method: request.method,
    headers: newHeaders,
  };
  // Copy the body data to StoryBlok if available.
  if (request.body) {
    options.body = await request.text();
  }
  let cached = '';
  if (bindings.STORYBLOK_CACHE_TTL) {
    options.cf = {
      cacheTtlByStatus: {
        '200-299': Number(bindings.STORYBLOK_CACHE_TTL),
        '404': 1,
        '500-599': 0,
      },
    };
    cached = `CACHED TTL on 200-299 ${bindings.STORYBLOK_CACHE_TTL} `;
  }

  console.log(`PROXY ${options.method} ${fullPath} ${cached}`);

  const response = await fetch(fullPath, options);
  if (response.status >= 500) {
    console.error(`UPSTREAM ${response.status} ${options.method} ${path}`);
  }
  return response;
}

/**
 * Removes the route prefix (e.g. "/api/storyblok") the worker is mounted on.
 */
export function stripPathPrefix(pathname: string, prefix?: string): string {
  const normalized = prefix?.replace(/\/+$/, '');
  if (!normalized) {
    return pathname;
  }
  if (pathname === normalized || pathname.startsWith(`${normalized}/`)) {
    return pathname.slice(normalized.length);
  }
  return pathname;
}

/**
 * Main entrypoint for the Cloudflare worker
 */
const worker: ExportedHandler<Bindings> = {
  fetch: handleAllRequests,
};
export default worker;
