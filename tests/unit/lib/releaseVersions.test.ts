import { describe, expect, it } from 'vitest';
import {
  cargoPackageVersion,
  checkReleaseVersions,
  normaliseTagVersion,
} from '../../../src/lib/releaseVersions';

describe('normaliseTagVersion', () => {
  it.each([
    { label: 'a release tag', tag: 'v0.1.0', expected: '0.1.0' },
    { label: 'a bare version', tag: '0.1.0', expected: '0.1.0' },
    { label: 'surrounding space', tag: '  v1.2.3  ', expected: '1.2.3' },
    { label: 'a manual run', tag: '', expected: '' },
    { label: 'only space', tag: '   ', expected: '' },
    { label: 'a lone v', tag: 'v', expected: '' },
    { label: 'a non-v prefix', tag: 'release-1.0.0', expected: 'release-1.0.0' },
  ])('handles $label', ({ tag, expected }) => {
    expect(normaliseTagVersion(tag)).toBe(expected);
  });
});

describe('cargoPackageVersion', () => {
  it.each([
    {
      label: 'the package table',
      toml: '[package]\nname = "app"\nversion = "0.1.0"\n',
      expected: '0.1.0',
    },
    {
      label: 'tabs around the key',
      toml: '[package]\n\tversion\t=\t"0.1.0"\n',
      expected: '0.1.0',
    },
    {
      label: 'CRLF line endings',
      toml: '[package]\r\nname = "app"\r\nversion = "0.1.0"\r\n',
      expected: '0.1.0',
    },
    {
      label: 'comments and blank lines',
      toml: '# header\n\n[package]\n# the app version\nversion = "0.2.0"\n',
      expected: '0.2.0',
    },
    {
      label: 'a dependency table before the package table',
      toml: '[dependencies.serde]\nversion = "1"\n[package]\nversion = "0.3.0"\n',
      expected: '0.3.0',
    },
    {
      label: 'a dependency table after the package table',
      toml: '[package]\nversion = "0.1.0"\n[dependencies]\nversion = "9"\n',
      expected: '0.1.0',
    },
    {
      label: 'no package table',
      toml: '[dependencies]\nversion = "1"\n',
      expected: null,
    },
    {
      label: 'a package table without a version',
      toml: '[package]\nname = "app"\n',
      expected: null,
    },
    {
      label: 'a workspace package marker',
      toml: '[workspace]\nmembers = ["a"]\n[package]\nname = "app"\npackage = true\n',
      expected: null,
    },
    {
      label: 'a comment mentioning the version',
      toml: '[package]\n# version = "0.1.0"\n',
      expected: null,
    },
    {
      label: 'an empty document',
      toml: '',
      expected: null,
    },
  ])('$label', ({ toml, expected }) => {
    expect(cargoPackageVersion(toml)).toBe(expected);
  });
});

describe('checkReleaseVersions', () => {
  it.each([
    {
      label: 'every file and the tag agree',
      tag: 'v0.1.0',
      packageJson: '0.1.0',
      tauriConf: '0.1.0',
      cargoToml: '0.1.0',
      ok: true,
      problems: [],
    },
    {
      label: 'the tag has no v prefix',
      tag: '0.1.0',
      packageJson: '0.1.0',
      tauriConf: '0.1.0',
      cargoToml: '0.1.0',
      ok: true,
      problems: [],
    },
    {
      label: 'a manual run has no tag',
      tag: '',
      packageJson: '0.1.0',
      tauriConf: '0.1.0',
      cargoToml: '0.1.0',
      ok: true,
      problems: [],
    },
    {
      label: 'tauri.conf.json lags behind',
      tag: 'v0.2.0',
      packageJson: '0.2.0',
      tauriConf: '0.1.0',
      cargoToml: '0.2.0',
      ok: false,
      problems: ['src-tauri/tauri.conf.json says "0.1.0" but "0.2.0" was expected'],
    },
    {
      label: 'Cargo.toml lags behind',
      tag: 'v0.2.0',
      packageJson: '0.2.0',
      tauriConf: '0.2.0',
      cargoToml: '0.1.0',
      ok: false,
      problems: ['src-tauri/Cargo.toml says "0.1.0" but "0.2.0" was expected'],
    },
    {
      label: 'the tag names a version the files do not',
      tag: 'v0.3.0',
      packageJson: '0.2.0',
      tauriConf: '0.2.0',
      cargoToml: '0.2.0',
      ok: false,
      problems: ['tag v0.3.0 says "0.2.0" but "0.3.0" was expected'],
    },
    {
      label: 'Cargo.toml has no version',
      tag: '',
      packageJson: '0.1.0',
      tauriConf: '0.1.0',
      cargoToml: '',
      ok: false,
      problems: ['src-tauri/Cargo.toml has no version; "0.1.0" was expected'],
    },
    {
      label: 'both files lag the tag',
      tag: 'v0.2.0',
      packageJson: '0.2.0',
      tauriConf: '0.1.0',
      cargoToml: '0.1.0',
      ok: false,
      problems: [
        'src-tauri/tauri.conf.json says "0.1.0" but "0.2.0" was expected',
        'src-tauri/Cargo.toml says "0.1.0" but "0.2.0" was expected',
      ],
    },
  ])('$label', ({ tag, packageJson, tauriConf, cargoToml, ok, problems }) => {
    const result = checkReleaseVersions({ tag, packageJson, tauriConf, cargoToml });

    expect(result.ok).toBe(ok);
    expect(result.version).toBe(packageJson);
    expect(result.ok ? [] : result.problems).toEqual(problems);
  });

  it('compares versions exactly, without normalisation', () => {
    const result = checkReleaseVersions({
      tag: 'v1.0',
      packageJson: '1.0.0',
      tauriConf: '1.0.0',
      cargoToml: '1.0.0',
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems).toEqual([
      'tag v1.0 says "1.0.0" but "1.0" was expected',
    ]);
  });
});
