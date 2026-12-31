import React from 'react';
import ReactDOM from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import './index.css';
import { applyCachedThemeVars } from './lib/appearance/apply';

// тема мини-окна приходит событиями из главного, здесь только кеш до первого кадра
applyCachedThemeVars();

const rootElement = document.getElementById('root') as HTMLElement;
const appWindow = getCurrentWindow();
const isMiniWindow = appWindow.label === 'mini';

if (isMiniWindow) {
  // мини-окно без стора, роутера и api: все данные и команды идут событиями в главное
  document.documentElement.classList.add('mini-window');
  void import('./components/player/MiniWindow').then(({ MiniWindow }) => {
    ReactDOM.createRoot(rootElement).render(
      <React.StrictMode>
        <ErrorBoundary scope="app">
          <MiniWindow />
        </ErrorBoundary>
      </React.StrictMode>
    );
  });
} else {
  // статический сплэш из index.html уже виден: показываем окно до загрузки основного бандла
  void appWindow.show().catch(() => {});
  // стор и его хуки грузим только в главном окне, чтобы не создавать второй стор в мини
  void Promise.all([
    import('./App'),
    import('./lib/api'),
    import('./lib/perfFlags'),
    import('./hooks/ui/useUiScale'),
    import('./lib/listeningJournal'),
  ]).then(([appModule, apiModule, perfModule, scaleModule, journalModule]) => {
    perfModule.applyCachedPerfFlags();
    scaleModule.applyCachedUiScale();
    journalModule.installListeningJournal();

    window.addEventListener('beforeunload', () => {
      apiModule.api.stopAudio();
    });

    if (import.meta.env.DEV) {
      void import('./dev/probe');
    }

    ReactDOM.createRoot(rootElement).render(
      <React.StrictMode>
        <ErrorBoundary scope="app">
          <appModule.default />
        </ErrorBoundary>
      </React.StrictMode>
    );
  });
}
