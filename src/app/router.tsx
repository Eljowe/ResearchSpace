import { lazy, Suspense, type JSX } from 'react';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import SplashPage from '../features/splash/SplashPage';

// Pages load on demand: the splash window must paint before the full app graph
// (pdf.js, the board, the citation engine) is fetched and transformed.
const BoardPage = lazy(() => import('../features/board/BoardPage'));
const LibraryPage = lazy(() => import('../features/library/LibraryPage'));
const NotesPage = lazy(() => import('../features/notes/NotesPage'));
const ReaderPage = lazy(() => import('../features/reader/ReaderPage'));
const SearchPage = lazy(() => import('../features/search/SearchPage'));
const SettingsPage = lazy(() => import('../features/settings/SettingsPage'));

/** Quiet placeholder while a route chunk loads; it must not shift the layout much. */
function RouteLoading(): JSX.Element {
  return (
    <p
      className="field__hint"
      role="status"
      aria-live="polite"
      aria-busy="true"
      style={{ paddingTop: 24, textAlign: 'center' }}
    >
      Loading…
    </p>
  );
}

/**
 * The catch-all: an unknown address names the path it was given and offers one
 * way back, rather than rendering the library under the library's title.
 */
function NotFoundPage(): JSX.Element {
  const { pathname } = useLocation();
  return (
    <section
      aria-labelledby="not-found-title"
      style={{ display: 'grid', gap: 10, maxWidth: 560, padding: '40px 8px' }}
    >
      <h1 id="not-found-title" style={{ margin: 0, fontSize: 22 }}>
        Page not found
      </h1>
      <p className="field__hint" style={{ margin: 0 }}>
        Nothing in researchSpace is at <code className="mono">{pathname}</code>. The link may be out
        of date, or the page was renamed.
      </p>
      <Link className="btn btn--primary" to="/" style={{ justifySelf: 'start' }}>
        Go to Library
      </Link>
    </section>
  );
}

/**
 * Dev-only crash probe: throws during render so the shell's error boundary can
 * be exercised by an e2e spec. It is not part of the route table in a production
 * build, so a user can never reach it.
 */
function RouteCrashProbe(): JSX.Element {
  throw new Error('Route crash probe (development only)');
}

/** Route table, kept separate from the app shell. */
export function AppRoutes(): JSX.Element {
  return (
    <Suspense fallback={<RouteLoading />}>
      <Routes>
        {import.meta.env.DEV ? <Route path="/__route-error" element={<RouteCrashProbe />} /> : null}
        <Route path="/" element={<LibraryPage />} />
        {/* Older deep links and the docs used `/library`; keep them landing on
            the same surface instead of the catch-all. `/` stays canonical. */}
        <Route path="/library" element={<LibraryPage />} />
        <Route path="/reader" element={<ReaderPage />} />
        <Route path="/reader/:sourceId" element={<ReaderPage />} />
        <Route path="/board" element={<BoardPage />} />
        <Route path="/notes" element={<NotesPage />} />
        <Route path="/search" element={<SearchPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/splash" element={<SplashPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}
