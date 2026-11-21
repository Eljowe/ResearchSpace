import { lazy, Suspense, type JSX } from 'react';
import { Route, Routes } from 'react-router-dom';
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

/** Route table, kept separate from the app shell. */
export function AppRoutes(): JSX.Element {
  return (
    <Suspense fallback={<RouteLoading />}>
      <Routes>
        <Route path="/" element={<LibraryPage />} />
        <Route path="/reader" element={<ReaderPage />} />
        <Route path="/reader/:sourceId" element={<ReaderPage />} />
        <Route path="/board" element={<BoardPage />} />
        <Route path="/notes" element={<NotesPage />} />
        <Route path="/search" element={<SearchPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/splash" element={<SplashPage />} />
        <Route path="*" element={<LibraryPage />} />
      </Routes>
    </Suspense>
  );
}
