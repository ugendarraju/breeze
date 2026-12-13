// fork: the Breeze Assist tray's "Open Breeze Portal" item opens this device's
// account-less Get help form. The signed helper opens `portalUrl` when it is on
// the agent's own https origin, so this is a server-only change: the policy's
// settings are cached as resolved, and the per-device link is laid over them on
// the way out (never cached, so a rotated or disabled link applies next beat).
//
// fork: every device also gets the HelpPoint tray branding by default, so no
// partner has to create a policy for it. A partner's or organization's own
// branding (configuration policy) still wins, field by field.
import type { HelperSettings } from '../helperSettings';
import { brandingScopeId, type BrandingValues } from '../helperBranding';
import { getHelpLinkState, helpLinkUrl, mintHelpToken } from './helpLinkToken';

/** Tray reads "Open HelpPoint Assist" and "Open Support Ticket"; the window is titled "HelpPoint Assist". */
export const FORK_HELPER_BRANDING_DEFAULTS: BrandingValues = {
  displayName: 'HelpPoint Assist',
  portalLabel: 'Open Support Ticket',
};

export function withForkBrandingDefaults(settings: HelperSettings): HelperSettings {
  // fork: no "This computer" tray item; it opened the same window as "Open HelpPoint Assist".
  // fork: no "Send a request" item either; "Open Support Ticket" is our one way to ask for help.
  const trimmed = { ...settings, showDeviceInfo: false, showRequestSupport: false };
  const current = settings.branding;
  if (current?.state === 'set') {
    return { ...trimmed, branding: { ...current, values: { ...FORK_HELPER_BRANDING_DEFAULTS, ...current.values } } };
  }
  return {
    ...trimmed,
    branding: { state: 'set', scopeId: brandingScopeId('fork-default', 'helppoint'), values: FORK_HELPER_BRANDING_DEFAULTS },
  };
}

export async function withDeviceHelpPortal(deviceId: string, settings: HelperSettings): Promise<HelperSettings> {
  const branded = withForkBrandingDefaults(settings);
  try {
    const state = await getHelpLinkState(deviceId);
    if (!state.enabled) return branded;
    return { ...branded, portalUrl: helpLinkUrl(mintHelpToken(deviceId, state.version)) };
  } catch {
    // Redis down or a non-uuid id: the tray keeps the policy's portal URL.
    return branded;
  }
}
