import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AddToPlaylistProvider } from './components/playlist/AddToPlaylistProvider';
import { PlaylistDrawerProvider } from './components/playlist/PlaylistDrawerProvider';
import { Layout } from './components/layout/Layout';
import { BootSplash } from './components/layout/BootSplash';
import { useTheme } from './hooks/ui/useTheme';
import { useUiScale } from './hooks/ui/useUiScale';
import { useZoomWheel } from './hooks/ui/useZoomWheel';
import { useKeyboard } from './hooks/ui/useKeyboard';
import { useProxySync } from './hooks/app/useProxySync';
import { useAuthSync } from './hooks/app/useAuthSync';
import { useServerProfileSync } from './hooks/app/useServerProfileSync';
import { useLibrarySync } from './hooks/app/useLibrarySync';
import { useLibraryPersistence } from './hooks/app/useLibraryPersistence';
import { useContextMenuPrevent } from './hooks/app/useContextMenuPrevent';
import { useVolumeRestore } from './hooks/app/useVolumeRestore';
import { useTrackCacheEvents } from './hooks/app/useTrackCacheEvents';
import { useAudioOutput } from './hooks/app/useAudioOutput';
import { useAudioSettings } from './hooks/app/useAudioSettings';
import { useAudioTransition } from './hooks/app/useAudioTransition';
import { ContextMenuProvider } from './components/ui/ContextMenuProvider';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import HomePage from './pages/HomePage';
import SearchPage from './pages/SearchPage';
import LibraryPage from './pages/LibraryPage';
import LibraryPlaylistPage from './pages/LibraryPlaylistPage';
import StatsPage from './pages/StatsPage';
import FeedPage from './pages/FeedPage';
import PlayerPage from './pages/PlayerPage';
import SettingsPage from './pages/SettingsPage';
import ArtistPage from './pages/ArtistPage';
import { useGlobalBinds } from './hooks/app/useGlobalBinds';
import { usePerfFlags } from './hooks/app/usePerfFlags';
import { useDiscordPresence } from './hooks/app/useDiscordPresence';
import { useScrobbling } from './hooks/app/useScrobbling';
import { useAppearance } from './hooks/app/useAppearance';
import { errorCode } from './lib/api/client';

// 4xx и 429 повтором не лечатся: частые ошибки не должны удваивать запросы
function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  const code = errorCode(error) ?? '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const text = `${code} ${message}`.toLowerCase();
  if (
    /429|rate.?limit|слишком много запросов|unauthorized|forbidden|сессия истекла|ссылка протухла|не найдено|not found|\b4\d\d\b/.test(
      text
    )
  ) {
    return false;
  }
  return true;
}

// кэш страниц на react query: свой gc, дедуп запросов и устаревание вместо ручных лимитов
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000,
      gcTime: 10 * 60 * 1000,
      retry: shouldRetryQuery,
      refetchOnWindowFocus: false,
    },
  },
});

function AppContent() {  useTheme();
  useAppearance();
  useUiScale();
  useZoomWheel();
  usePerfFlags();
  useDiscordPresence();
  useScrobbling();
  useKeyboard();
  useContextMenuPrevent();
  useVolumeRestore();
  useAudioOutput();
  useAudioSettings();
  useAudioTransition();
  useTrackCacheEvents();
  useProxySync();
  useAuthSync();
  useServerProfileSync();
  useLibrarySync();
  useLibraryPersistence();
  useGlobalBinds();

  return (
    <>
      <Layout>
        <ErrorBoundary scope="page">
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/library" element={<LibraryPage />} />
            <Route path="/library/:playlistId" element={<LibraryPlaylistPage />} />
            <Route path="/player" element={<PlayerPage />} />
            <Route path="/artist/:id" element={<ArtistPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/stats" element={<StatsPage />} />
            <Route path="/feed" element={<FeedPage />} />
          </Routes>
        </ErrorBoundary>
      </Layout>
      <BootSplash />
    </>
  );
}

function App() {
  return (
    <BrowserRouter>
      <QueryClientProvider client={queryClient}>
        <ContextMenuProvider>
          <AddToPlaylistProvider>
            <PlaylistDrawerProvider>
              <AppContent />
            </PlaylistDrawerProvider>
          </AddToPlaylistProvider>
        </ContextMenuProvider>
      </QueryClientProvider>
    </BrowserRouter>
  );
}
export default App;