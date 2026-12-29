import { useEffect, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';
import type { AppearanceSettings } from '@store/slices/appearance';
import { localCoverSrc, normalizeImageUrl } from '@lib/format';
import { artworkUrl } from '@lib/artwork';
import { SettingsCard, SettingsSegmented } from '../SettingsUi';
import { MockNote, MockSlider, MockTile } from './AppearanceMock';
import { BackgroundImageModal } from './BackgroundImageModal';

const MODES = [
  { id: 'cover', label: 'обложка', hint: 'текущий трек' },
  { id: 'image', label: 'картинка', hint: 'файл или ссылка' },
  { id: 'none', label: 'без фона', hint: 'чистая тема' },
] as const;

const CROP = [
  { value: 'fill', label: 'заполнить' },
  { value: 'fit', label: 'вписать' },
  { value: 'center', label: 'по центру' },
];

const BLUR_TYPES = [
  { value: 'soft', label: 'мягкое' },
  { value: 'glass', label: 'стекло' },
  { value: 'fog', label: 'туман' },
];

type BackgroundPatch = Partial<AppearanceSettings['background']>;

// размытие, затемнение и виньетка одинаковы для обложки и своей картинки
function BackgroundProcessing({
  background,
  update,
}: {
  background: AppearanceSettings['background'];
  update: (patch: BackgroundPatch) => void;
}) {
  return (
    <>
      <MockSlider
        label="сила размытия"
        value={background.blur}
        min={0}
        max={120}
        unit="px"
        onChange={(value) => update({ blur: value })}
      />
      <div className="space-y-2">
        <p className="text-xs text-text-tertiary">тип размытия</p>
        <SettingsSegmented
          value={background.blurType}
          options={BLUR_TYPES}
          onChange={(value) => update({ blurType: value as AppearanceSettings['background']['blurType'] })}
          label="тип размытия"
          className="w-full"
        />
      </div>
      <MockSlider
        label="затемнение"
        value={background.dim}
        min={0}
        max={90}
        unit="%"
        onChange={(value) => update({ dim: value })}
      />
      <MockSlider
        label="виньетка"
        value={background.vignette}
        min={0}
        max={100}
        unit="%"
        onChange={(value) => update({ vignette: value })}
      />
    </>
  );
}

export function SectionBackground() {
  const background = useStore((s) => s.appearance.background);
  const artwork = useStore(
    (s) => s.player.currentTrack?.artwork_url || s.player.currentTrack?.user?.avatar_url || ''
  );
  const updateAppearance = useStore((s) => s.updateAppearance);
  const coverEnabled = useStore((s) => s.coverBackground.enabled);
  const coverOpacity = useStore((s) => s.coverBackground.opacity);
  const setCoverEnabled = useStore((s) => s.setCoverEnabled);
  const setCoverOpacity = useStore((s) => s.setCoverOpacity);
  const [imageModalOpen, setImageModalOpen] = useState(false);
  // на чистом фоне размытие не применяется, ручки держим заблокированными
  const blurOff = background.mode === 'none';
  const [previewFailed, setPreviewFailed] = useState(false);

  const update = (patch: BackgroundPatch) => updateAppearance('background', patch);

  const imageSrc = localCoverSrc(background.imagePath) ?? normalizeImageUrl(background.imageUrl);
  const coverPreview = artworkUrl(artwork, 300);

  // новая ссылка это новая попытка: старый отказ не должен висеть на превью
  useEffect(() => {
    setPreviewFailed(false);
  }, [imageSrc]);

  const imageLabel = background.imagePath
    ? background.imagePath.split(/[\\/]/).pop() || 'файл'
    : background.imageUrl
      ? background.imageUrl
      : 'не выбрана';

  return (
    <div className="flex flex-col gap-4">
      {/* 11: режим фона и его настройки */}
      <SettingsCard
        icon="image"
        title="фон"
        hint="задняя композиция приложения"
        bodyClassName="space-y-3 p-3"
      >
        <div className="grid grid-cols-3 gap-2">
          {MODES.map((item) => (
            <MockTile
              key={item.id}
              active={background.mode === item.id}
              onClick={() => update({ mode: item.id })}
              label={item.label}
              hint={item.hint}
            >
              <div className="relative h-14 w-full">
                {item.id === 'cover' &&
                  (coverPreview ? (
                    <img src={coverPreview} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-white/[0.03]">
                      <Icon name="music" size={16} className="text-text-tertiary" />
                    </div>
                  ))}
                {item.id === 'image' &&
                  (imageSrc && !previewFailed ? (
                    <img
                      src={imageSrc}
                      alt=""
                      className="h-full w-full object-cover"
                      onError={() => setPreviewFailed(true)}
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-white/[0.03]">
                      <Icon name="folder" size={16} className="text-text-tertiary" />
                    </div>
                  ))}
                {item.id === 'none' && <div className="h-full w-full bg-bg-primary" />}
              </div>
            </MockTile>
          ))}
        </div>

        {background.mode === 'cover' && (
          <div className="space-y-4 rounded-xl border border-border-subtle bg-white/[0.02] p-3">
            {!coverEnabled && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-white/[0.02] px-3 py-2">
                <MockNote>обложка выключена во вкладке быстродействия, фон сейчас пустой</MockNote>
                <button
                  type="button"
                  onClick={() => setCoverEnabled(true)}
                  className="flex-shrink-0 rounded-lg bg-white/[0.06] px-2.5 py-1 text-[10px] text-text-secondary transition-ui duration-200 hover:bg-white/[0.1] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                >
                  включить
                </button>
              </div>
            )}

            <MockSlider
              label="видимость"
              value={Math.round(coverOpacity * 100)}
              min={0}
              max={50}
              unit="%"
              onChange={(value) => setCoverOpacity(value / 100)}
              hint="насколько обложка проявляется под интерфейсом"
            />

            <BackgroundProcessing background={background} update={update} />
          </div>
        )}

        {background.mode === 'image' && (
          <div className="space-y-4 rounded-xl border border-border-subtle bg-white/[0.02] p-3">
            <div className="flex items-center gap-3 rounded-xl border border-border-subtle bg-white/[0.02] p-2">
              <button
                type="button"
                onClick={() => setImageModalOpen(true)}
                aria-label="выбрать картинку фона"
                className="group relative flex h-12 w-12 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.06] outline-none transition-colors hover:bg-white/[0.08] hover:ring-white/[0.12] focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                {imageSrc && !previewFailed ? (
                  <img
                    src={imageSrc}
                    alt=""
                    className="h-full w-full object-cover"
                    onError={() => setPreviewFailed(true)}
                  />
                ) : (
                  <Icon
                    name="folder"
                    size={18}
                    className="text-text-tertiary transition-transform duration-200 group-hover:scale-110"
                  />
                )}
              </button>

              <div className="min-w-0 flex-1">
                <p className="truncate text-xs text-text-secondary">{imageLabel}</p>
                <p className="truncate text-[10px] text-text-tertiary">
                  {background.imagePath ? 'файл в каталоге приложения' : 'файл или ссылка'}
                </p>
              </div>

              <button
                type="button"
                onClick={() => setImageModalOpen(true)}
                className="flex-shrink-0 rounded-lg bg-white/[0.06] px-2.5 py-1 text-[10px] text-text-secondary transition-ui duration-200 hover:bg-white/[0.1] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                изменить
              </button>
            </div>

            {previewFailed && (
              <p className="text-[10px] text-red-400">
                картинка по ссылке не открылась: проверь адрес и https
              </p>
            )}

            <div className="space-y-2">
              <p className="text-xs text-text-tertiary">положение</p>
              <SettingsSegmented
                value={background.crop}
                options={CROP}
                onChange={(value) => update({ crop: value as typeof background.crop })}
                label="как вписывать картинку"
                className="w-full"
              />
            </div>

            <BackgroundProcessing background={background} update={update} />
          </div>
        )}
      </SettingsCard>

      {/* 14: одно размытие на все элементы интерфейса */}
      <SettingsCard
        icon="opacity"
        title="размытие элементов"
        hint={blurOff ? 'фон выключен, размывать нечего' : 'сайдбар, заголовок, рабочая область и плеер'}
        bodyClassName="px-5 py-4"
      >
        <MockSlider
          label="сила"
          value={background.elementBlur}
          min={0}
          max={48}
          unit="px"
          disabled={blurOff}
          onChange={(value) => update({ elementBlur: value })}
        />
      </SettingsCard>

      <BackgroundImageModal
        isOpen={imageModalOpen}
        currentPath={background.imagePath}
        currentUrl={background.imageUrl}
        onClose={() => setImageModalOpen(false)}
        onSave={(path, url) => update({ imagePath: path, imageUrl: url, mode: 'image' })}
      />
    </div>
  );
}
