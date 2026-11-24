/**
 * Settings tab model (TASKS SETTINGS-IA, UX 12).
 *
 * Pure and synchronous. The four implemented sections are tabs; the selection
 * is remembered under `researchSpace.settings.tab.v1` and can be deep-linked
 * with `#/settings?tab=<id>`. Parsing is total: any stored or URL value that is
 * not one of the four ids resolves to `null`, so the caller falls through to
 * the next source instead of rendering an empty panel.
 */

export const SETTINGS_TABS = ['providers', 'storage', 'privacy', 'about'] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const SETTINGS_TAB_KEY = 'researchSpace.settings.tab.v1';

export const SETTINGS_TAB_LABELS: Record<SettingsTab, string> = {
  providers: 'Providers',
  storage: 'Storage',
  privacy: 'Privacy',
  about: 'About',
};

/** The tab id a stored or URL value names, or `null` when it names none. */
export function parseSettingsTab(value: unknown): SettingsTab | null {
  if (typeof value !== 'string') return null;
  const token = value.trim().toLowerCase();
  return SETTINGS_TABS.find((tab) => tab === token) ?? null;
}

/** The remembered tab, or `null` when absent, unreadable, or unrecognised. */
export function readSettingsTab(): SettingsTab | null {
  try {
    return parseSettingsTab(window.localStorage.getItem(SETTINGS_TAB_KEY));
  } catch {
    return null;
  }
}

/** Remembers the chosen tab; blocked storage leaves the choice session-only. */
export function writeSettingsTab(tab: SettingsTab): void {
  try {
    window.localStorage.setItem(SETTINGS_TAB_KEY, tab);
  } catch {
    // The selection still holds for this session when persistence is blocked.
  }
}

/**
 * The tab to show: the URL wins, then the stored choice, then Providers. The
 * URL is parsed here rather than by the caller so a junk `?tab=` is ignored.
 */
export function resolveSettingsTab(urlTab: unknown, stored: SettingsTab | null): SettingsTab {
  return parseSettingsTab(urlTab) ?? stored ?? 'providers';
}
