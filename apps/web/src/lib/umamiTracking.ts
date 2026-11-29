import { cleanAnalyticsPath } from './analyticsPath';

type UmamiPayload = Record<string, unknown>;

declare global {
  interface Window {
    umami?: { track: (payload: (props: UmamiPayload) => UmamiPayload) => void };
  }
}

/** Matches the id on the script tag rendered by components/analytics/UmamiAnalytics.astro. */
export const UMAMI_SCRIPT_ID = 'breeze-umami';

let lastTrackedHref: string | null = null;

/**
 * Send one page view with the cleaned path only. The Umami script is loaded
 * with auto-tracking off, so this is the only thing that reports a view; the
 * page title (device/org names) and referrer are blanked.
 */
export function trackPageView(): void {
  if (!document.getElementById(UMAMI_SCRIPT_ID)) return;
  const umami = window.umami;
  if (!umami || typeof umami.track !== 'function') return;
  if (window.location.href === lastTrackedHref) return;
  lastTrackedHref = window.location.href;

  const url = cleanAnalyticsPath(window.location.pathname);
  umami.track((props) => ({ ...props, url, title: '', referrer: '' }));
}

/** Returns a function that removes the listeners again. */
export function installUmamiTracking(): () => void {
  const script = document.getElementById(UMAMI_SCRIPT_ID);
  // Client-router navigations (and the first load on ClientRouter pages).
  document.addEventListener('astro:page-load', trackPageView);
  // First load when the deferred Umami script finishes after this module.
  script?.addEventListener('load', trackPageView);
  trackPageView();
  return () => {
    document.removeEventListener('astro:page-load', trackPageView);
    script?.removeEventListener('load', trackPageView);
  };
}
