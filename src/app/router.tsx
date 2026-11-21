import type { JSX } from 'react';
import { Route, Routes } from 'react-router-dom';
import BoardPage from '../features/board/BoardPage';
import LibraryPage from '../features/library/LibraryPage';
import NotesPage from '../features/notes/NotesPage';
import ReaderPage from '../features/reader/ReaderPage';
import SearchPage from '../features/search/SearchPage';
import SettingsPage from '../features/settings/SettingsPage';
import SplashPage from '../features/splash/SplashPage';

/** Route table, kept separate from the app shell. */
export function AppRoutes(): JSX.Element {
  return (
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
  );
}
