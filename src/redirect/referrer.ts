import { isIP } from 'node:net';

/** Reduce a referrer URL to the producer's canonical non-IP DNS host. */
export function canonicalReferrerHost(referrer: string | undefined): string {
  try {
    if (!referrer || referrer.length > 2048) return '(direct)';
    const url = new URL(referrer);
    const host = url.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.$/, '');
    const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      !isIP(literal) &&
      host.length <= 253 &&
      host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      return host;
  } catch {
    // Missing or invalid referrer is direct.
  }
  return '(direct)';
}
