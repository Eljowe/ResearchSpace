/**
 * Settings page (TASKS SETTINGS-IA, UX 12).
 *
 * Four implemented sections sit behind one tab strip — Providers, Storage,
 * Privacy and About. A panel mounts on its first visit and then stays mounted
 * (hidden while another tab is selected), so unsaved edits survive a tab
 * switch. The selection is remembered under `researchSpace.settings.tab.v1`
 * and mirrored into `?tab=<id>` so a link such as `#/settings?tab=storage`
 * opens that section.
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import About from './About';
import Privacy from './Privacy';
import Providers from './Providers';
import Storage from './Storage';
import {
  SETTINGS_TABS,
  SETTINGS_TAB_LABELS,
  parseSettingsTab,
  readSettingsTab,
  resolveSettingsTab,
  writeSettingsTab,
  type SettingsTab,
} from './settingsTabs';

/** What a panel knows about itself: whether its tab is the selected one. */
interface PanelProps {
  active: boolean;
}

/** The component behind each tab; a tab mounts on first visit, then stays. */
const PANELS: Record<SettingsTab, (props: PanelProps) => JSX.Element> = {
  providers: Providers,
  storage: Storage,
  privacy: Privacy,
  about: About,
};

export default function Settings(): JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const baseId = useId();
  const stripRef = useRef<HTMLDivElement>(null);
  // The URL wins on the first render so a deep link opens its own section.
  const [selected, setSelected] = useState<SettingsTab>(() =>
    resolveSettingsTab(searchParams.get('tab'), readSettingsTab()),
  );
  // Tabs mount on their first visit only, so a later switch back finds the
  // panel's own state (a typed model id, a typed API key) still in place.
  const [visited, setVisited] = useState<ReadonlySet<SettingsTab>>(() => new Set([selected]));

  const urlTab = parseSettingsTab(searchParams.get('tab'));

  // A followed link or the back button can change `?tab=` while mounted, and
  // only a *change* is adopted. `select` below writes the URL through a router
  // transition, so for one render `searchParams` still names the tab being
  // left; adopting that stale value would undo the click (and the click's own
  // `setSelected` would be reverted before the keydown handler ever ran).
  const lastUrlTab = useRef<SettingsTab | null>(urlTab);
  useEffect(() => {
    const changed = urlTab !== lastUrlTab.current;
    lastUrlTab.current = urlTab;
    // A URL that names no section leaves the remembered or clicked one alone.
    if (!changed || urlTab === null) return;
    setSelected(urlTab);
  }, [urlTab]);

  // Opening a deep link also remembers its section, so a later plain visit and
  // a reload return to it instead of falling back to Providers.
  useEffect(() => {
    if (urlTab !== null) writeSettingsTab(urlTab);
  }, [urlTab]);

  // A selection change also records a first visit; the panel then stays mounted
  // for the rest of this page's life.
  useEffect(() => {
    setVisited((previous) => (previous.has(selected) ? previous : new Set(previous).add(selected)));
  }, [selected]);

  const select = useCallback(
    (tab: SettingsTab) => {
      setSelected(tab);
      writeSettingsTab(tab);
      // Providers is the default, so it stays out of the URL.
      const next = new URLSearchParams(searchParams);
      if (tab === 'providers') next.delete('tab');
      else next.set('tab', tab);
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  // Roving tabindex: arrows wrap, Home and End jump, and the newly selected tab
  // takes focus. The same conventions as the top-bar model menu.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = SETTINGS_TABS.indexOf(selected);
    let next: number;
    if (event.key === 'ArrowLeft') {
      next = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    } else if (event.key === 'ArrowRight') {
      next = (index + 1) % SETTINGS_TABS.length;
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = SETTINGS_TABS.length - 1;
    } else {
      return;
    }

    event.preventDefault();
    const tab = SETTINGS_TABS[next];
    if (tab === undefined) return;
    select(tab);
    stripRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div className="page">
      <div className="page__head">
        <div className="page__head-main">
          <h1 className="page__title">Settings</h1>
          <p className="page__sub">Providers, model choice, storage and privacy.</p>
        </div>
      </div>

      <div
        className="settings-tabs"
        role="tablist"
        aria-label="Settings sections"
        ref={stripRef}
        onKeyDown={handleKeyDown}
      >
        {SETTINGS_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            id={`${baseId}-tab-${tab}`}
            aria-selected={tab === selected}
            aria-controls={`${baseId}-panel-${tab}`}
            tabIndex={tab === selected ? 0 : -1}
            className={tab === selected ? 'chip chip--active' : 'chip'}
            onClick={() => select(tab)}
          >
            {SETTINGS_TAB_LABELS[tab]}
          </button>
        ))}
      </div>

      <div className="page__body">
        {SETTINGS_TABS.filter((tab) => visited.has(tab)).map((tab) => {
          const TabPanel = PANELS[tab];
          const active = tab === selected;
          return (
            <div
              key={tab}
              role="tabpanel"
              id={`${baseId}-panel-${tab}`}
              aria-labelledby={`${baseId}-tab-${tab}`}
              tabIndex={0}
              className="settings-tabs__panel"
              hidden={!active}
            >
              <TabPanel active={active} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
