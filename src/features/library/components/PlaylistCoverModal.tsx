import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { open } from '@tauri-apps/plugin-dialog';
import { Icon } from '@components/ui/Icon';
import { PrecisionSlider } from '@components/ui/PrecisionSlider';
import { api } from '@lib/api';
import { isLocalCover, localCoverSrc } from '@lib/format';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import {
  COVER_CROP_MAX_ZOOM,
  COVER_CROP_MIN_ZOOM,
  DEFAULT_COVER_CROP,
  coverCropTransform,
  isDefaultCoverCrop,
  normalizeCoverCrop,
} from '@lib/coverCrop';
import type { PlaylistCoverCrop } from '@store/types';

interface Props {
  isOpen: boolean;
  coverKey: string;
  currentUrl?: string;
  currentCrop?: PlaylistCoverCrop;
  onClose: () => void;
  onSave: (url?: string, crop?: PlaylistCoverCrop) => void;
}

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'];

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

// путь с диска показываем именем файла, base64 из старых версий тоже не выводим в поле
function displayValue(url: string): string {
  if (url.startsWith('data:')) return 'файл с компьютера';
  if (isLocalCover(url)) return baseName(url);
  return url;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  crop: PlaylistCoverCrop;
  size: number;
}

export function PlaylistCoverModal({
  isOpen,
  coverKey,
  currentUrl,
  currentCrop,
  onClose,
  onSave,
}: Props) {
  const [url, setUrl] = useState(currentUrl || '');
  const [crop, setCrop] = useState<PlaylistCoverCrop>(DEFAULT_COVER_CROP);
  const [dragging, setDragging] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const transparent = usePanelsTransparent();
  // выбранный файл копируется только по кнопке: отмена не должна оставлять копию в каталоге
  const [picked, setPicked] = useState('');
  const [saving, setSaving] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [pickError, setPickError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setUrl(currentUrl || '');
      setCrop(normalizeCoverCrop(currentCrop));
      setPicked('');
      setSaving(false);
      setPreviewFailed(false);
      setPickError('');
      dragRef.current = null;
      setDragging(false);
    }
  }, [currentUrl, currentCrop, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const value = url.trim();
  const preview = previewFailed ? undefined : localCoverSrc(picked || value || currentUrl);

  // колесо вешаем нативно: react-овский onWheel пассивный и не может отменить скролл страницы
  useEffect(() => {
    if (!isOpen || !preview) return;
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.0015);
      setCrop((prev) =>
        normalizeCoverCrop({
          ...prev,
          zoom: clamp(prev.zoom * factor, COVER_CROP_MIN_ZOOM, COVER_CROP_MAX_ZOOM),
        })
      );
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isOpen, preview]);

  if (!isOpen) return null;

  const setZoom = (zoom: number) => {
    setCrop((prev) =>
      normalizeCoverCrop({ ...prev, zoom: clamp(zoom, COVER_CROP_MIN_ZOOM, COVER_CROP_MAX_ZOOM) })
    );
  };

  const resetCrop = () => {
    dragRef.current = null;
    setDragging(false);
    setCrop({ ...DEFAULT_COVER_CROP });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !preview) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      crop,
      size: rect.width,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const range = (drag.size * (drag.crop.zoom - 1)) / 2;
    if (range <= 0.1) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setCrop({
      ...drag.crop,
      offsetX: clamp(drag.crop.offsetX + dx / range, -1, 1),
      offsetY: clamp(drag.crop.offsetY + dy / range, -1, 1),
    });
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  };

  const handlePick = async () => {
    setPickError('');
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: 'обложка плейлиста',
        filters: [{ name: 'изображения', extensions: IMAGE_EXTS }],
      });
      if (!selected || typeof selected !== 'string') return;
      // копию делаем на «сохранить», до этого держим только путь
      setPicked(selected);
      setUrl('');
      setPreviewFailed(false);
      setCrop({ ...DEFAULT_COVER_CROP });
    } catch (e) {
      setPickError(typeof e === 'string' ? e : 'не удалось выбрать файл');
    }
  };

  const handleSave = async () => {
    const cropToSave = isDefaultCoverCrop(crop) ? undefined : normalizeCoverCrop(crop);
    if (!picked) {
      onSave(value || undefined, value ? cropToSave : undefined);
      onClose();
      return;
    }
    setSaving(true);
    setPickError('');
    try {
      // файл копируется в каталог приложения, в сторе остаётся путь
      const saved = await api.saveCoverFile(coverKey, picked);
      onSave(saved, cropToSave);
      onClose();
    } catch (e) {
      setPickError(typeof e === 'string' ? e : 'не удалось сохранить обложку');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (currentUrl && isLocalCover(currentUrl)) {
      // свой файл больше не нужен, иначе каталог обложек растёт молча
      void api.removeCoverFile(coverKey).catch(() => {});
    }
    onSave(undefined, undefined);
    onClose();
  };

  const zoomButtonClass =
    'flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-white/[0.08] hover:text-text-primary disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]';

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center overflow-y-auto bg-black/60 p-4 animate-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`my-auto w-full max-w-md rounded-2xl border border-border-subtle p-5 shadow-2xl animate-modal-content ${
          transparent ? 'bg-bg-card/95 backdrop-blur-2xl' : 'bg-bg-card'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-text-primary">обложка плейлиста</h3>
            <p className="mt-1 text-[11px] text-text-tertiary">
              своя обложка не меняется вместе с верхним треком
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            aria-label="закрыть"
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        <div
          ref={viewportRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          className={`relative mx-auto mt-4 aspect-square w-full max-w-[300px] touch-none select-none overflow-hidden rounded-2xl bg-black/45 ring-1 ring-white/[0.08] ${
            preview ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : ''
          }`}
        >
          {preview ? (
            <img
              src={preview}
              alt=""
              draggable={false}
              className="pointer-events-none absolute inset-0 h-full w-full object-cover"
              style={{ transform: coverCropTransform(crop) }}
              onError={() => setPreviewFailed(true)}
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-text-tertiary">
              <Icon name="image" size={34} />
              <span className="text-[11px]">выберите файл или вставьте ссылку</span>
            </div>
          )}
          <div className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/[0.08]" />
        </div>

        {preview && (
          <>
            <div className="mx-auto mt-3 flex max-w-[300px] items-center gap-2">
              <button
                type="button"
                onClick={() => setZoom(crop.zoom - 0.2)}
                disabled={crop.zoom <= COVER_CROP_MIN_ZOOM}
                className={zoomButtonClass}
                aria-label="уменьшить масштаб"
              >
                <Icon name="minus" size={14} />
              </button>
              <PrecisionSlider
                value={crop.zoom}
                min={COVER_CROP_MIN_ZOOM}
                max={COVER_CROP_MAX_ZOOM}
                step={0.01}
                ariaLabel="масштаб обложки"
                onChange={setZoom}
              />
              <button
                type="button"
                onClick={() => setZoom(crop.zoom + 0.2)}
                disabled={crop.zoom >= COVER_CROP_MAX_ZOOM}
                className={zoomButtonClass}
                aria-label="увеличить масштаб"
              >
                <Icon name="plus" size={14} />
              </button>
              <button
                type="button"
                onClick={resetCrop}
                disabled={isDefaultCoverCrop(crop) && crop.offsetX === 0 && crop.offsetY === 0}
                className="flex-shrink-0 rounded-lg px-2 py-1.5 text-[11px] text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                по центру
              </button>
            </div>
            <p className="mt-1.5 text-center text-[11px] text-text-tertiary">
              тяни картинку мышью, колесо мыши меняет масштаб
            </p>
          </>
        )}

        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={() => void handlePick()}
            disabled={saving}
            aria-label="выбрать обложку с компьютера"
            className="flex h-10 flex-shrink-0 items-center gap-2 rounded-xl border border-border-subtle bg-white/[0.04] px-3 text-xs text-text-secondary transition-colors hover:bg-white/[0.08] hover:text-text-primary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="folder" size={14} />
            выбрать файл
          </button>
          {picked ? (
            // выбранный файл не редактируется: правка текста сохранила бы мусор вместо пути
            <div className="flex min-w-0 flex-1 items-center rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2">
              <span className="truncate text-xs text-text-secondary">{baseName(picked)}</span>
            </div>
          ) : (
            <input
              value={displayValue(value)}
              onChange={(event) => {
                // ручной ввод значит ссылку, выбранный файл больше не актуален
                setPicked('');
                setUrl(event.target.value);
                setPreviewFailed(false);
                setCrop({ ...DEFAULT_COVER_CROP });
              }}
              placeholder="https://..."
              aria-label="ссылка на обложку"
              autoFocus
              className="min-w-0 flex-1 rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-visible"
            />
          )}
        </div>

        {pickError && <p className="mt-2 text-[11px] text-red-400">{pickError}</p>}

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={handleReset}
            disabled={saving}
            className="rounded-lg px-3 py-2 text-xs text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            сбросить
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className="rounded-lg bg-white/[0.1] px-3 py-2 text-xs font-medium text-text-primary transition-colors hover:bg-white/[0.16] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            {saving ? 'сохраняю' : 'сохранить'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
