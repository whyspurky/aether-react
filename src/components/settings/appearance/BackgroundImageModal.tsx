import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { open } from '@tauri-apps/plugin-dialog';
import { Icon } from '@components/ui/Icon';
import { api } from '@lib/api';
import { fitWallpaperToScreen } from '@lib/appearance/wallpaper';
import { localCoverSrc, normalizeImageUrl } from '@lib/format';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';

interface Props {
  isOpen: boolean;
  currentPath: string;
  currentUrl: string;
  onClose: () => void;
  onSave: (path: string, url: string) => void;
}

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'bmp'];

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

const looksLikePath = (value: string): boolean => /^[a-z]:[\\/]|^\\\\|^\//i.test(value);

export function BackgroundImageModal({ isOpen, currentPath, currentUrl, onClose, onSave }: Props) {
  const [url, setUrl] = useState(currentUrl);
  const transparent = usePanelsTransparent();
  // выбранный файл копируется только по кнопке: отмена не должна оставлять копию
  const [picked, setPicked] = useState('');
  const [saving, setSaving] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setUrl(currentUrl);
    setPicked('');
    setSaving(false);
    setPreviewFailed(false);
    setError('');
  }, [currentUrl, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  useEffect(() => {
    setPreviewFailed(false);
  }, [picked, url]);

  if (!isOpen) return null;

  const value = url.trim();
  // сначала приводим адрес к схеме, иначе домен без https считается путём на диске
  const normalized = normalizeImageUrl(value);
  const preview = previewFailed
    ? undefined
    : localCoverSrc(picked) ??
      (normalized ? localCoverSrc(normalized) : undefined) ??
      localCoverSrc(currentPath);

  const handlePick = async () => {
    setError('');
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: 'картинка фона',
        filters: [{ name: 'картинка', extensions: IMAGE_EXTS }],
      });
      if (!selected || typeof selected !== 'string') return;
      setPicked(selected);
      setUrl('');
      setPreviewFailed(false);
    } catch (e) {
      setError(typeof e === 'string' ? e : 'не удалось выбрать файл');
    }
  };

  const handleSave = async () => {
    // ни файла, ни ссылки нет: если картинка уже стоит, ничего не меняем
    if (!picked && !value) {
      if (!currentPath) onSave('', '');
      onClose();
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (picked || looksLikePath(value)) {
        // файл копируется в каталог приложения, в сторе остаётся путь
        const saved = await api.saveWallpaperFile(picked || value);
        // фон размыт на весь экран: картинку крупнее экрана в памяти не держим
        const fitted = await fitWallpaperToScreen(saved).catch(() => saved);
        onSave(fitted, '');
      } else {
        onSave('', normalizeImageUrl(value));
      }
      onClose();
    } catch (e) {
      setError(typeof e === 'string' ? e : 'не удалось сохранить картинку');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    void api.clearWallpaperFile().catch(() => {});
    onSave('', '');
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 animate-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`w-full max-w-sm rounded-2xl border border-border-subtle p-5 shadow-2xl animate-modal-content ${
          transparent ? 'bg-bg-card/95 backdrop-blur-2xl' : 'bg-bg-card'
        }`}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-text-primary">картинка фона</h3>
            <p className="mt-1 text-[11px] text-text-tertiary">
              файл копируется в каталог приложения, ссылка грузится напрямую
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary"
            aria-label="закрыть"
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="mt-4 flex gap-3">
          <button
            type="button"
            onClick={handlePick}
            disabled={saving}
            aria-label="выбрать картинку с компьютера"
            className="group relative flex h-20 w-20 flex-shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white/[0.04] ring-1 ring-white/[0.06] outline-none transition-colors hover:bg-white/[0.08] hover:ring-white/[0.12] focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-50"
          >
            {preview ? (
              <img
                src={preview}
                alt=""
                className="h-full w-full object-cover"
                onError={() => setPreviewFailed(true)}
              />
            ) : (
              <Icon
                name="folder"
                size={24}
                className="text-text-tertiary transition-transform duration-200 group-hover:scale-110"
              />
            )}
          </button>

          {picked ? (
            // выбранный файл не редактируется: правка текста сохранила бы мусор вместо пути
            <div className="flex min-w-0 flex-1 items-center rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2">
              <span className="truncate text-xs text-text-secondary">{baseName(picked)}</span>
            </div>
          ) : (
            <input
              value={url}
              onChange={(event) => {
                // ручной ввод значит ссылку или путь, выбранный файл больше не актуален
                setPicked('');
                setUrl(event.target.value);
              }}
              placeholder="https://..."
              aria-label="ссылка на картинку фона"
              spellCheck={false}
              autoFocus
              className="min-w-0 flex-1 rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-visible"
            />
          )}
        </div>

        {currentPath && !picked && (
          <p className="mt-2 truncate text-[10px] text-text-tertiary">сейчас: {baseName(currentPath)}</p>
        )}
        {previewFailed && (
          <p className="mt-2 text-[11px] text-red-400">
            картинка по ссылке не открылась: проверь адрес и https
          </p>
        )}
        {error && <p className="mt-2 text-[11px] text-red-400">{error}</p>}

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={handleReset}
            disabled={saving}
            className="rounded-lg px-3 py-2 text-xs text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-50"
          >
            сбросить
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className="rounded-lg bg-white/[0.1] px-3 py-2 text-xs font-medium text-text-primary transition-colors hover:bg-white/[0.16] disabled:opacity-50"
          >
            {saving ? 'сохраняю' : 'сохранить'}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
