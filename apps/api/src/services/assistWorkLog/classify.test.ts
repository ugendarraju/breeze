import { describe, expect, it } from 'vitest';
import { isAssistWorkLogAction } from './classify';

describe('isAssistWorkLogAction', () => {
  it.each([
    ['file_operations', { action: 'mkdir', path: 'D:\\test' }],
    ['file_operations', { action: 'write', path: 'C:\\x.txt', content: 'hi' }],
    ['file_operations', { action: 'delete', path: 'C:\\old' }],
    ['execute_command', { commandType: 'script', script: 'New-SmbShare -Name test -Path D:\\test' }],
    ['manage_services', { action: 'restart', serviceName: 'Spooler' }],
    ['disk_cleanup', { action: 'execute' }],
    ['mcp__breeze__file_operations', { action: 'mkdir', path: 'D:\\test' }],
    // A tool added after this list was written is logged by default.
    ['manage_network_shares', { action: 'create', name: 'test', path: 'D:\\test' }],
    ['some_future_tool', {}],
    ['create_network_share', { deviceId: 'device-1', path: 'D:\\test', shareName: 'test' }],
    ['remove_network_share', { deviceId: 'device-1', shareName: 'test' }],
    ['mcp__breeze__create_network_share', { deviceId: 'device-1', path: 'D:\\test', shareName: 'test' }],
  ])('logs %s %j', (tool, input) => {
    expect(isAssistWorkLogAction(tool, input)).toBe(true);
  });

  it.each([
    ['file_operations', { action: 'list', path: 'D:\\' }],
    ['file_operations', { action: 'read', path: 'C:\\secrets.txt' }],
    ['execute_command', { commandType: 'file_read', path: 'C:\\x' }],
    ['execute_command', { commandType: 'list_processes' }],
    ['manage_services', { action: 'list' }],
    ['disk_cleanup', { action: 'preview' }],
    ['computer_control', { action: 'screenshot' }],
    ['create_support_ticket', { summary: 'Printer', details: 'broken' }],
    ['take_screenshot', {}],
    ['analyze_screen', {}],
    ['mcp__breeze__create_support_ticket', {}],
  ])('does not log the read %s %j', (tool, input) => {
    expect(isAssistWorkLogAction(tool, input)).toBe(false);
  });

  it('logs a mutating tool whose input has no action key', () => {
    expect(isAssistWorkLogAction('s1_isolate_device', {})).toBe(true);
    expect(isAssistWorkLogAction('execute_command', null)).toBe(true);
  });
});
