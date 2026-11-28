/**
 * Release version agreement, pure and synchronous.
 *
 * Three files carry the app version and a release tag carries it a fourth time:
 * `package.json`, `src-tauri/tauri.conf.json` and the `[package]` table of
 * `src-tauri/Cargo.toml`, checked against the pushed tag (`v0.1.0` ->
 * `0.1.0`). `scripts/check-release-versions.ts` runs this rule as the gate on
 * the release workflow, so a tag whose version disagrees with any file fails
 * the build instead of shipping an installer that claims another version.
 *
 * The comparison is exact after the tag's `v` prefix is dropped: no range
 * parsing, no normalisation, because "close enough" is what ships the wrong
 * version. A manual workflow run has no tag, and then only the three files are
 * compared - they must still agree with each other.
 */

export type VersionSources = {
  /** The pushed tag, with or without the `v` prefix; empty for a manual run. */
  tag: string;
  packageJson: string;
  tauriConf: string;
  cargoToml: string;
};

export type VersionCheck =
  { ok: true; version: string } | { ok: false; version: string; problems: readonly string[] };

/** `v0.1.0` and `0.1.0` both mean `0.1.0`; an empty tag stays empty. */
export function normaliseTagVersion(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
}

/**
 * The `version` of the `[package]` table in a `Cargo.toml` text, or `null` when
 * the table or its key is absent. Only a top-level `version = "..."` inside
 * `[package]` counts; dependency tables repeat the key, and a `package = true`
 * workspace entry is not the app's own version.
 */
export function cargoPackageVersion(toml: string): string | null {
  let section = '';
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('#') || line.length === 0) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header !== null) {
      section = header[1] ?? '';
      continue;
    }
    if (section !== 'package') continue;
    const match = /^version\s*=\s*"([^"]+)"$/.exec(line);
    if (match !== null) return match[1] ?? null;
  }
  return null;
}

function disagrees(file: string, found: string | null, expected: string): string | null {
  if (found === expected) return null;
  if (found === null || found === '') return `${file} has no version; "${expected}" was expected`;
  return `${file} says "${found}" but "${expected}" was expected`;
}

/**
 * Check the two JSON documents' versions and the Cargo table against the tag.
 * `ok` carries the version to report; the first problem also names a file and
 * the version it found, so a failed release run says which edit was missed.
 */
export function checkReleaseVersions(sources: VersionSources): VersionCheck {
  const tagVersion = normaliseTagVersion(sources.tag);
  const expected = sources.packageJson;

  const problems = [
    disagrees('src-tauri/tauri.conf.json', sources.tauriConf, expected),
    disagrees('src-tauri/Cargo.toml', sources.cargoToml, expected),
    tagVersion === '' ? null : disagrees(`tag v${tagVersion}`, expected, tagVersion),
  ].filter((problem): problem is string => problem !== null);

  return problems.length === 0
    ? { ok: true, version: expected }
    : { ok: false, version: expected, problems };
}
