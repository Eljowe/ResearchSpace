import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from 'react';
import { HashRouter, NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  BoardIcon,
  LibraryIcon,
  MoonIcon,
  NotesIcon,
  ReaderIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  type IconProps,
} from '../components/Icons';
import { AppRoutes } from './router';
import { waitForFirstContent } from './firstPaint';
import SplashPage from '../features/splash/SplashPage';
import { ProjectChip } from '../features/projects/ProjectSwitcher';
import { announceAppReady } from '../services/appReady';
import { FOCUS_SEARCH_EVENT } from './searchFocus';
import { getLlmSettings, subscribeLlmSettings } from '../services/settings';
import type { LlmSettings } from '../services/contracts';
import {
  effectiveModelLabel,
  providerLabelForId,
  topbarStatusLabel,
} from '../features/reader/briefAckModel';

type Theme = 'dark' | 'light';

const THEME_KEY = 'researchSpace.theme';

interface NavItem {
  to: string;
  label: string;
  icon: (props: IconProps) => JSX.Element;
  end?: boolean;
}

const NAV: NavItem[] = [
  { to: '/', label: 'Library', icon: LibraryIcon, end: true },
  { to: '/reader', label: 'Reader', icon: ReaderIcon },
  { to: '/board', label: 'Board', icon: BoardIcon },
  { to: '/notes', label: 'Notes', icon: NotesIcon },
  { to: '/search', label: 'Search', icon: SearchIcon },
  { to: '/settings', label: 'Settings', icon: SettingsIcon },
];

function readTheme(): Theme {
  try {
    return window.localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/** One animation frame, so the route's paint lands before the window appears. */
function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function Shell() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [query, setQuery] = useState('');
  const [llmSettings, setLlmSettings] = useState<LlmSettings | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    let active = true;
    const apply = (settings: LlmSettings): void => {
      if (active) setLlmSettings(settings);
    };
    getLlmSettings().then(apply, () => {
      // An unreadable setting keeps the chip on the mock default it started with.
    });
    const unsubscribe = subscribeLlmSettings(apply);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Storage is optional; the theme still applies for this session.
    }
  }, [theme]);

  /** The one place that moves focus to the shell's search box. */
  const focusSearch = useCallback((): void => {
    searchRef.current?.focus();
  }, []);

  // Ctrl+K and the reader's `/` both land here; the reader only asks for the
  // focus through `FOCUS_SEARCH_EVENT`, so the logic is not copied.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        focusSearch();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(FOCUS_SEARCH_EVENT, focusSearch);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(FOCUS_SEARCH_EVENT, focusSearch);
    };
  }, [focusSearch]);

  // The shell commits before the lazy route chunk resolves, so hold the splash
  // until `.content` has painted real content, then hand over to Rust. The
  // timeout releases the splash anyway so a broken screen is never covered.
  useEffect(() => {
    let cancelled = false;

    const gate = async (): Promise<void> => {
      // Resolves false on timeout or when the shell unmounts; the gate stops.
      await waitForFirstContent(document.querySelector('.content'));
      // Two frames: let the browser paint the route before the window appears.
      await nextAnimationFrame();
      await nextAnimationFrame();
      if (cancelled) return;
      document.documentElement.dataset.appReady = 'true';
      void announceAppReady();
    };

    void gate();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const section = NAV.find((item) =>
      item.to === '/' ? location.pathname === '/' : location.pathname.startsWith(item.to),
    );
    document.title = section === undefined ? 'researchSpace' : `${section.label} — researchSpace`;
  }, [location.pathname]);

  const submitSearch = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = query.trim();
    navigate(trimmed.length > 0 ? `/search?q=${encodeURIComponent(trimmed)}` : '/search');
  };

  const providerId = llmSettings?.provider ?? 'mock';
  const model = llmSettings?.model ?? '';
  const status = topbarStatusLabel(providerId, model);
  const statusTitle = `${providerLabelForId(providerId)} — ${effectiveModelLabel(
    providerId,
    model,
  )}`;

  return (
    <div className="app">
      <aside className="rail" aria-label="Primary">
        <div className="rail__brand" aria-hidden="true">
          rS
        </div>
        <nav className="rail__nav">
          {NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  isActive ? 'rail__link rail__link--active' : 'rail__link'
                }
                title={item.label}
                aria-label={item.label}
              >
                <Icon size={19} />
                <span className="rail__label">{item.label}</span>
              </NavLink>
            );
          })}
        </nav>
        <div className="rail__bottom">
          <button
            type="button"
            className="rail__link"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            {theme === 'dark' ? <SunIcon size={18} /> : <MoonIcon size={18} />}
            <span className="rail__label">Theme</span>
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar__name">
            researchSpace <span>alpha</span>
          </div>

          <form className="topbar__search" role="search" onSubmit={submitSearch}>
            <span className="searchbox__icon">
              <SearchIcon size={15} />
            </span>
            <input
              ref={searchRef}
              className="searchbox__input"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search papers, claims and notes"
              aria-label="Search papers, claims and notes"
            />
            <span className="searchbox__hint" aria-hidden="true">
              Ctrl K
            </span>
          </form>

          <div className="topbar__right">
            <ProjectChip />
            <span className="topbar__status" title={statusTitle}>
              <span className="dot" aria-hidden="true" />
              {status.text}
            </span>
          </div>
        </header>

        <main className="content">
          <AppRoutes />
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <HashRouter>
      <RoutedApp />
    </HashRouter>
  );
}

/**
 * Chooses the splash or the shell by route. The splash window loads
 * `#/splash`; it must not render the rail, topbar, or readiness handover, which
 * belong to the hidden main window.
 */
function RoutedApp(): JSX.Element {
  const location = useLocation();
  if (location.pathname === '/splash') return <SplashPage />;
  return <Shell />;
}
