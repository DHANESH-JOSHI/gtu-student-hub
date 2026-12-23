import net from 'node:net';

const DEFAULT_ALLOWED_DOMAINS = ['gtu.ac.in'];
const OFFICIAL_S3_HOST = 's3-ap-southeast-1.amazonaws.com';
const OFFICIAL_S3_PREFIX = '/gtusitecirculars/';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isPrivateOrReservedIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('fe80')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(lower.replace('::ffff:', ''));
    }
    return false;
  }

  return true;
}

export function isAllowedDomain(
  hostname,
  allowedDomains = DEFAULT_ALLOWED_DOMAINS
) {
  const lower = hostname.toLowerCase();
  return allowedDomains.some((domain) => {
    const target = domain.toLowerCase();
    return lower === target || lower.endsWith(`.${target}`);
  });
}

export function assertSafeGtuUrl(
  rawUrl,
  allowedDomains = DEFAULT_ALLOWED_DOMAINS
) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS URL protocol: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL containing embedded credentials');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked internal hostname: ${host}`);
  }

  if (net.isIP(host)) {
    throw new Error(`Blocked direct IP address host: ${host}`);
  }

  const allowedByS3Bucket =
    allowedDomains.includes('gtu.ac.in') &&
    host === OFFICIAL_S3_HOST &&
    parsed.pathname.startsWith(OFFICIAL_S3_PREFIX);

  if (!allowedByS3Bucket && !isAllowedDomain(host, allowedDomains)) {
    throw new Error(`Blocked untrusted domain outside allowlist: ${host}`);
  }

  return parsed;
}

export async function fetchWithSafeRedirects(
  rawUrl,
  {
    allowedDomains = DEFAULT_ALLOWED_DOMAINS,
    maxRedirects = 5,
    timeoutMs = 15000,
    fetchImpl = fetch,
  } = {}
) {
  let currentUrl = assertSafeGtuUrl(rawUrl, allowedDomains).toString();

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/json,text/html,application/pdf,*/*;q=0.8',
          'Accept-Language': 'en-IN,en-US;q=0.9,en;q=0.8',
          Referer: 'https://www.gtu.ac.in/',
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect (${response.status}) missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = assertSafeGtuUrl(nextUrl, allowedDomains).toString();
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error(`Exceeded max redirects (${maxRedirects}) for ${rawUrl}`);
}
