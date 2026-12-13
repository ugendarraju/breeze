// fork: tamper protection v1 rollout gate (dev only, default OFF).
//
// The heartbeat sends `tamperProtection: true` only to devices listed in
// BREEZE_TAMPER_PROTECTION_DEVICE_IDS (comma-separated device ids; empty or
// unset = off for every device). The agent then locks its services and hides
// its Uninstall button; `false` makes it undo the lock.
//
// Follow-up: replace this env list with a Configuration Policy setting
// (docs/agents/settings.md) once v1 is proven on test machines.

let cachedRaw: string | undefined;
let cachedIds: ReadonlySet<string> = new Set();

export function parseTamperProtectionDeviceIds(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter((id) => id.length > 0),
  );
}

export function isTamperProtectionEnabled(deviceId: string): boolean {
  const raw = process.env.BREEZE_TAMPER_PROTECTION_DEVICE_IDS;
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedIds = parseTamperProtectionDeviceIds(raw);
  }
  return cachedIds.has(deviceId.toLowerCase());
}
