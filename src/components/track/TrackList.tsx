import { useRef, useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { EmptyState } from '@components/ui/EmptyState';
import { HighlightedText } from '@components/ui/HighlightedText';
import { useStore } from '@store/store';
import { useTrackContextMenu } from '@hooks/ui/useTrackContextMenu';
import { useHoverPrefetch } from '@hooks/ui/useHoverPrefetch';
import { CacheIndicator } from './CacheIndicator';
import { SourceBadge } from './SourceBadge';
import type { Track, TrackCacheEntry } from '@store/types';
import { formatMs, formatCount } from '@lib/format';
import { useCoverShapeClass } from '@lib/coverShape';
import { MarqueeText } from './AnimatedTrackInfo';

interface TrackListProps {
  tracks: Track[];
  virtualize?: boolean;
  scrollRef?: React.RefObject<HTMLElement | null>;
  showQueueButton?: boolean;
  // на странице артиста имя под треком лишнее, вместо него прослушивания
  showArtist?: boolean;
  onTrackClick?: (track: Track, index: number) => void;
  onRemove?: (track: Track) => void;
  // строка внутри плейлиста: меню предлагает удалить из него
  playlistId?: string | number;
  // строка очереди: меню предлагает удалить из очереди
  queue?: boolean;
  // текущая позиция в очереди: по ней список делится на прошедшие, текущий и следующие
  queueIndex?: number;
  selectable?: boolean;
  selectedIds?: Set<number>;
  onToggleSelect?: (
    trackId: number,
    index: number,
    modifiers: { range: boolean; additive: boolean }
  ) => void;
  // подсветка совпадений, приходит из поиска
  highlight?: string;
}

// зазор входит в высоту строки: отдельная щель между строками рвала ховер при движении курсора
const ITEM_GAP_PX = 3;
const ROW_CONTENT_PX = 40;
const QUEUE_SECTION_H = 30;
const QUEUE_DIVIDER_H = 14;

type QueueRow =
  | { kind: 'header'; key: string; label: string }
  | { kind: 'divider'; key: string }
  | { kind: 'track'; key: string; track: Track; index: number };

// подписка только на кэш своей строки: прогресс чужого трека не перерисовывает список
function TrackCacheGate({
  trackId,
  children,
}: {
  trackId: number;
  children: (entry: TrackCacheEntry | undefined, progress: number | undefined) => ReactNode;
}) {
  const entry = useStore((s) => s.offline.entries[trackId]);
  const progress = useStore((s) => s.offline.progress[trackId]);
  return <>{children(entry, progress)}</>;
}

function rowPaddingBlock(rowHeight: number) {
  return Math.max(4, (rowHeight - ROW_CONTENT_PX) / 2) + ITEM_GAP_PX / 2;
}

// высота строки одна для стиля и для виртуализатора: расхождение оценки с реальной
// высотой делает зазор разным у измеренных и ещё не измеренных строк
function rowSize(rowHeight: number, lines: boolean, index: number) {
  const content = ROW_CONTENT_PX + rowPaddingBlock(rowHeight) * 2 + (lines && index > 0 ? 1 : 0);
  return Math.max(rowHeight + ITEM_GAP_PX, content);
}

export function TrackList({
  tracks,
  virtualize = false,
  scrollRef,
  showQueueButton = true,
  showArtist = true,
  onTrackClick,
  onRemove,
  playlistId,
  queue = false,
  queueIndex,
  selectable = false,
  selectedIds,
  onToggleSelect,
  highlight,
}: TrackListProps) {
  const navigate = useNavigate();
  const playTrack = useStore((s) => s.playTrack);
  const currentTrack = useStore((s) => s.player.currentTrack);
  const appearancePlayer = useStore((s) => s.appearance.player);
  const separatorStyle = useStore((s) => s.appearance.shape.separator);
  const coverShapeClass = useCoverShapeClass();
  const { openTrackMenu } = useTrackContextMenu();
  const { onHover, cancel: cancelHover } = useHoverPrefetch();

  const internalRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const isExternal = !!scrollRef;

  const setRefs = useCallback((node: HTMLDivElement | null) => {
    if (isExternal) return;
    internalRef.current = node;
  }, [isExternal]);

  const scrollElementRef: React.RefObject<HTMLElement | null> =
    isExternal && scrollRef ? scrollRef : internalRef;

  // список начинается ниже шапки страницы: виртуализатору нужен отступ от верха скролла
  useEffect(() => {
    if (!virtualize || !isExternal) return;
    const scroller = scrollElementRef.current;
    const list = listRef.current;
    if (!scroller || !list) return;

    const measure = () => {
      const scrollerRect = scroller.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      setScrollMargin(Math.max(0, listRect.top - scrollerRect.top + scroller.scrollTop));
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    ro.observe(list);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [virtualize, isExternal, tracks.length]);

  // не даём скроллу "просачиваться" на страницу
  useEffect(() => {
    const el = internalRef.current;
    if (!el) return;
    if (isExternal) return;

    const onWheel = (e: WheelEvent) => {
      const canScrollDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      const canScrollUp = el.scrollTop > 0;
      const goingDown = e.deltaY > 0;

      if ((goingDown && canScrollDown) || (!goingDown && canScrollUp)) {
        e.stopPropagation();
      }
    };

    el.addEventListener('wheel', onWheel, { passive: true });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isExternal]);

  const queueAnchor =
    queue && queueIndex !== undefined && queueIndex >= 0 && queueIndex < tracks.length
      ? queueIndex
      : -1;

  const queueRows = useMemo<QueueRow[] | null>(() => {
    if (queueAnchor < 0) return null;
    const rows: QueueRow[] = [];
    if (queueAnchor > 0) {
      rows.push({ kind: 'header', key: 'header-past', label: 'ранее в очереди' });
      for (let i = 0; i < queueAnchor; i++) {
        rows.push({ kind: 'track', key: `track-${tracks[i].id}`, track: tracks[i], index: i });
      }
      rows.push({ kind: 'divider', key: 'divider-before-current' });
    }
    rows.push({
      kind: 'track',
      key: `track-${tracks[queueAnchor].id}`,
      track: tracks[queueAnchor],
      index: queueAnchor,
    });
    if (queueAnchor + 1 < tracks.length) {
      rows.push({ kind: 'divider', key: 'divider-next' });
      for (let i = queueAnchor + 1; i < tracks.length; i++) {
        rows.push({ kind: 'track', key: `track-${tracks[i].id}`, track: tracks[i], index: i });
      }
    }
    return rows;
  }, [queueAnchor, tracks]);

  // высота строки приходит из настроек: иначе оценка виртуализатора
  // расходится с реальной и между строками появляется дыра
  const estimateSize = useCallback(
    (index: number) => {
      const row = queueRows?.[index];
      if (row?.kind === 'header') return QUEUE_SECTION_H;
      if (row?.kind === 'divider') return QUEUE_DIVIDER_H;
      return rowSize(
        appearancePlayer.rowHeight,
        separatorStyle === 'lines',
        row ? row.index : index
      );
    },
    [queueRows, appearancePlayer.rowHeight, separatorStyle]
  );
  const getItemKey = useCallback(
    (index: number) => queueRows?.[index]?.key ?? tracks[index]?.id ?? index,
    [queueRows, tracks]
  );

  const virtualizer = useVirtualizer({
    count: queueRows ? queueRows.length : tracks.length,
    getScrollElement: () => scrollElementRef.current,
    estimateSize,
    getItemKey,
    overscan: 12,
    scrollMargin,
  });

  const queueScrollAnchorIndex = queueRows
    ? queueAnchor > 0
      ? queueRows.findIndex((row) => row.kind === 'divider' && row.key === 'divider-before-current')
      : queueRows.findIndex((row) => row.kind === 'track' && row.index === queueAnchor)
    : -1;

  useLayoutEffect(() => {
    if (!virtualize || queueScrollAnchorIndex < 0) return;
    virtualizer.scrollToIndex(queueScrollAnchorIndex, { align: 'start' });
  }, [virtualize, queueScrollAnchorIndex, virtualizer]);

  // при смене высоты строки старые замеры высот невалидны
  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer, appearancePlayer.rowHeight]);

  const handlePlay = (
    track: Track,
    index: number,
    modifiers?: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }
  ) => {
    if (selectable && onToggleSelect) {
      onToggleSelect(track.id, index, {
        range: !!modifiers?.shiftKey,
        additive: !!(modifiers?.ctrlKey || modifiers?.metaKey),
      });
      return;
    }
    if (onTrackClick) {
      onTrackClick(track, index);
      return;
    }
    playTrack(track, tracks, index);
  };

  const handleArtistClick = (track: Track, e: React.MouseEvent) => {
    e.stopPropagation();
    const id = track.user?.id;
    if (id) navigate(`/artist/${id}`);
  };

  if (!tracks.length) {
    return <EmptyState icon="music" title="введи корректный запрос кри" compact />;
  }

  const rows = appearancePlayer.rowFields;

  const renderItem = (track: Track, index: number) => {
    const isCurrent = currentTrack?.id === track.id;
    const isSelected = !!selectedIds?.has(track.id);
    const isPast = !!queueRows && index < queueAnchor;

    return (
      <TrackCacheGate trackId={track.id}>
        {(cacheEntry, progress) => (
      <div
        onClick={(event) => handlePlay(track, index, event)}
        onPointerEnter={() => onHover(track)}
        onPointerLeave={cancelHover}
        role="button"
        data-list-row
        tabIndex={0}
        aria-label={
          selectable
            ? `${isSelected ? 'снять выделение' : 'выделить'} ${track.title || 'трек'}`
            : `воспроизвести ${track.title || 'трек'}`
        }
        aria-pressed={selectable ? isSelected : undefined}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handlePlay(track, index, e);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          openTrackMenu(track, e, { onRemove, playlistId, queue });
        }}
        className={`group relative isolate flex cursor-pointer items-center gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
          isPast ? 'opacity-40' : ''
        }`}
        style={{
          // виртуализованные строки монтируются на скролле, стаггер с задержкой
          // делал ховер запоздалым, поэтому он только для обычного списка
          animation: virtualize ? undefined : 'contentFadeIn 0.2s ease-out backwards',
          animationDelay: virtualize ? undefined : `${Math.min(index, 15) * 25}ms`,
          minHeight: appearancePlayer.rowHeight + ITEM_GAP_PX,
          paddingInline: 8,
          // воздух между строками живёт внутри строки: отдельный зазор рвал ховер
          paddingBlock: rowPaddingBlock(appearancePlayer.rowHeight),
          borderTop:
            index > 0 && separatorStyle === 'lines'
              ? '1px solid var(--border-subtle)'
              : undefined,
        }}
      >
        {/* подложка не доходит до края строки, иначе соседние фоны слипаются и прорези не видно */}
        <span
          aria-hidden
          className={`pointer-events-none absolute inset-x-0 -z-10 rounded-lg transition-colors duration-100 ease-out ${
            isSelected
              ? 'bg-[var(--accent-muted)]'
              : isCurrent
                ? 'bg-white/[0.08]'
                : separatorStyle === 'zebra' && index % 2 === 1
                  ? 'bg-white/[0.02]'
                  : 'group-hover:bg-white/[0.06]'
          }`}
          style={{ top: ITEM_GAP_PX / 2, bottom: ITEM_GAP_PX / 2 }}
        />

        {selectable && (
          <span
            className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border transition-colors ${
              isSelected
                ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-bg-primary'
                : 'border-border-visible bg-transparent text-transparent'
            }`}
          >
            <Icon name="check" size={12} />
          </span>
        )}

        <span className="relative flex-shrink-0">
          <Artwork
            src={track.artwork_url || track.user?.avatar_url}
            px={40}
            className={`h-10 w-10 flex-shrink-0 object-cover ${coverShapeClass}`}
            iconSize={16}
          />

        </span>

        <div className="flex-1 min-w-0">
          <div className="flex min-w-0 items-center">
            <CacheIndicator entry={cacheEntry} />
            <h4
              className={`min-w-0 flex-1 text-sm font-medium transition-colors duration-150 ${
                isCurrent ? 'text-text-secondary' : 'text-text-primary'
              }`}
            >
              <MarqueeText
                text={track.title || 'без названия'}
                content={
                  track.title ? (
                    <HighlightedText text={track.title} query={highlight} />
                  ) : undefined
                }
                className="w-full"
                pxPerSec={70}
              />
            </h4>
            {appearancePlayer.rowFields.source && (
              <SourceBadge source={track.source} size={12} className="ml-2" />
            )}
          </div>
          <p className="text-xs text-text-tertiary truncate">
            {showArtist ? (
              track.user?.id ? (
                <span
                  onClick={(e) => handleArtistClick(track, e)}
                  className="cursor-pointer hover:text-text-secondary transition-colors"
                >
                  {track.user.username}
                </span>
              ) : (
                track.user?.username || ''
              )
            ) : (
              `${formatCount(track.playback_count)} прослушиваний`
            )}
          </p>
        </div>

        <div className="flex items-center flex-shrink-0 mr-4">
          {showQueueButton && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                openTrackMenu(track, e, { onRemove, playlistId, queue, below: true });
              }}
              className="p-1.5 rounded-md text-text-tertiary hover:text-text-primary hover:bg-white/[0.08] transition duration-100 ease-out opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              aria-label="меню трека"
            >
              <Icon name="ellipsis-vertical" size={16} />
            </button>
          )}

          {progress !== undefined && progress < 1 && (
            <span className="mr-1 text-[10px] tabular-nums text-text-tertiary">
              {Math.round(progress * 100)}%
            </span>
          )}

          {rows.duration && (
            <span className="tabular-nums text-xs text-text-tertiary text-right w-[4.1ch]">
              {formatMs(track.duration || 0)}
            </span>
          )}
        </div>
      </div>
        )}
      </TrackCacheGate>
    );
  };

  if (virtualize) {
    const items = virtualizer.getVirtualItems();

    // позицию задаёт react, императивные transform от virtualizer ломались при смене списка
    const inner = (
      <div
        ref={listRef}
        style={{
          width: '100%',
          // getTotalSize уже без scrollMargin: вычитать его второй раз значит занизить высоту,
          // тогда последние строки вылезают за контейнер и накрывают кнопку догрузки
          height: Math.max(0, virtualizer.getTotalSize()),
          position: 'relative',
        }}
      >
        {items.map((virtualRow) => {
          const row = queueRows?.[virtualRow.index];
          if (row?.kind === 'header') {
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start - scrollMargin}px)`,
                }}
              >
                <div
                  className="flex items-end px-2 pb-1 text-[11px] font-medium text-text-tertiary"
                  style={{ height: QUEUE_SECTION_H }}
                >
                  {row.label}
                </div>
              </div>
            );
          }
          if (row?.kind === 'divider') {
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start - scrollMargin}px)`,
                }}
              >
                <div
                  className="flex items-center px-2"
                  style={{ height: QUEUE_DIVIDER_H }}
                >
                  <span className="h-px w-full bg-border-subtle" />
                </div>
              </div>
            );
          }
          const track = row ? row.track : tracks[virtualRow.index];
          const trackIndex = row ? row.index : virtualRow.index;
          if (!track) return null;

          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualRow.start - scrollMargin}px)`,
              }}
            >
              {renderItem(track, trackIndex)}
            </div>
          );
        })}
      </div>
    );

    if (isExternal) {
      return inner;
    }

    return (
      <div ref={setRefs} data-scroll-fade className="h-full w-full overflow-auto overscroll-contain scrollbar-hidden">
        {inner}
      </div>
    );
  }

  if (queueRows) {
    return (
      <div className="w-full">
        {queueRows.map((row) =>
          row.kind === 'header' ? (
            <div
              key={row.key}
              className="flex items-end px-2 pb-1 text-[11px] font-medium text-text-tertiary"
              style={{ height: QUEUE_SECTION_H }}
            >
              {row.label}
            </div>
          ) : row.kind === 'divider' ? (
            <div
              key={row.key}
              className="flex items-center px-2"
              style={{ height: QUEUE_DIVIDER_H }}
            >
              <span className="h-px w-full bg-border-subtle" />
            </div>
          ) : (
            <div key={row.key} className="w-full">
              {renderItem(row.track, row.index)}
            </div>
          )
        )}
      </div>
    );
  }

  return (
    <div className="w-full">
      {tracks.map((_, index) => (
        <div key={tracks[index].id} className="w-full">
          {renderItem(tracks[index], index)}
        </div>
      ))}
    </div>
  );
}
