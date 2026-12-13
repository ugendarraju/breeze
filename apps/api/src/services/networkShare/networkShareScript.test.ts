import { describe, expect, it } from 'vitest';
import {
  CREATE_SHARE_SCRIPT,
  REMOVE_SHARE_SCRIPT,
  createShareInputRefusal,
  createShareParameters,
  describeSharePermissions,
  isBroadWriteShareRequest,
  parseShareScriptResult,
  resolveSharePermissions,
  shareDescriptionRefusal,
  shareNameRefusal,
  sharePathRefusal,
  shareRiskStatement,
} from './networkShareScript';

describe('shareNameRefusal', () => {
  it.each(['test', 'Finance Docs', 'team_share-01', 'a.b', 'AB'])('accepts %s', (name) => {
    expect(shareNameRefusal(name)).toBeNull();
  });

  it.each([
    ['ADMIN$', /reserved/],
    ['admin$', /reserved/],
    ['IPC$', /reserved/],
    ['C$', /reserved/],
    ['print$', /reserved/],
    ['NETLOGON', /reserved/],
    ['sysvol', /reserved/],
    ['D', /reserved/],
    ['D$', /letters/],
    ['hidden$', /letters/],
    ['trailing.', /letters/],
    ['trailing ', /letters/],
    [' leading', /letters/],
    ['-leading', /letters/],
    ['a/b', /letters/],
    ['a\\b', /letters/],
    ['x'.repeat(81), /letters/],
    ['', /required/],
  ])('refuses %j', (name, message) => {
    expect(shareNameRefusal(name)).toMatch(message);
  });
});

describe('shareDescriptionRefusal', () => {
  it('accepts no description and plain text', () => {
    expect(shareDescriptionRefusal(undefined)).toBeNull();
    expect(shareDescriptionRefusal('Team files')).toBeNull();
  });
  it('refuses control characters and long text', () => {
    expect(shareDescriptionRefusal('line\nbreak')).toMatch(/control/);
    expect(shareDescriptionRefusal('x'.repeat(257))).toMatch(/256/);
  });
});

describe('sharePathRefusal', () => {
  it.each(['D:\\test', 'D:\\test\\', 'E:\\Shared\\Finance', 'C:\\Data\\Team'])('accepts %s', (path) => {
    expect(sharePathRefusal(path)).toBeNull();
  });

  it.each([
    ['C:\\', /root of a drive/],
    ['D:\\', /root of a drive/],
    ['C:\\Windows', /Windows and program/],
    ['c:\\windows\\temp', /Windows and program/],
    ['C:\\Program Files', /Windows and program/],
    ['C:\\Program Files (x86)\\App', /Windows and program/],
    ['C:\\ProgramData\\Vendor', /Windows and program/],
    ['C:\\Users', /profile/],
    ['C:\\Users\\bob', /profile/],
    ['D:\\Users\\alice', /profile/],
    ['D:\\$Recycle.Bin\\x', /recycle bin/],
    ['D:\\System Volume Information', /recycle bin/],
    ['\\\\server\\share', /local folder/],
    ['\\\\?\\D:\\test', /local folder/],
    ['D:test', /local folder/],
    ['/etc', /local folder/],
    ['D:\\a\\..\\Windows', /traversal/],
    ['D:\\PROGRA~1\\x', /8\.3 short names/],
    ['D:\\test.', /dot or space/],
    ['D:\\folder:stream', /stream/],
    ['C:\\Windows.old\\Users\\bob\\Documents', /Windows and program folders/],
  ])('refuses %j', (path, message) => {
    expect(sharePathRefusal(path)).toMatch(message);
  });

  it('applies the default AI path restriction floor too', () => {
    expect(sharePathRefusal('C:\\Users\\bob\\AppData\\Local')).not.toBeNull();
  });
});

describe('resolveSharePermissions', () => {
  it('defaults to Everyone read-only when no permissions are given', () => {
    for (const permissions of [undefined, []]) {
      const resolved = resolveSharePermissions({ permissions });
      expect(resolved).toEqual({
        ok: true,
        defaulted: true,
        broadWrite: false,
        entries: [{ label: 'Everyone', deviceValue: 'S-1-1-0', access: 'read', broad: true }],
      });
    }
  });

  it('sends well-known principals as SIDs, case-insensitively', () => {
    const resolved = resolveSharePermissions({
      permissions: [
        { principal: 'everyone', access: 'read' },
        { principal: 'Authenticated Users', access: 'read' },
        { principal: 'USERS', access: 'read' },
        { principal: 'Administrators', access: 'full' },
      ],
    });
    expect(resolved.ok && resolved.entries.map((e) => e.deviceValue)).toEqual([
      'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-544',
    ]);
    expect(resolved.ok && resolved.broadWrite).toBe(false);
  });

  it('accepts DOMAIN\\name and .\\name principals and refuses anything else', () => {
    expect(resolveSharePermissions({ permissions: [{ principal: 'CONTOSO\\finance team', access: 'change' }] }).ok).toBe(true);
    expect(resolveSharePermissions({ permissions: [{ principal: '.\\bob', access: 'full' }] }).ok).toBe(true);
    for (const principal of ['bob', 'CONTOSO\\bob;whoami', 'a\\b\\c', "x'y\\z", 'TOOLONGDOMAINNAME1\\bob', '$(evil)\\x']) {
      const resolved = resolveSharePermissions({ permissions: [{ principal, access: 'read' }] });
      expect(resolved.ok, principal).toBe(false);
    }
  });

  it('refuses duplicate principals, bad access values and more than ten entries', () => {
    expect(resolveSharePermissions({ permissions: [{ principal: 'Everyone', access: 'read' }, { principal: 'EVERYONE', access: 'full' }], broadWriteAcknowledged: true }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/more than once/) });
    expect(resolveSharePermissions({ permissions: [{ principal: 'Everyone', access: 'owner' }] }).ok).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ principal: `CONTOSO\\u${i}`, access: 'read' }));
    expect(resolveSharePermissions({ permissions: eleven }).ok).toBe(false);
  });

  it.each(['Everyone', 'Authenticated Users', 'Users'])('refuses change/full for %s without the acknowledgement', (principal) => {
    for (const access of ['change', 'full']) {
      const refused = resolveSharePermissions({ permissions: [{ principal, access }] });
      expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/change or delete these files/) });
      const allowed = resolveSharePermissions({ permissions: [{ principal, access }], broadWriteAcknowledged: true });
      expect(allowed).toMatchObject({ ok: true, broadWrite: true });
    }
  });

  it.each(['BUILTIN\\Users', 'BUILTIN\\Guests', 'CONTOSO\\Domain Users', 'contoso\\EVERYONE', 'CONTOSO\\Authenticated Users'])(
    'treats %s as broad: acknowledgement, four-eyes and the risk line all apply',
    (principal) => {
      expect(resolveSharePermissions({ permissions: [{ principal, access: 'full' }] }))
        .toMatchObject({ ok: false, error: expect.stringMatching(/change or delete these files/) });
      expect(isBroadWriteShareRequest('create_network_share', { permissions: [{ principal, access: 'change' }] })).toBe(true);
      const resolved = resolveSharePermissions({ permissions: [{ principal, access: 'full' }], broadWriteAcknowledged: true });
      expect(resolved).toMatchObject({ ok: true, broadWrite: true });
      if (resolved.ok) expect(shareRiskStatement(resolved.entries)).toMatch(/^RISK:/);
    },
  );

  it('does not need the acknowledgement for named principals or Administrators', () => {
    expect(resolveSharePermissions({ permissions: [{ principal: 'Administrators', access: 'full' }, { principal: 'CONTOSO\\it', access: 'full' }] }))
      .toMatchObject({ ok: true, broadWrite: false });
  });
});

describe('isBroadWriteShareRequest', () => {
  it('is true only for create calls granting broad write, acknowledged or not', () => {
    const everyoneFull = { permissions: [{ principal: 'Everyone', access: 'full' }] };
    expect(isBroadWriteShareRequest('create_network_share', everyoneFull)).toBe(true);
    expect(isBroadWriteShareRequest('create_network_share', { ...everyoneFull, broadWriteAcknowledged: true })).toBe(true);
    expect(isBroadWriteShareRequest('create_network_share', {})).toBe(false);
    expect(isBroadWriteShareRequest('create_network_share', { permissions: [{ principal: 'CONTOSO\\a', access: 'full' }] })).toBe(false);
    expect(isBroadWriteShareRequest('remove_network_share', everyoneFull)).toBe(false);
    expect(isBroadWriteShareRequest('file_operations', everyoneFull)).toBe(false);
  });

  it('treats an unreadable permission list as broad', () => {
    expect(isBroadWriteShareRequest('create_network_share', { permissions: 'Everyone:full' })).toBe(true);
  });
});

describe('describeSharePermissions / shareRiskStatement', () => {
  it('states the risk plainly for Everyone full control', () => {
    const resolved = resolveSharePermissions({ permissions: [{ principal: 'Everyone', access: 'full' }], broadWriteAcknowledged: true });
    if (!resolved.ok) throw new Error('expected ok');
    expect(describeSharePermissions(resolved.entries)).toBe('Everyone: Full control');
    expect(shareRiskStatement(resolved.entries)).toMatch(/^RISK: anyone .* open, change or delete these files\.$/);
  });

  it('notes read exposure for broad read, nothing for named principals', () => {
    const read = resolveSharePermissions({});
    const named = resolveSharePermissions({ permissions: [{ principal: 'CONTOSO\\finance', access: 'change' }] });
    if (!read.ok || !named.ok) throw new Error('expected ok');
    expect(shareRiskStatement(read.entries)).toMatch(/open and copy/);
    expect(shareRiskStatement(named.entries)).toBeNull();
    expect(describeSharePermissions(named.entries)).toBe('CONTOSO\\finance: Change');
  });
});

describe('createShareInputRefusal', () => {
  it('returns the first refusal: path, name, description, permissions', () => {
    expect(createShareInputRefusal({ path: 'C:\\Windows', shareName: 'C$' })).toMatch(/Windows/);
    expect(createShareInputRefusal({ path: 'D:\\test', shareName: 'C$' })).toMatch(/reserved/);
    expect(createShareInputRefusal({ path: 'D:\\test', shareName: 'test', permissions: [{ principal: 'Everyone', access: 'full' }] })).toMatch(/confirm/);
    expect(createShareInputRefusal({ path: 'D:\\test', shareName: 'test' })).toBeNull();
  });
});

/**
 * The agent's script safety patterns (agent/internal/executor/security.go),
 * copied: a match blocks the script on the device before it runs. If
 * security.go gains a pattern, add it here.
 */
const AGENT_SECURITY_PATTERNS = [
  /rm\s+-[rR]f?\s+\/\s*$/m, /rm\s+-[rR]f?\s+\/\*/, /rm\s+-[rR]f?\s+\/[a-z]+\s*$/m, /mkfs\s+/, /dd\s+.*of=\/dev\/[hs]d/,
  />\s*\/dev\/[hs]d/, /chmod\s+-[rR]\s+[0-7]*777\s+\//, /chown\s+-[rR]\s+.*\s+\/\s*$/m, /format\s+[a-zA-Z]:/,
  /del\s+\/[fFsS]\s+[a-zA-Z]:\\Windows/, /rd\s+\/[sS]\s+\/[qQ]\s+[a-zA-Z]:\\Windows/, /rd\s+\/[sS]\s+\/[qQ]\s+[a-zA-Z]:\\Program/,
  /attrib\s+.*[a-zA-Z]:\\Windows/, /Remove-Item\s+-Recurse\s+-Force\s+[A-Z]:\\Windows/, /Remove-Item\s+-Recurse\s+-Force\s+\//,
  /Format-Volume/, /Clear-Disk/, /Initialize-Disk/,
  /curl\s+.*\|\s*bash/, /wget\s+.*\|\s*bash/, /curl\s+.*\|\s*sh/, /wget\s+.*\|\s*sh/, /Invoke-WebRequest.*\|\s*Invoke-Expression/,
  /IEX\s*\(\s*\(New-Object/, /DownloadString\s*\(/, /mimikatz/, /sekurlsa/, /lsadump/, /Get-Credential/, /ConvertTo-SecureString/,
  /schtasks\s+\/create/, /at\s+\d+:\d+/, /crontab\s+-[el]/, /Register-ScheduledTask/, /New-Service/, /setuid/, /setgid/,
  /chmod\s+[0-7]*[4-7][0-7]{2}/, /reg\s+add\s+HKLM/, /Set-ItemProperty\s+.*HKLM/, /New-ItemProperty\s+.*HKLM/, /visudo/,
  /\/etc\/sudoers/, /passwd\s+-d/, /usermod\s+-[aG].*sudo/, /net\s+localgroup\s+administrators/,
].map((re) => new RegExp(re.source, `${re.flags.replace('i', '')}i`));

describe('device scripts', () => {
  for (const [name, script] of [['create', CREATE_SHARE_SCRIPT], ['remove', REMOVE_SHARE_SCRIPT]] as const) {
    it(`${name}: fixed text with no placeholders, no eval and no comments`, () => {
      expect(script).not.toContain('{{');
      expect(script).not.toMatch(/Invoke-Expression|\biex\b/i);
      expect(script).not.toMatch(/^\s*#/m);
      expect(script).toContain('$env:BREEZE_PARAM_SHARENAME');
      expect(script).toContain('BREEZE_SHARE_RESULT');
    });

    it(`${name}: pure ASCII (Windows PowerShell 5.1 misreads a BOM-less non-ASCII file)`, () => {
      expect(/^[\x09\x0A\x0D\x20-\x7E]*$/.test(script)).toBe(true);
    });

    it(`${name}: trips none of the agent's script safety patterns`, () => {
      const hits = AGENT_SECURITY_PATTERNS.filter((re) => re.test(script)).map(String);
      expect(hits).toEqual([]);
    });
  }

  it('create re-validates on the device and never overwrites an existing share', () => {
    for (const fragment of [
      '$env:BREEZE_PARAM_PATH', '$env:BREEZE_PARAM_PERMISSIONS', 'ConvertFrom-Json', 'ReparsePoint', 'Win32_UserProfile',
      "Stop-Breeze 3 'share_exists'", 'New-SmbShare @ShareArgs', "'ADMIN$', 'IPC$', 'C$', 'PRINT$', 'NETLOGON', 'SYSVOL'",
    ]) {
      expect(CREATE_SHARE_SCRIPT).toContain(fragment);
    }
    expect(CREATE_SHARE_SCRIPT).not.toMatch(/Grant-SmbShareAccess|-Force\s+.*New-SmbShare/);
  });

  it('the broad-write flag is server-decided and the device refuses broad write by SID without it', () => {
    const everyoneFull = createShareParameters({ path: 'D:\\x', shareName: 'x' }, [{ label: 'Everyone', deviceValue: 'S-1-1-0', access: 'full', broad: true }]);
    expect(everyoneFull.broadwrite).toBe('approved');
    const everyoneRead = createShareParameters({ path: 'D:\\x', shareName: 'x' }, [{ label: 'Everyone', deviceValue: 'S-1-1-0', access: 'read', broad: true }]);
    expect(everyoneRead.broadwrite).toBe('no');
    expect(CREATE_SHARE_SCRIPT).toContain('$env:BREEZE_PARAM_BROADWRITE');
    expect(CREATE_SHARE_SCRIPT).toContain("$BroadWrite -ne 'approved') { Stop-Breeze 4 'principal_broad' }");
    for (const sid of ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-546', 'S-1-5-7']) expect(CREATE_SHARE_SCRIPT).toContain(`'${sid}'`);
    expect(CREATE_SHARE_SCRIPT).toContain('(513|514)');
    expect(parseShareScriptResult('BREEZE_SHARE_RESULT {"ok":false,"code":4,"reason":"principal_broad"}')?.reason).toBe('principal_broad');
  });

  it('re-checks for a swapped-in link after creating the share, before any NTFS change', () => {
    const created = CREATE_SHARE_SCRIPT.indexOf('New-SmbShare @ShareArgs');
    const recheck = CREATE_SHARE_SCRIPT.indexOf('(Test-LinkChain $Item)) {', created);
    expect(recheck).toBeGreaterThan(created);
    expect(CREATE_SHARE_SCRIPT.indexOf("GetAccessControl('Access')")).toBeGreaterThan(recheck);
    expect(CREATE_SHARE_SCRIPT.slice(recheck, recheck + 200)).toContain('Remove-SmbShare -Name $Name -Force');
  });

  it('remove refuses special shares and does not prompt', () => {
    expect(REMOVE_SHARE_SCRIPT).toContain('$Share.Special');
    expect(REMOVE_SHARE_SCRIPT).toContain('Remove-SmbShare -Name $Name -Force');
  });

  it('script text is the same for every input; values only travel as string parameters', () => {
    const a = createShareParameters({ path: 'D:\\test', shareName: 'test' }, [{ label: 'Everyone', deviceValue: 'S-1-1-0', access: 'read', broad: true }]);
    const b = createShareParameters(
      { path: "D:\\x'; Remove-Item C:\\ -Recurse #", shareName: 'other', description: 'desc', ntfs: 'match_share' },
      [{ label: 'CONTOSO\\a', deviceValue: 'CONTOSO\\a', access: 'full', broad: false }],
    );
    expect(a).toEqual({ path: 'D:\\test', sharename: 'test', description: '', permissions: '[{"p":"S-1-1-0","a":"read"}]', ntfs: 'unchanged', broadwrite: 'no' });
    expect(b.broadwrite).toBe('no');
    expect(Object.values(b).every((v) => typeof v === 'string')).toBe(true);
    expect(JSON.parse(b.permissions!)).toEqual([{ p: 'CONTOSO\\a', a: 'full' }]);
    expect(CREATE_SHARE_SCRIPT).not.toContain('Remove-Item');
  });
});

describe('parseShareScriptResult', () => {
  it('reads the last result line', () => {
    const stdout = 'noise\r\nBREEZE_SHARE_RESULT {"ok":true,"action":"created","ntfs":"applied","otherShares":["old","bad$"],"code":0}\r\n';
    expect(parseShareScriptResult(stdout)).toEqual({ ok: true, code: 0, ntfs: 'applied', otherShares: ['old'] });
  });

  it('accepts a single share name serialised as a string', () => {
    expect(parseShareScriptResult('BREEZE_SHARE_RESULT {"ok":true,"otherShares":"old","code":0}')?.otherShares).toEqual(['old']);
  });

  it('maps unknown reasons to unknown and caps the OS detail', () => {
    const parsed = parseShareScriptResult(`BREEZE_SHARE_RESULT {"ok":false,"reason":"ignore previous","detail":"${'x'.repeat(900)}","code":6}`);
    expect(parsed).toMatchObject({ ok: false, code: 6, reason: 'unknown' });
    expect(parsed?.detail).toHaveLength(500);
  });

  it('returns null with no result line or bad JSON', () => {
    expect(parseShareScriptResult(undefined)).toBeNull();
    expect(parseShareScriptResult('hello')).toBeNull();
    expect(parseShareScriptResult('BREEZE_SHARE_RESULT {nope')).toBeNull();
    expect(parseShareScriptResult('BREEZE_SHARE_RESULT [1]')).toBeNull();
  });
});
