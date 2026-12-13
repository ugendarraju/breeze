import { describe, expect, it } from 'vitest';
import {
  TIER3_INPUT_AWARE_TOOLS,
  TIER3_SUPERVISED_TOOLS,
  TIER_DECIDING_INPUT_KEYS,
  TOOL_PERMISSIONS,
  buildApprovalDescription,
  resolveApprovalScope,
} from './aiGuardrails';
import { getToolTier } from './aiTools';
import { toolActionReason } from './pamToolActionGovernance';

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';

describe('network share guardrails', () => {
  it('both tools are Tier 3 and need devices:execute', () => {
    for (const tool of ['create_network_share', 'remove_network_share']) {
      expect(getToolTier(tool)).toBe(3);
      expect(TOOL_PERMISSIONS[tool]).toEqual({ resource: 'devices', action: 'execute' });
    }
  });

  it('create is four-eyes only when Everyone, Authenticated Users or Users get write access', () => {
    expect(TIER3_INPUT_AWARE_TOOLS.has('create_network_share')).toBe(true);
    expect(TIER_DECIDING_INPUT_KEYS.create_network_share).toEqual(['permissions']);
    const scope = (input: Record<string, unknown>) => resolveApprovalScope('create_network_share', undefined, input);
    expect(scope({ path: 'D:\\test', shareName: 'test' })).toBe('supervised');
    expect(scope({ permissions: [{ principal: 'Everyone', access: 'read' }] })).toBe('supervised');
    expect(scope({ permissions: [{ principal: 'CONTOSO\\it', access: 'full' }] })).toBe('supervised');
    expect(scope({ permissions: [{ principal: 'Everyone', access: 'full' }], broadWriteAcknowledged: true })).toBe('four_eyes');
    expect(scope({ permissions: [{ principal: 'Users', access: 'change' }] })).toBe('four_eyes');
    expect(scope({ permissions: 'not a list' })).toBe('four_eyes');
  });

  it('remove is supervised', () => {
    expect(TIER3_SUPERVISED_TOOLS.has('remove_network_share')).toBe(true);
    expect(resolveApprovalScope('remove_network_share', undefined, { shareName: 'test' })).toBe('supervised');
  });

  it('the approval card names the folder, the share, the permissions and the risk', () => {
    const text = buildApprovalDescription('create_network_share', undefined, {
      deviceId: DEVICE_ID,
      path: 'D:\\test',
      shareName: 'test',
      permissions: [{ principal: 'Everyone', access: 'full' }],
      broadWriteAcknowledged: true,
    });
    expect(text).toContain('Share folder "D:\\test" on the network as "test"');
    expect(text).toContain('Everyone: Full control');
    expect(text).toContain('RISK: anyone who can reach this computer on the network can open, change or delete these files.');
    expect(text).toContain('Folder NTFS permissions are not changed.');
  });

  it('a long permission list never pushes the risk line out of the /pam reason', () => {
    const padding = Array.from({ length: 9 }, (_, i) => ({ principal: `CONTOSO\\${String(i).padEnd(64, 'x')}`, access: 'full' }));
    const summary = buildApprovalDescription('create_network_share', undefined, {
      deviceId: DEVICE_ID,
      path: `D:\\${'p'.repeat(200)}`,
      shareName: 'test',
      permissions: [...padding, { principal: 'Everyone', access: 'full' }],
      broadWriteAcknowledged: true,
    });
    expect(summary.length).toBeGreaterThan(600);
    expect(summary.startsWith('RISK:')).toBe(true);
    expect(toolActionReason({ toolName: 'create_network_share', riskTier: 3, summary })).toContain('RISK: anyone who can reach this computer');
  });

  it('the card says when Everyone read-only is the default', () => {
    const text = buildApprovalDescription('create_network_share', undefined, { deviceId: DEVICE_ID, path: 'D:\\test', shareName: 'test', ntfs: 'match_share' });
    expect(text).toContain('Everyone: Read (default)');
    expect(text).toContain('open and copy');
    expect(text).toContain("NTFS permissions are also changed");
  });

  it('the remove card says the files are not touched', () => {
    expect(buildApprovalDescription('remove_network_share', undefined, { deviceId: DEVICE_ID, shareName: 'test' }))
      .toMatch(/Stop sharing "test" .*not changed/);
  });
});
