import { describe, expect, it } from 'vitest';
import {
  ASSIST_SETTINGS_ACCESS_SCRIPT,
  ASSIST_SETTINGS_ACCESS_AUTOMATION_NAME,
  assistSettingsAccessAutomationValues,
} from './assistSettingsAccess';
import { FORK_SYSTEM_LIBRARY_SCRIPTS } from '../batteryHealthScript';

describe('Breeze Assist settings access script', () => {
  it('is a Windows system script in the fork library', () => {
    expect(ASSIST_SETTINGS_ACCESS_SCRIPT.osTypes).toEqual(['windows']);
    expect(ASSIST_SETTINGS_ACCESS_SCRIPT.runAs).toBe('system');
    expect(FORK_SYSTEM_LIBRARY_SCRIPTS).toContain(ASSIST_SETTINGS_ACCESS_SCRIPT);
  });

  it('grants each session user read access to only its own session folder', () => {
    const content = ASSIST_SETTINGS_ACCESS_SCRIPT.content;
    // PowerShell's ${user} must survive the TypeScript template literal.
    expect(content).toContain('/grant "${user}:(OI)(CI)RX"');
    expect(content).toContain("Join-Path $env:ProgramData 'Breeze\\sessions'");
    // Read and execute only; never write or full control.
    expect(content).not.toMatch(/:\(OI\)\(CI\)(F|M|W)\b/);
    expect(content).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users/i);
  });
});

describe('Breeze Assist settings access automation', () => {
  it('runs the script on Windows devices every two hours and skips offline ones', () => {
    const values = assistSettingsAccessAutomationValues('partner-1', 'script-1');
    expect(values).toMatchObject({
      partnerId: 'partner-1',
      orgId: null,
      name: ASSIST_SETTINGS_ACCESS_AUTOMATION_NAME,
      enabled: true,
      trigger: { type: 'schedule', cron: '15 */2 * * *' },
      actions: [{ type: 'run_script', scriptId: 'script-1', runAs: 'system', whenOffline: 'skip' }],
    });
    expect(values.conditions.filter.conditions).toEqual([{ field: 'osType', operator: 'equals', value: 'windows' }]);
  });
});
