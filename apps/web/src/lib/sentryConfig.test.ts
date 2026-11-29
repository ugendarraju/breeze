import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Guards the errors-only, no-personal-data defaults of the web Sentry configs.
const init = vi.fn();
const replayIntegration = vi.fn(() => ({ name: 'Replay' }));
vi.mock('@sentry/astro', () => ({ init, replayIntegration }));

function sampleEvent() {
  return {
    request: {
      url: 'https://tenant.example.com/devices/3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c?token=abc',
      cookies: { session: 's' },
      headers: { cookie: 'c', authorization: 'Bearer x' },
      data: { password: 'p' },
      query_string: 'token=abc',
    },
    user: { id: 'u-1', email: 'a@b.example', ip_address: '203.0.113.9', username: 'jane' },
  };
}

describe('web Sentry config', () => {
  beforeEach(() => {
    vi.resetModules();
    init.mockClear();
    replayIntegration.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('client: does not initialize without a DSN', async () => {
    vi.stubEnv('PUBLIC_SENTRY_DSN_WEB', '');
    await import('../../sentry.client.config');
    expect(init).not.toHaveBeenCalled();
  });

  it('client: errors only — no tracing, no replay, no user/cookies/body', async () => {
    vi.stubEnv('PUBLIC_SENTRY_DSN_WEB', 'https://key@errors.example.com/1');
    await import('../../sentry.client.config');

    expect(init).toHaveBeenCalledTimes(1);
    const options = init.mock.calls[0]![0];
    expect(options.tracesSampleRate).toBe(0);
    expect(options.replaysSessionSampleRate).toBe(0);
    expect(options.replaysOnErrorSampleRate).toBe(0);
    expect(options.integrations ?? []).toEqual([]);
    expect(replayIntegration).not.toHaveBeenCalled();
    expect(options.sendDefaultPii).toBe(false);

    const event = options.beforeSend(sampleEvent());
    expect(event.user).toBeUndefined();
    expect(event.request.cookies).toBeUndefined();
    expect(event.request.headers).toBeUndefined();
    expect(event.request.data).toBeUndefined();
    expect(event.request.query_string).toBeUndefined();
    expect(event.request.url).toBe('/devices/:id');
  });

  it('server: errors only — no tracing, no user/cookies/body', async () => {
    vi.stubEnv('SENTRY_DSN_WEB_SERVER', 'https://key@errors.example.com/2');
    await import('../../sentry.server.config');

    expect(init).toHaveBeenCalledTimes(1);
    const options = init.mock.calls[0]![0];
    expect(options.tracesSampleRate).toBe(0);
    expect(options.sendDefaultPii).toBe(false);

    const event = options.beforeSend(sampleEvent());
    expect(event.user).toBeUndefined();
    expect(event.request.cookies).toBeUndefined();
    expect(event.request.headers).toBeUndefined();
    expect(event.request.data).toBeUndefined();
    expect(event.request.query_string).toBeUndefined();
  });
});
