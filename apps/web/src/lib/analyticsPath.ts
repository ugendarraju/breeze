const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_SEGMENT_RE = /^[0-9a-f]{16,}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;
const TOKEN_SEGMENT_RE = /^[A-Za-z0-9_-]{20,}$/;

/**
 * Reduce a URL path to something safe to send to analytics: no origin, query
 * string or hash, and every segment that can identify a tenant, device or user
 * (UUIDs, long hex, numbers, long tokens, anything with `@`) replaced by a
 * placeholder. `/devices/<uuid>/files` -> `/devices/:id/files`.
 */
export function cleanAnalyticsPath(rawPath: string): string {
  let path = rawPath;
  try {
    path = new URL(rawPath, 'http://placeholder.local').pathname;
  } catch {
    path = rawPath.split(/[?#]/)[0] ?? '';
  }

  const segments = path.split('/').map((segment) => {
    if (!segment) return segment;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Keep the raw segment; the checks below still apply.
    }
    if (decoded.includes('@')) return ':redacted';
    if (NUMERIC_SEGMENT_RE.test(decoded)) return ':n';
    if (HEX_SEGMENT_RE.test(decoded)) return ':hash';
    const withoutUuids = decoded.replace(UUID_RE, ':id');
    if (withoutUuids !== decoded) return withoutUuids;
    if (TOKEN_SEGMENT_RE.test(decoded) && /\d/.test(decoded)) return ':token';
    return segment;
  });

  return segments.join('/') || '/';
}
