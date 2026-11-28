/**
 * check-release-versions.ts — fail a release whose tag and version files disagree.
 *
 *   node scripts/check-release-versions.ts v0.1.0
 *   node scripts/check-release-versions.ts            # manual run: no tag to match
 *
 * Reads `package.json`, `src-tauri/tauri.conf.json` and the `[package]` version
 * of `src-tauri/Cargo.toml`, and applies `checkReleaseVersions`
 * (`src/lib/releaseVersions.ts`) against the tag argument. The release workflow
 * runs this in its verify job, which every build waits on, so a tag such as
 * `v0.2.0` pushed over an app still at `0.1.0` fails before anything is built
 * or uploaded. Exit code 0 means the version is consistent everywhere.
 *
 * Plain Node with type stripping, like the other scripts here; `scripts/` is
 * outside the app's tsconfig, so the Node built-ins are ordinary imports.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargoPackageVersion, checkReleaseVersions } from '../src/lib/releaseVersions.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

type Json = Record<string, unknown>;

async function readText(path: string): Promise<string> {
  return readFile(join(ROOT, path), 'utf8');
}

function versionOf(document: Json, file: string): string | null {
  const version = document['version'];
  if (typeof version !== 'string' || version.length === 0) {
    console.error(`[release-versions] ${file} has no "version" string`);
    return null;
  }
  return version;
}

const tag = process.argv[2] ?? '';

const packageJson = JSON.parse(await readText('package.json')) as Json;
const tauriConf = JSON.parse(await readText('src-tauri/tauri.conf.json')) as Json;
const cargoTomlText = await readText('src-tauri/Cargo.toml');

const packageVersion = versionOf(packageJson, 'package.json');
const tauriVersion = versionOf(tauriConf, 'src-tauri/tauri.conf.json');

if (packageVersion === null || tauriVersion === null) {
  // Setting the code, never calling process.exit(), lets pending output drain;
  // exiting mid-write trips a libuv assertion on Windows.
  process.exitCode = 1;
} else {
  const result = checkReleaseVersions({
    tag,
    packageJson: packageVersion,
    tauriConf: tauriVersion,
    cargoToml: cargoPackageVersion(cargoTomlText) ?? '',
  });

  if (!result.ok) {
    console.error('[release-versions] version disagreement:');
    for (const problem of result.problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      `[release-versions] ${result.version} agrees across package.json, ` +
        `src-tauri/tauri.conf.json, src-tauri/Cargo.toml${tag === '' ? '' : ` and tag ${tag}`}`,
    );
  }
}
