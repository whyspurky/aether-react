import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useStore } from '@store/store';
import { useQueueDrawer } from '@store/queueDrawer';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { EmptyState } from '@components/ui/EmptyState';
import { formatSec } from '@lib/format';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { useHoverPrefetch } from '@hooks/ui/useHoverPrefetch';
import type { Track } from '@store/types';

// высота строки: по ней же считаются сдвиги при перетаскивании
const ROW_H = 52;
const SECTION_H = 40;
const DIVIDER_H = 14;
const PAGE = 60;
const REMOVE_MS = 180;
const DRAG_START_PX = 4;
const OVERSCAN_ROWS = 8;
const DEFAULT_VIEWPORT_H = 800;

const coverOf = (track: Track) =>
  track.artwork_url || track.user?.avatar_url || null;

// очередь с любой страницы: правая панель поверх рабочей области
export function QueueDrawer() {
  const open = useQueueDrawer((s) => s.open);
  const close = useQueueDrawer((s) => s.close);
  const tracks = useStore((s) => s.queue.tracks);
  const currentIndex = useStore((s) => s.queue.currentIndex);
  const currentTrack = useStore((s) => s.player.currentTrack);
  // фон с обложкой или картинкой: у очереди нет своей поверхности, она лежит
  // прямо на фоне приложения. на простом цвете фон сплошной
  const transparent = usePanelsTransparent();
  const shuffle = useStore((s) => s.player.shuffle);
  const repeat = useStore((s) => s.player.repeat);
  const setShuffle = useStore((s) => s.setShuffle);
  const setRepeat = useStore((s) => s.setRepeat);
  const playTrack = useStore((s) => s.playTrack);
  const removeFromQueue = useStore((s) => s.removeFromQueue);
  const reorderQueue = useStore((s) => s.reorderQueue);
  const clearQueue = useStore((s) => s.clearQueue);
  const { onHover, cancel: cancelHover } = useHoverPrefetch();

  const asideRef = useRef<HTMLElement | null>(null);
  const location = useLocation();
  // на странице плеера очередь не рисуется, но состояние остается
  const hidden = location.pathname === '/player';
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  const [dragSession, setDragSession] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  const dragRef = useRef<{ index: number; startY: number; active: boolean } | null>(null);
  const dragStateRef = useRef<typeof drag>(null);
  dragStateRef.current = drag;
  const suppressClickRef = useRef(false);

  const scrollToCurrent = (smooth: boolean) => {
    const el = scrollRef.current;
    if (!el || currentIndex < 0) return;
    // полоса-разделитель встает под верхнюю кромку и принимает тень на себя
    const top = Math.max(0, currentIndex * ROW_H + (currentIndex > 0 ? SECTION_H : 0));
    if (smooth) el.scrollTo({ top, behavior: 'smooth' });
    else el.scrollTop = top;
  };

  // открытие и возврат со страницы плеера: сразу к играющему треку, без прокрутки сверху
  useLayoutEffect(() => {
    if (!open || hidden) return;
    setLimit(Math.max(PAGE, Math.ceil((currentIndex + 30) / PAGE) * PAGE));
    scrollToCurrent(false);
    if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop);
  }, [open, hidden]);

  useLayoutEffect(() => {
    if (!open || hidden) return;
    const el = scrollRef.current;
    if (!el) return;
    const sync = () => setViewportH(el.clientHeight);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, hidden]);

  // смена трека: подводим полосу к новому текущему
  const anchorRef = useRef<string>('');
  useEffect(() => {
    if (!open) return;
    const key = `${currentTrack?.id ?? ''}:${currentIndex}`;
    if (anchorRef.current === key) return;
    anchorRef.current = key;
    scrollToCurrent(true);
  }, [currentTrack?.id, currentIndex, open]);

  // перетаскивание строк: слушатели живут только во время жеста,
  // раскладка обновляется не чаще кадра
  useEffect(() => {
    if (!dragSession) return;
    let raf: number | null = null;
    let pendingY: number | null = null;

    const flush = () => {
      raf = null;
      const d = dragRef.current;
      if (!d || pendingY === null) return;
      const dy = pendingY - d.startY;
      const firstMovable = Math.max(0, currentIndex + 1);
      const to = Math.max(
        firstMovable,
        Math.min(tracks.length - 1, d.index + Math.round(dy / ROW_H))
      );
      const next = { from: d.index, to, dy };
      dragStateRef.current = next;
      setDrag(next);
    };
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dy = e.clientY - d.startY;
      if (!d.active && Math.abs(dy) < DRAG_START_PX) return;
      d.active = true;
      pendingY = e.clientY;
      if (raf === null) raf = requestAnimationFrame(flush);
    };
    const onUp = () => {
      if (raf !== null) {
        cancelAnimationFrame(raf);
        raf = null;
        flush();
      }
      pendingY = null;
      const d = dragRef.current;
      const state = dragStateRef.current;
      dragRef.current = null;
      dragStateRef.current = null;
      setDrag(null);
      setDragSession(0);
      if (!d) return;
      if (d.active) suppressClickRef.current = true;
      if (state && state.from !== state.to) reorderQueue(state.from, state.to);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [dragSession, tracks.length, reorderQueue, currentIndex]);

  if (!open || hidden) return null;

  const shown = tracks.slice(
    0,
    Math.max(limit, currentIndex >= 0 ? currentIndex + 30 : 0)
  );

  const handleRowClick = (track: Track, index: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    void playTrack(track, tracks, index);
  };

  const handleRemove = (track: Track) => {
    setRemovingId(track.id);
    window.setTimeout(() => {
      setRemovingId((id) => (id === track.id ? null : id));
      removeFromQueue(track.id);
    }, REMOVE_MS);
  };

  const cycleRepeat = () => {
    const modes = ['none', 'all', 'one'] as const;
    setRepeat(modes[(modes.indexOf(repeat) + 1) % 3]);
  };

  const headers: { key: string; label: string; top: number }[] = [];
  const rowTops: number[] = [];
  let totalHeight = 0;
  if (currentIndex > 0) {
    headers.push({ key: 'past', label: 'ранее в очереди', top: totalHeight });
    totalHeight += SECTION_H;
  }
  for (let i = 0; i < shown.length; i++) {
    if (currentIndex > 0 && i === currentIndex) {
      headers.push({ key: 'before-current', label: '', top: totalHeight });
      totalHeight += DIVIDER_H;
    } else if (currentIndex >= 0 && i === currentIndex + 1) {
      headers.push({ key: 'next', label: '', top: totalHeight });
      totalHeight += DIVIDER_H;
    }
    rowTops[i] = totalHeight;
    totalHeight += ROW_H;
  }

  // в DOM живёт только окно видимых строк с запасом, высоту держит общий контейнер
  const viewHeight = viewportH || DEFAULT_VIEWPORT_H;
  const overscan = OVERSCAN_ROWS * ROW_H;
  const fromY = scrollTop - overscan;
  const toY = scrollTop + viewHeight + overscan;
  let firstVisible = 0;
  while (firstVisible < shown.length && rowTops[firstVisible] + ROW_H < fromY) {
    firstVisible += 1;
  }
  let lastVisible = firstVisible;
  while (lastVisible < shown.length && rowTops[lastVisible] < toY) {
    lastVisible += 1;
  }
  const visibleRows = shown.slice(firstVisible, lastVisible);

  const offsetFor = (index: number) => {
    let y = rowTops[index] ?? index * ROW_H;
    if (drag) {
      if (index === drag.from) y += drag.dy;
      else if (drag.from < drag.to && index > drag.from && index <= drag.to) y -= ROW_H;
      else if (drag.from > drag.to && index >= drag.to && index < drag.from) y += ROW_H;
    }
    return y;
  };

  return (
    <aside
      ref={asideRef}
      aria-label="очередь"
      data-queue-panel
      className={`absolute inset-y-0 right-0 z-[60] flex w-[clamp(260px,30vw,360px)] flex-col animate-queue-slide-in ${
        transparent ? 'bg-transparent' : 'bg-bg-primary'
      }`}
    >
      {/* шапка тянет окно: тянуть можно все, кроме самих кнопок */}
      <div
        data-tauri-drag-region
        className="flex shrink-0 items-center gap-2 px-3 pb-2 pt-3"
      >
        <div
          data-tauri-drag-region
          className="pointer-events-none flex min-w-0 flex-1 flex-col"
        >
          <h2 className="truncate text-[15px] font-semibold leading-tight text-text-primary">
            очередь
          </h2>
          <span className="truncate text-[11px] leading-tight text-text-tertiary">
            {tracks.length} треков
          </span>
        </div>

        <div className="flex h-8 shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => setShuffle(!shuffle)}
            aria-label="перемешать"
            aria-pressed={shuffle}
            data-tooltip="перемешать"
            data-tooltip-side="bottom"
            className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors duration-150 ${
              shuffle
                ? 'text-[var(--accent-primary)]'
                : 'text-text-tertiary hover:text-text-primary'
            }`}
          >
            <Icon name="shuffle" size={16} />
          </button>
          <button
            type="button"
            onClick={cycleRepeat}
            aria-label="повтор"
            data-tooltip="повтор"
            data-tooltip-side="bottom"
            className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors duration-150 ${
              repeat !== 'none'
                ? 'text-text-secondary'
                : 'text-text-tertiary hover:text-text-primary'
            }`}
          >
            <Icon name={repeat === 'one' ? 'repeat-1' : 'repeat'} size={16} />
          </button>
          <button
            type="button"
            onClick={clearQueue}
            disabled={tracks.length <= 1}
            aria-label="очистить очередь"
            data-tooltip="очистить"
            data-tooltip-side="bottom"
            className="flex h-8 w-8 items-center justify-center rounded-md text-text-tertiary transition-colors duration-150 hover:text-text-primary disabled:cursor-default disabled:opacity-35 disabled:hover:text-text-tertiary"
          >
            <Icon name="trash-2" size={16} />
          </button>
          <button
            type="button"
            onClick={close}
            aria-label="закрыть очередь"
            data-tooltip="закрыть"
            data-tooltip-side="bottom"
            className="flex h-8 w-8 items-center justify-center rounded-md text-text-tertiary transition-colors duration-150 hover:text-text-primary"
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        data-scroll-fade
        onScroll={(e) => {
          const el = e.currentTarget;
          setScrollTop(el.scrollTop);
          if (el.scrollHeight - el.scrollTop <= el.clientHeight * 1.5) {
            setLimit((prev) => (prev >= tracks.length ? prev : Math.min(prev + PAGE, tracks.length)));
          }
        }}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-hidden px-2 pb-4"
      >
        {shown.length ? (
          <div className="relative select-none" style={{ height: totalHeight }}>
            {headers.map((header) =>
              header.label ? (
                <div
                  key={header.key}
                  className="pointer-events-none absolute left-0 right-0 flex items-end px-2 pb-1 text-[11px] font-medium text-text-tertiary"
                  style={{ top: header.top, height: SECTION_H }}
                >
                  {header.label}
                </div>
              ) : (
                <div
                  key={header.key}
                  aria-hidden
                  className="pointer-events-none absolute left-2 right-2 flex items-center"
                  style={{ top: header.top, height: DIVIDER_H }}
                >
                  <span className="h-px w-full bg-border-subtle" />
                </div>
              )
            )}
            {visibleRows.map((track, rowOffset) => {
              const index = firstVisible + rowOffset;
              const isCurrent = index === currentIndex;
              const isPast = index < currentIndex;
              const isDragged = drag?.from === index;
              const isRemoving = removingId === track.id;
              return (
                <div
                  key={track.id}
                  className={`absolute left-0 right-0 top-0 ${isPast ? 'opacity-40' : ''} ${isDragged ? 'z-10' : ''}`}
                  style={{
                    height: ROW_H,
                    transform: `translateY(${offsetFor(index)}px)`,
                    transition: isDragged
                      ? 'none'
                      : 'transform 160ms cubic-bezier(0.22,1,0.36,1)',
                  }}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label={`воспроизвести ${track.title || 'трек'}`}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      if (index <= currentIndex) return;
                      if ((e.target as HTMLElement).closest('button')) return;
                      // новый жест снимает глушилку клика от прошлого перетаскивания
                      suppressClickRef.current = false;
                      dragRef.current = { index, startY: e.clientY, active: false };
                      dragStateRef.current = null;
                      setDragSession((value) => value + 1);
                    }}
                    onClick={() => handleRowClick(track, index)}
                    onPointerEnter={() => onHover(track)}
                    onPointerLeave={cancelHover}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleRowClick(track, index);
                      }
                    }}
                    className={`group flex h-full cursor-pointer items-center gap-2.5 rounded-lg px-2 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                      isCurrent ? 'bg-white/[0.05]' : 'hover:bg-white/[0.03]'
                    } ${isDragged ? 'shadow-lg' : ''}`}
                    style={{
                      opacity: isRemoving ? 0 : 1,
                      transform: isRemoving ? 'translateX(-12px)' : undefined,
                      transition: 'opacity 160ms ease, transform 160ms ease',
                    }}
                  >
                    <Artwork
                      src={coverOf(track)}
                      px={80}
                      className="h-10 w-10 shrink-0 rounded-md object-cover"
                      iconSize={16}
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        className={`truncate text-[13px] leading-tight ${
                          isCurrent
                            ? 'text-[var(--accent-primary)]'
                            : 'text-text-primary'
                        }`}
                      >
                        {track.title || 'без названия'}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] leading-tight text-text-tertiary">
                        {track.user?.username || ''}
                      </p>
                    </div>
                    <div className="flex w-12 shrink-0 items-center justify-end">
                      <span className="tabular-nums text-[11px] text-text-tertiary group-hover:hidden">
                        {track.duration ? formatSec(track.duration / 1000) : ''}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemove(track);
                        }}
                        aria-label="убрать из очереди"
                        className="hidden h-6 w-6 items-center justify-center rounded-md text-text-tertiary transition-colors duration-150 hover:bg-white/[0.08] hover:text-text-primary group-hover:flex"
                      >
                        <Icon name="x" size={13} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState
            icon="list"
            title="очередь пуста"
            description="треки появятся здесь, когда что-то заиграет"
            compact
          />
        )}
      </div>
    </aside>
  );
}
