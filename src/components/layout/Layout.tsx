import { ReactNode, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { TitleBar } from './TitleBar';
import { PlayerBar } from '../player/PlayerBar';
import { QueueDrawer } from '../player/QueueDrawer';
import { CoverBackground } from './CoverBackground';
import { ToastHost } from '../ui/Toast';
import { TrackNoteModal } from '../track/TrackNoteModal';
import { TooltipHost } from '../ui/Tooltip';
import { usePotatoMode } from '@hooks/app/usePotatoMode';
import { useKeepAwake } from '@hooks/app/useKeepAwake';
import { useTray } from '@hooks/app/useTray';
import { useMiniPlayer } from '@hooks/app/useMiniPlayer';
import { useSleepTimer } from '@hooks/player/useSleepTimer';
import { useProxyReady } from '@hooks/app/useProxySync';
import { useSmtc } from '@hooks/app/useSmtc';
import { prefetchCover } from '@lib/prefetchNext';
import { useStore } from '@store/store';
import { useQueueDrawer } from '@store/queueDrawer';
import { useScrollFade } from '@hooks/ui/useScrollFade';

interface LayoutProps {
  children: ReactNode;
}

export function Layout({ children }: LayoutProps) {
  usePotatoMode();
  useKeepAwake();
  useSleepTimer();
  useTray();
  useMiniPlayer();
  useSmtc();
  const proxyReady = useProxyReady();
  const navigate = useNavigate();
  const location = useLocation();
  const currentTrack = useStore((s) => s.player.currentTrack);
  const noiseOn = useStore((s) => s.perf.noise);
  const layout = useStore((s) => s.appearance.layout);
  const titleBarMode = useStore((s) => s.appearance.layout.titleBar);
  const background = useStore((s) => s.appearance.background);
  const motion = useStore((s) => s.appearance.motion);
  // открытая очередь поджимает страницу, а не накрывает ее: так панель живет
  // в раскладке и едет вместе с областью при раскрытии рельса
  const queueOpen = useQueueDrawer((s) => s.open);

  const layoutRef = useRef<HTMLDivElement | null>(null);
  useScrollFade(layoutRef, location.pathname);

  const isPlayerPage = location.pathname === '/player';
  // на странице плейлиста шапка сама тянет окно, а кнопки внутри нее остаются кликабельными
  const isPlaylistPage = location.pathname.startsWith('/library/');
  const hasTrack = !!currentTrack;
  const shouldShow = !isPlayerPage && hasTrack;

  const [playerBarMounted, setPlayerBarMounted] = useState(shouldShow);
  const [playerBarExiting, setPlayerBarExiting] = useState(false);

  useEffect(() => {
    if (shouldShow) {
      setPlayerBarMounted(true);
      setPlayerBarExiting(false);
      return;
    }
    if (!playerBarMounted) return;
    setPlayerBarExiting(true);
    const t = setTimeout(() => {
      setPlayerBarMounted(false);
      setPlayerBarExiting(false);
    }, 200);
    return () => clearTimeout(t);
  }, [shouldShow, playerBarMounted]);

  // обложку играющего трека греем сразу в дисковый кэш: страница плеера тогда
  // берёт локальный файл, без сети и без перебора запасных вариантов
  useEffect(() => {
    if (!proxyReady) return;
    const track = useStore.getState().player.currentTrack;
    if (track) prefetchCover(track);
  }, [currentTrack?.id, proxyReady]);

  const horizontalNav = layout.nav === 'top';
  // чистый фон без картинки: панели сплошные, полупрозрачность тут только мутит вид
  const cleanBg = background.mode === 'none';

  const pageTransition =
    motion.pageTransition === 'none'
      ? 'page-enter-none'
      : motion.pageTransition === 'slide'
        ? 'page-enter-slide'
        : 'page-enter-fade';

  // сила размытия уходит переменной, сам фильтр включает класс panel-blur:
  // так его гасят быстрый режим и экономия, как в riff
  const playerBlurStyle = {
    ['--panel-blur' as string]: `${background.elementBlur}px`,
  } as CSSProperties;
  const panelBlurStyle = {
    ['--panel-blur' as string]: `${background.elementBlur}px`,
  } as CSSProperties;

  // полоса плеера живет отдельной карточкой под рабочей областью, зазор держит mt-2.
  // высоту схлопывает grid, чтобы кромка рабочей области ехала вместе с полосой
  const playerNode = playerBarMounted ? (
    <div
      className={`grid flex-shrink-0 transition-[grid-template-rows] duration-200 ease-out ${
        playerBarExiting ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]'
      }`}
    >
      <div className="overflow-hidden">
        <div
          style={playerBlurStyle}
          className={`relative z-20 mt-2 overflow-hidden rounded-2xl ${
            cleanBg ? 'bg-bg-secondary' : 'bg-bg-primary/70'
          } ${
            background.mode !== 'none' && background.elementBlur > 0
              ? 'panel-blur'
              : ''
          } ${playerBarExiting ? 'playerbar-exit' : 'playerbar-enter'}`}
        >
          <PlayerBar />
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div
      ref={layoutRef}
      className={`relative flex h-full flex-col bg-bg-primary p-2 ${noiseOn ? 'noise-overlay' : ''}`}
    >
      <CoverBackground />
      <ToastHost />
      <TooltipHost />

      <div
        className={`relative z-10 flex min-h-0 flex-1 ${
          horizontalNav ? 'flex-col' : 'flex-row'
        }`}
      >
        {/* зазор до области держит сам рельс: у скрытого он нулевой и контент не сдвигается */}
        <div className="relative flex-shrink-0">
          <Sidebar currentPath={location.pathname} onNavigate={navigate} />
        </div>

        <div className="relative flex min-w-0 flex-1 flex-col">
          {/* очередь идет от самой верхней кромки: заголовок и рабочая область
              поджимаются под нее, скругления карточки выходят наружу */}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              className={`flex min-h-0 flex-1 flex-col transition-[margin] duration-200 ease-out ${
                queueOpen && !isPlayerPage ? 'mr-[clamp(260px,30vw,360px)]' : ''
              }`}
            >
              {/* оба режима смонтированы: при смене один плавно уходит, другой приходит */}
              <TitleBar mode="normal" active={titleBarMode === 'normal'} />

              <div
                className={`relative flex min-h-0 flex-1 flex-col rounded-2xl ${
                  cleanBg ? 'bg-bg-secondary' : 'bg-bg-secondary/30'
                } ${
                  isPlayerPage && !playerBarMounted && !playerBarExiting ? '' : 'overflow-hidden'
                }`}
              >
                {/* рабочая область: размытие живет своим слоем и полосу плеера не накрывает */}
                <div className="relative min-h-0 flex-1">
                  <div
                    aria-hidden
                    className={`pointer-events-none absolute inset-0 rounded-2xl ${
                      background.mode !== 'none' && background.elementBlur > 0
                        ? 'panel-blur'
                        : ''
                    }`}
                    style={panelBlurStyle}
                  />

                  <main
                    key={location.pathname}
                    className={`absolute inset-0 flex flex-col px-4 pt-4 scrollbar-hidden ${pageTransition} ${
                      isPlayerPage ? 'overflow-visible' : 'overflow-hidden'
                    }`}
                  >
                    {children}
                  </main>
                </div>

                <TitleBar mode="hidden" active={titleBarMode === 'hidden'} />

                {/* полоска сверху рабочей области: за неё тянется окно, правый угол отдан кнопкам.
                    в обычном заголовке тянуть нечего, там полоса сама тянет окно */}
                {titleBarMode === 'hidden' && (
                  <div
                    data-tauri-drag-region
                    aria-hidden
                    className={`absolute left-0 right-24 top-0 z-40 h-12 ${
                      isPlaylistPage ? 'pointer-events-none' : ''
                    }`}
                  />
                )}
              </div>
            </div>

            <QueueDrawer />
          </div>

          {playerNode}
          <TrackNoteModal />
        </div>
      </div>
    </div>
  );
}
