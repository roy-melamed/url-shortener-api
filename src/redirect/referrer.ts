import { isIP } from 'node:net';

/** Validate the producer's already-normalized wire host without normalizing it again. */
export function isCanonicalReferrerHost(host: string): boolean {
  if (host === '(direct)') return true;
  if (
    host.length > 253 ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return false;
  try {
    const parsed = new URL(`http://${host}/`).hostname;
    return parsed === host && isIP(parsed) === 0;
  } catch {
    return false;
  }
}

/** Reduce a referrer URL to the producer's canonical non-IP DNS host. */
export function canonicalReferrerHost(referrer: string | undefined): string {
  try {
    if (!referrer || referrer.length > 2048) return '(direct)';
    const url = new URL(referrer);
    const host = url.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.$/, '');
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      host !== '(direct)' &&
      isCanonicalReferrerHost(host)
    )
      return host;
  } catch {
    // Missing or invalid referrer is direct.
  }
  return '(direct)';
}
