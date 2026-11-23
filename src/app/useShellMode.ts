/**
 * Keeps the shell's width mode current.
 *
 * The mode is mirrored onto `<html data-shell="…">`, which is what the CSS
 * keys off, so the breakpoint numbers stay in `lib/layout/breakpoints.ts`.
 * `main.tsx` writes the first value before React renders (no flash); this hook
 * re-reads it on resize and re-renders the shell so a component can branch on
 * the mode as well as the stylesheet.
 */

import { useEffect, useState } from 'react';
import { shellModeFor, type ShellMode } from '../lib/layout/breakpoints';

function readShellMode(): ShellMode {
  return shellModeFor(window.innerWidth);
}

export function useShellMode(): ShellMode {
  const [mode, setMode] = useState<ShellMode>(readShellMode);

  useEffect(() => {
    const apply = (): void => {
      const next = readShellMode();
      document.documentElement.dataset.shell = next;
      setMode(next);
    };

    apply();
    window.addEventListener('resize', apply);
    return () => window.removeEventListener('resize', apply);
  }, []);

  return mode;
}
