import { describe, expect, it } from 'vitest';
import config from '../../../src-tauri/tauri.conf.json';

/**
 * SEC-01: the shell used to ship `"csp": null`, so a script that reached the
 * renderer (a PDF, a compromised dependency) could call `llm_key_get` and read
 * a raw API key with nothing in the way. These assertions keep the policy from
 * regressing to that state or quietly re-growing `'unsafe-eval'`.
 *
 * The config is imported as JSON (`resolveJsonModule` is on) so the test reads
 * exactly the file Tauri reads.
 */
interface SecurityConfig {
  csp?: unknown;
  devCsp?: unknown;
  dangerousDisableAssetCspModification?: unknown;
}

const security = config.app.security as SecurityConfig;
const csp = security.csp;
const policy = typeof csp === 'string' ? csp : '';

/** One directive's source list, or the whole directive when it has no values. */
function directive(source: string, name: string): string[] | undefined {
  const entry = source
    .split(';')
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(`${name} `));
  if (entry === undefined) return undefined;
  return entry.split(/\s+/).slice(1);
}

describe('content security policy', () => {
  it('is set, not disabled', () => {
    expect(typeof csp).toBe('string');
    expect(policy.trim().length).toBeGreaterThan(0);
  });

  it.each(['unsafe-eval', 'unsafe-inline'])('script-src does not allow %s', (source) => {
    expect(directive(policy, 'script-src') ?? []).not.toContain(`'${source}'`);
  });

  it('allows wasm compilation for the pdf.js and tesseract decoders', () => {
    expect(directive(policy, 'script-src')).toContain("'wasm-unsafe-eval'");
  });

  it('keeps inline style attributes working for React and the flow board', () => {
    // `'unsafe-inline'` is ignored once a hash or nonce is present, so Tauri's
    // style hashing must stay off for this directive to mean anything.
    expect(directive(policy, 'style-src')).toContain("'unsafe-inline'");
    expect(security.dangerousDisableAssetCspModification).toContain('style-src');
  });

  it('locks down embedding and form targets', () => {
    for (const name of ['object-src', 'frame-src', 'base-uri', 'form-action']) {
      expect(directive(policy, name)).toEqual(["'none'"]);
    }
  });

  it('serves the renderer its own scripts, workers and images only', () => {
    expect(directive(policy, 'worker-src')).toEqual(["'self'", 'blob:']);
    expect(directive(policy, 'img-src')).toEqual(["'self'", 'data:', 'blob:']);
    expect(directive(policy, 'font-src')).toEqual(["'self'"]);
  });

  it('names the fixed provider endpoints in connect-src', () => {
    expect(directive(policy, 'connect-src') ?? []).toEqual(
      expect.arrayContaining([
        "'self'",
        'ipc:',
        'http://ipc.localhost',
        'https://api.anthropic.com',
        'https://api.openai.com',
        'https://generativelanguage.googleapis.com',
      ]),
    );
  });

  it('keeps a dev policy that the Vite dev server can actually serve', () => {
    // In dev Tauri does not hash index.html's inline scripts, so the policy
    // must let them run or the window stays on the boot splash.
    expect(typeof security.devCsp).toBe('string');
    const dev = typeof security.devCsp === 'string' ? security.devCsp : '';
    expect(directive(dev, 'script-src')).toContain("'unsafe-inline'");
    expect(directive(dev, 'connect-src')).toContain('ws://localhost:5173');
  });
});
