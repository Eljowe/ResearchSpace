import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import { HashRouter, NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  BoardIcon,
  LibraryIcon,
  MoonIcon,
  NotesIcon,
  PanelLeftIcon,
  ReaderIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  type IconProps,
} from '../components/Icons';
import { AppRoutes } from './router';
import { RouteErrorBoundary } from './RouteErrorBoundary';
import { waitForFirstContent } from './firstPaint';
import { applyRailState, readRailCollapsed, writeRailCollapsed } from './railCollapse';
import { documentTitleFor, useDocumentTitle } from './documentTitle';
import { useShellMode } from './useShellMode';
import SplashPage from '../features/splash/SplashPage';
import { ProjectChip } from '../features/projects/ProjectSwitcher';
import { ModelSwitcher } from '../features/settings/ModelSwitcher';
import { dialogStack } from '../features/library/modalStack';
import { announceAppReady } from '../services/appReady';
import { applyAppZoom, readAppZoom, writeAppZoom } from '../services/appZoom';
import { FOCUS_SEARCH_EVENT } from './searchFocus';
import { getLlmSettings, subscribeLlmSettings } from '../services/settings';
import { installWindowCloseFlush } from '../services/pendingSaves';
import { errorLike, type ErrorLike } from '../lib/errors';
import {
  APP_ZOOM_DEFAULT,
  APP_ZOOM_MAX,
  APP_ZOOM_MIN,
  formatAppZoom,
  stepAppZoom,
  zoomActionForKey,
} from '../lib/layout/appZoom';
import type { LlmSettings } from '../services/contracts';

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
  const [appZoom, setAppZoom] = useState<number>(readAppZoom);
  const [railCollapsed, setRailCollapsed] = useState(readRailCollapsed);
  const [query, setQuery] = useState('');
  const [llmSettings, setLlmSettings] = useState<LlmSettings | null>(null);
  const [llmSettingsError, setLlmSettingsError] = useState<ErrorLike | null>(null);
  const [llmSettingsToken, setLlmSettingsToken] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const railToggleRef = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const location = useLocation();

  // Mirrors the width mode onto <html data-shell>; the CSS for the rail and
  // topbar keys off it, and a resize re-renders the shell.
  useShellMode();

  // The rail's collapse lives on <html data-rail> for the CSS, in storage for
  // the next launch, and in this state for the toggle. A layout effect keeps
  // the attribute in step before paint; if focus was inside the rail, it moves
  // to the toggle rather than falling into a hidden subtree.
  useLayoutEffect(() => {
    applyRailState(railCollapsed);
    writeRailCollapsed(railCollapsed);
    if (railCollapsed && railRef.current?.contains(document.activeElement)) {
      railToggleRef.current?.focus();
    }
  }, [railCollapsed]);

  useEffect(() => {
    let active = true;
    const apply = (settings: LlmSettings): void => {
      if (!active) return;
      setLlmSettings(settings);
      setLlmSettingsError(null);
    };
    setLlmSettingsError(null);
    getLlmSettings().then(apply, (caught: unknown) => {
      // The pill must not say "Checking models…" forever: the menu turns this
      // into a "Models unavailable" state with its own retry.
      if (active) setLlmSettingsError(errorLike(caught));
    });
    const unsubscribe = subscribeLlmSettings(apply);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [llmSettingsToken]);

  // Debounced editors register themselves with `pendingSaves`; this hook is the
  // one place that flushes them when the window closes or the page unloads.
  // It lives on the shell, so the splash window never installs it.
  useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    installWindowCloseFlush().then(
      (uninstall) => {
        if (cancelled) uninstall();
        else dispose = uninstall;
      },
      () => {
        // A window API that cannot be reached leaves closing to the OS.
      },
    );
    return () => {
      cancelled = true;
      dispose?.();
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

  useEffect(() => {
    writeAppZoom(appZoom);
    void applyAppZoom(appZoom);
  }, [appZoom]);

  /** The one place that moves focus to the shell's search box. */
  const focusSearch = useCallback((): void => {
    searchRef.current?.focus();
  }, []);

  // Ctrl+K and the reader's `/` both land here; the reader only asks for the
  // focus through `FOCUS_SEARCH_EVENT`, so the logic is not copied. A dialog
  // owns the keyboard while it is open: importing a file and pressing Ctrl+K
  // must not unmount the dialog (which cancels its queue) to focus a search box
  // behind it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const zoomAction = zoomActionForKey(event);
      if (zoomAction !== null) {
        event.preventDefault();
        setAppZoom((current) =>
          zoomAction === 'reset' ? APP_ZOOM_DEFAULT : stepAppZoom(current, zoomAction),
        );
        return;
      }
      if (dialogStack.size() > 0) return;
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

  // The title follows the surface; a route with no name keeps the base title.
  // The reader and notes pass their open document's name here in a later pass.
  useDocumentTitle(documentTitleFor({ pathname: location.pathname, search: location.search }));

  const submitSearch = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = query.trim();
    navigate(trimmed.length > 0 ? `/search?q=${encodeURIComponent(trimmed)}` : '/search');
  };

  return (
    <div className="app">
      <aside className="rail" id="app-rail" ref={railRef} aria-label="Primary">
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
          <div className="rail__zoom" role="group" aria-label="Application zoom">
            <button
              type="button"
              className="rail__zoom-btn"
              onClick={() => setAppZoom((current) => stepAppZoom(current, 'out'))}
              disabled={appZoom <= APP_ZOOM_MIN}
              title={`Zoom out (${formatAppZoom(appZoom)}, Ctrl+-)`}
              aria-label={`Zoom out, currently ${formatAppZoom(appZoom)}`}
            >
              −
            </button>
            <button
              type="button"
              className="rail__zoom-value"
              onClick={() => setAppZoom(APP_ZOOM_DEFAULT)}
              disabled={appZoom === APP_ZOOM_DEFAULT}
              title="Reset zoom to 100% (Ctrl+0)"
              aria-label={`Reset zoom to 100%, currently ${formatAppZoom(appZoom)}`}
            >
              {formatAppZoom(appZoom)}
            </button>
            <button
              type="button"
              className="rail__zoom-btn"
              onClick={() => setAppZoom((current) => stepAppZoom(current, 'in'))}
              disabled={appZoom >= APP_ZOOM_MAX}
              title={`Zoom in (${formatAppZoom(appZoom)}, Ctrl++)`}
              aria-label={`Zoom in, currently ${formatAppZoom(appZoom)}`}
            >
              +
            </button>
          </div>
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
          <button
            ref={railToggleRef}
            type="button"
            className="topbar__rail-toggle"
            onClick={() => setRailCollapsed((collapsed) => !collapsed)}
            aria-controls="app-rail"
            aria-expanded={!railCollapsed}
            title={railCollapsed ? 'Show navigation' : 'Hide navigation'}
            aria-label={railCollapsed ? 'Show navigation' : 'Hide navigation'}
          >
            <PanelLeftIcon size={18} />
          </button>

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
            <ModelSwitcher
              settings={llmSettings}
              settingsError={llmSettingsError}
              onRetrySettings={() => setLlmSettingsToken((token) => token + 1)}
            />
          </div>
        </header>

        <main className="content">
          {/* The boundary stays inside the shell, so a failed route never takes
              the rail, top bar or search box down with it. Keying it by path
              clears the failed state as soon as the user navigates away; a
              query change (such as the Settings tab) is not a navigation and
              must not remount a screen with unsaved edits. */}
          <RouteErrorBoundary key={location.pathname}>
            <AppRoutes />
          </RouteErrorBoundary>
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
