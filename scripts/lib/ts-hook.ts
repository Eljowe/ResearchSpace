/**
 * Node's type-stripping loader in 23.6+ resolves `./x.ts` but not the
 * extensionless `./x` imports `src/` uses for the bundler. The hook below only
 * retries a relative specifier after Node's own resolution has already failed,
 * so a real file always wins and nothing else about resolution changes.
 *
 * Scripts register it once, before their first dynamic import of `src/`.
 */

import { registerHooks } from 'node:module';

export function registerTsResolveHook(): void {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (!specifier.startsWith('.') || /\.[cm]?[jt]s$/.test(specifier)) throw error;
        return nextResolve(specifier + '.ts', context);
      }
    },
  });
}
