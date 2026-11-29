import { describe, expect, it } from 'vitest';
import { cleanAnalyticsPath } from './analyticsPath';

describe('cleanAnalyticsPath', () => {
  it('replaces tenant/device UUIDs with a placeholder', () => {
    expect(cleanAnalyticsPath('/devices/3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c/files')).toBe('/devices/:id/files');
    expect(
      cleanAnalyticsPath('/orgs/3F2B8C1E-9A4D-4B7E-8C21-0D5E6F7A8B9C/sites/00000000-0000-0000-0000-000000000001'),
    ).toBe('/orgs/:id/sites/:id');
  });

  it('replaces numbers, long hex, long tokens and email-like segments', () => {
    expect(cleanAnalyticsPath('/tickets/12345')).toBe('/tickets/:n');
    expect(cleanAnalyticsPath('/scripts/a1b2c3d4e5f60718293a')).toBe('/scripts/:hash');
    expect(cleanAnalyticsPath('/invite/Zx9_kLmN0pQrStUvWxYz12')).toBe('/invite/:token');
    expect(cleanAnalyticsPath('/users/jane%40customer.example')).toBe('/users/:redacted');
  });

  it('drops origin, query string and hash', () => {
    expect(cleanAnalyticsPath('https://tenant.example.com/devices?org=abc#tab=files')).toBe('/devices');
    expect(cleanAnalyticsPath('/alerts?orgId=3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c')).toBe('/alerts');
  });

  it('keeps ordinary route words unchanged', () => {
    expect(cleanAnalyticsPath('/')).toBe('/');
    expect(cleanAnalyticsPath('/settings/organization-defaults')).toBe('/settings/organization-defaults');
  });
});
