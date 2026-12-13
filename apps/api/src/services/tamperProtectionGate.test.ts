import { afterEach, describe, expect, it } from 'vitest';
import { isTamperProtectionEnabled, parseTamperProtectionDeviceIds } from './tamperProtectionGate';

const ORIGINAL = process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS;

describe('tamper protection rollout gate (fork)', () => {
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS;
    else process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS = ORIGINAL;
  });

  it('is off for every device when unset or empty', () => {
    delete process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS;
    expect(isTamperProtectionEnabled('11111111-1111-1111-1111-111111111111')).toBe(false);
    process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS = '';
    expect(isTamperProtectionEnabled('11111111-1111-1111-1111-111111111111')).toBe(false);
  });

  it('is on only for listed devices, ignoring spaces and case', () => {
    process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS = ' AAAAAAAA-0000-0000-0000-000000000001 ,, bbbbbbbb-0000-0000-0000-000000000002 ';
    expect(isTamperProtectionEnabled('aaaaaaaa-0000-0000-0000-000000000001')).toBe(true);
    expect(isTamperProtectionEnabled('BBBBBBBB-0000-0000-0000-000000000002')).toBe(true);
    expect(isTamperProtectionEnabled('cccccccc-0000-0000-0000-000000000003')).toBe(false);
  });

  it('follows env changes without a restart', () => {
    process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS = 'dev-a';
    expect(isTamperProtectionEnabled('dev-a')).toBe(true);
    process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS = 'dev-b';
    expect(isTamperProtectionEnabled('dev-a')).toBe(false);
  });

  it('parses a list', () => {
    expect([...parseTamperProtectionDeviceIds('a, b ,c,')]).toEqual(['a', 'b', 'c']);
  });
});
