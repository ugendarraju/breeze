import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadFresh() {
  vi.resetModules();
  return import('./umamiTracking');
}

function addScriptTag(): void {
  const script = document.createElement('script');
  script.id = 'breeze-umami';
  document.head.appendChild(script);
}

let uninstall: (() => void) | undefined;

describe('umamiTracking', () => {
  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    document.getElementById('breeze-umami')?.remove();
    delete window.umami;
    window.history.replaceState(null, '', '/');
  });

  it('sends only the cleaned path, with a blank title and referrer', async () => {
    addScriptTag();
    const track = vi.fn();
    window.umami = { track };
    window.history.replaceState(null, '', '/devices/3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c?org=x#files');

    const { trackPageView } = await loadFresh();
    trackPageView();

    expect(track).toHaveBeenCalledTimes(1);
    const payload = track.mock.calls[0]![0]({
      website: 'w',
      hostname: 'h',
      url: '/devices/3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c?org=x',
      title: 'ACME Corp - Device LAPTOP-42',
      referrer: 'https://tenant.example.com/orgs/3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c',
    });
    expect(payload).toEqual({ website: 'w', hostname: 'h', url: '/devices/:id', title: '', referrer: '' });
  });

  it('does not send the same page view twice', async () => {
    addScriptTag();
    const track = vi.fn();
    window.umami = { track };

    const { trackPageView } = await loadFresh();
    trackPageView();
    trackPageView();

    expect(track).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the Umami script tag is not on the page', async () => {
    const track = vi.fn();
    window.umami = { track };

    const { installUmamiTracking } = await loadFresh();
    uninstall = installUmamiTracking();
    document.dispatchEvent(new Event('astro:page-load'));

    expect(track).not.toHaveBeenCalled();
  });

  it('tracks on client-router navigation', async () => {
    addScriptTag();
    const track = vi.fn();

    const { installUmamiTracking } = await loadFresh();
    uninstall = installUmamiTracking(); // Umami not loaded yet: nothing sent.
    expect(track).not.toHaveBeenCalled();

    window.umami = { track };
    window.history.replaceState(null, '', '/alerts/42');
    document.dispatchEvent(new Event('astro:page-load'));

    expect(track).toHaveBeenCalledTimes(1);
    expect(track.mock.calls[0]![0]({}).url).toBe('/alerts/:n');
  });
});
