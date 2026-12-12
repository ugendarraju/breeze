import { patchSourceEnum } from '../../db/schema';

/** A patch `source` bucket as constrained by the DB enum. */
export type PatchSource = (typeof patchSourceEnum.enumValues)[number];

/**
 * Correlates installed-software inventory rows with the available third-party
 * updates that the agent already reports through the patch pipeline.
 *
 * The agent submits each available upgrade as a patch with `source='third_party'`,
 * `packageId=<provider id>` and `version=<available version>` (see agent
 * heartbeat.go availablePatchesToMaps + mapPatchProviderSource). Those land in
 * `patches`/`device_patches` and already power the Patches tab. This module joins
 * that same data back onto the Software tab so the per-row "Update" button can be
 * gated on a *real* available update instead of firing a blind upgrade that
 * silently no-ops.
 *
 * The `third_party` bucket spans providers: winget on Windows, and Homebrew /
 * Chocolatey elsewhere — so this matching is intentionally source-agnostic and
 * runs for macOS rows too (Homebrew). The route caller is responsible for not
 * forwarding a non-winget packageId (e.g. Homebrew's "homebrew:cask:foo", which
 * contains colons) to the winget-only `--id` update path.
 *
 * Matching is by normalized name. The provider's reported Name is derived from
 * the installed package, so it usually equals the display name we store as
 * `software_inventory.name` — exact-normalized equality is the common case. We
 * deliberately avoid fuzzy substring matching to keep false positives (which
 * would re-introduce the "button does nothing" problem) out. Dual-architecture
 * packages whose names collide after normalization (most notably the Visual C++
 * redistributables, x64 + x86 side by side) are dropped as ambiguous rather than
 * annotated with a guessed architecture — see `buildUpdateIndex`.
 */

export interface AvailableUpdate {
  /** Provider package identifier, e.g. "Mozilla.Firefox" (winget). Used to upgrade by --id. */
  packageId: string | null;
  /** Target version the update would install. */
  availableVersion: string | null;
  /** Patch source bucket — always 'third_party' here (winget / Homebrew / Chocolatey). */
  source: PatchSource;
  /** Normalized patch title used for matching. */
  normalizedName: string;
}

export interface SoftwareUpdateAnnotation {
  updateAvailable: boolean;
  availableVersion: string | null;
  updatePackageId: string | null;
  updateSource: PatchSource | null;
}

const NO_UPDATE: SoftwareUpdateAnnotation = {
  updateAvailable: false,
  availableVersion: null,
  updatePackageId: null,
  updateSource: null,
};

/**
 * Normalize a software/package name for cross-source matching. Lowercases,
 * strips parenthetical qualifiers (architecture/locale like "(x64 en-US)"),
 * drops trademark glyphs and bitness tokens, then collapses to single spaces.
 *
 * Bitness is intentionally stripped: a provider's reported Name is inconsistent
 * about it (winget says "Mozilla Firefox" while the registry DisplayName is
 * "Mozilla Firefox (x64 en-US)"), so keeping it would break the common case.
 * The dual-architecture collision it creates (e.g. the x64 and x86 Visual C++
 * redistributables both normalizing to one key) is instead handled in
 * `buildUpdateIndex`, which drops ambiguous keys rather than guess an arch.
 */
export function normalizeSoftwareName(name: string | null | undefined): string {
  if (!name) return '';
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ') // drop "(x64 en-US)" style qualifiers
    .replace(/[®™©]/g, ' ')
    .replace(/\b(?:x64|x86|amd64|arm64|aarch64|64[\s-]?bit|32[\s-]?bit)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Build a name → update index from the device's pending third-party patches.
 *
 * If two patches normalize to the same name but point at *different* packages
 * (different packageId), the name is ambiguous — typically the x64 and x86 builds
 * of the same product — and is dropped entirely, so neither inventory row gets a
 * wrong-architecture annotation. Repeated entries for the *same* package (same
 * packageId, e.g. a duplicated scan row) are harmless and keep the first.
 */
export function buildUpdateIndex(
  patches: Array<{
    title: string;
    packageId: string | null;
    /**
     * Id used only to decide whether two same-named patches are different
     * packages; defaults to `packageId`. Lets the caller send a narrower
     * `packageId` (the device's own report) without losing that check.
     */
    matchPackageId?: string | null;
    version: string | null;
    source: PatchSource;
  }>
): Map<string, AvailableUpdate> {
  const matchId = (patch: { packageId: string | null; matchPackageId?: string | null }) =>
    (patch.matchPackageId !== undefined ? patch.matchPackageId : patch.packageId) ?? '';
  const matchIds = new Map<string, string>();
  const index = new Map<string, AvailableUpdate>();
  const ambiguous = new Set<string>();
  for (const patch of patches) {
    const normalizedName = normalizeSoftwareName(patch.title);
    if (!normalizedName) continue;
    const existing = index.get(normalizedName);
    if (existing) {
      if (matchIds.get(normalizedName) !== matchId(patch)) {
        ambiguous.add(normalizedName);
      }
      continue;
    }
    matchIds.set(normalizedName, matchId(patch));
    index.set(normalizedName, {
      packageId: patch.packageId,
      availableVersion: patch.version,
      source: patch.source,
      normalizedName,
    });
  }
  for (const name of ambiguous) index.delete(name);
  return index;
}

/**
 * Resolve the update annotation for a single installed-software row. Returns a
 * no-update annotation unless a third-party update matches by normalized name
 * AND the target version actually differs from what's installed (guards against
 * a stale patch row that's already at the installed version).
 */
export function annotateSoftwareRow(
  row: { name: string | null; version: string | null },
  index: Map<string, AvailableUpdate>
): SoftwareUpdateAnnotation {
  const match =
    index.get(normalizeSoftwareName(row.name)) ?? index.get(nameWithoutOwnVersion(row));
  if (!match) return NO_UPDATE;

  // If we know both versions and they're equal, there's nothing to do.
  if (
    match.availableVersion &&
    row.version &&
    match.availableVersion.trim() === row.version.trim()
  ) {
    return NO_UPDATE;
  }

  return {
    updateAvailable: true,
    availableVersion: match.availableVersion,
    // fork: winget ids are stored provider-prefixed ("winget:OBSProject.OBSStudio").
    // Return the bare id so clients can send it to the `--id` path; other
    // providers (e.g. "homebrew:cask:foo") keep their raw id.
    updatePackageId: toWingetPackageId(match.packageId) ?? match.packageId,
    updateSource: match.source,
  };
}

/**
 * fork: the row's normalized name with its own installed version removed, for
 * installers that write the version into the display name ("7-Zip 23.01 (x64)",
 * version "23.01") while the provider reports the bare product name ("7-Zip").
 * Only the row's exact version string is removed, so this stays an exact match
 * rather than a fuzzy one. Returns '' (never in the index) when it doesn't apply.
 */
function nameWithoutOwnVersion(row: { name: string | null; version: string | null }): string {
  const name = row.name ?? '';
  const version = row.version?.trim();
  if (!version || !name.includes(version)) return '';
  return normalizeSoftwareName(name.replace(version, ' '));
}

/**
 * fork: the winget identifier shape accepted by the API's software action
 * payload and the agent's `validateSoftwarePackageID` (e.g. "Mozilla.Firefox").
 */
export const WINGET_PACKAGE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;

/**
 * fork: turn a stored third-party patch package id into a bare winget id the
 * agent can upgrade with `--id`. The agent reports winget ids prefixed with
 * their provider ("winget:OBSProject.OBSStudio"); unprefixed ids from older
 * rows pass through if they already have the winget shape. Any other provider
 * prefix ("homebrew:", "chocolatey:") or an id the agent would reject returns null.
 */
export function toWingetPackageId(packageId: string | null | undefined): string | null {
  if (!packageId) return null;
  const trimmed = packageId.trim();
  const bare = trimmed.toLowerCase().startsWith('winget:') ? trimmed.slice('winget:'.length) : trimmed;
  return WINGET_PACKAGE_ID_RE.test(bare) ? bare : null;
}
