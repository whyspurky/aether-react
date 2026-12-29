import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Icon } from "@components/ui/Icon";
import { useStore } from "@store/store";
import { useStoreHydrated } from "@hooks/app/useStoreHydrated";
import { localCoverSrc } from "@lib/format";
import { useCoverShapeClass } from "@lib/coverShape";
import { playlistCoverStyle } from "@lib/coverCrop";
import type { SidebarMode } from "@store/slices/appearance";

// копия режима в localStorage: до гидратации стор отдаёт дефолт, и панель
// успевала открыться и дёрнуться при загрузке
const SIDEBAR_MODE_KEY = "aether-sidebar-mode";

function readCachedSidebarMode(): SidebarMode | null {
  try {
    const raw = localStorage.getItem(SIDEBAR_MODE_KEY);
    return raw === "push" || raw === "normal" ? raw : null;
  } catch {
    return null;
  }
}

const cachedSidebarMode = readCachedSidebarMode();

interface SidebarProps {
  currentPath: string;
  onNavigate: (path: string) => void;
}

interface NavItem {
  id: string;
  label: string;
  icon: string;
  path: string;
}

const navItems: NavItem[] = [
  { id: "search", label: "поиск", icon: "search", path: "/search" },
  { id: "library", label: "библиотека", icon: "library", path: "/library" },
  { id: "home", label: "главная", icon: "home", path: "/" },
  { id: "player", label: "плеер", icon: "play", path: "/player" },
];

const settingsItem: NavItem = {
  id: "settings",
  label: "настройки",
  icon: "settings",
  path: "/settings",
};

// ширина раскрытого рельса вместе с зазором: пока курсор внутри этой зоны, панель открыта
const EDGE_ZONE_PX = 64;

interface NavButtonProps {
  item: NavItem;
  isActive: boolean;
  tipSide: "right" | "left" | "top" | "bottom";
  dragRef: { current: boolean };
  onNavigate: (path: string) => void;
}

function NavButton({ item, isActive, tipSide, dragRef, onNavigate }: NavButtonProps) {
  return (
    <button
      onClick={() => onNavigate(item.path)}
      onPointerEnter={() => {
        if (dragRef.current) onNavigate(item.path);
      }}
      aria-label={item.label}
      aria-current={isActive ? "page" : undefined}
      data-tooltip={item.label}
      data-tooltip-side={tipSide}
      className={`group relative flex h-10 w-10 items-center justify-center overflow-hidden rounded-xl transition-ui duration-200 active:scale-[0.92] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
        isActive ? "text-text-primary" : "text-text-tertiary hover:text-text-primary"
      }`}
    >
      {/* тихий ховер, активную заливку рисует одна общая пилюля */}
      <span className="absolute inset-0 rounded-xl bg-white/[0.06] opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100" />

      <Icon
        name={item.icon}
        size={20}
        className="relative z-10 flex-shrink-0 transition-transform duration-150 group-active:scale-90"
      />
    </button>
  );
}

export function Sidebar({ currentPath, onNavigate }: SidebarProps) {
  const layout = useStore((s) => s.appearance.layout);
  const blurStrength = useStore(
    (s) => s.appearance.background.elementBlur,
  );
  // чистый фон без картинки: размывать нечего, фильтр только жрет gpu
  const backgroundOff = useStore((s) => s.appearance.background.mode) === "none";
  const coverShape = useCoverShapeClass();
  const horizontal = layout.nav === "top";
  const hydrated = useStoreHydrated();
  // до гидратации берём режим из копии, иначе первый кадр открывает панель
  const sidebarMode: SidebarMode = hydrated
    ? layout.sidebarMode
    : cachedSidebarMode ?? layout.sidebarMode;

  // выдвигающийся рельс открыт, пока курсор у кромки окна или на самой панели.
  // задержек нет: вход и выход отрабатывают сразу, быстрый проход не копит таймеры
  const [open, setOpen] = useState(false);
  const push = sidebarMode === "push" && !horizontal;
  const expanded = push && open;
  // переход включаем после гидратации: первый пересчёт режима должен быть мгновенным
  const [railReady, setRailReady] = useState(false);
  // раскрытие по фокусу только с клавиатуры: при alt-tab браузер сам возвращает
  // фокус внутрь рельса и панель выезжала бы без участия пользователя
  const keyboardRef = useRef(false);

  // смена режима или стороны начинается со скрытого состояния, без залипшего раскрытия
  useEffect(() => {
    setOpen(false);
  }, [layout.sidebarMode, layout.nav]);

  // режим меняется редко: копия в localStorage нужна следующему старту
  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(SIDEBAR_MODE_KEY, layout.sidebarMode);
    } catch {}
  }, [hydrated, layout.sidebarMode]);

  useEffect(() => {
    if (!hydrated) return;
    const raf = requestAnimationFrame(() => setRailReady(true));
    return () => cancelAnimationFrame(raf);
  }, [hydrated]);

  // курсор у кромки окна раскрывает панель сразу, уход из зоны сразу закрывает:
  // состояние одно, поэтому быстрый вход и выход не оставляют панель залипшей
  useEffect(() => {
    if (!push) return;
    // пока курсор за окном, mousemove от webview может приходить с координатами
    // снаружи: такие события не должны закрывать панель, ждём возврата в окно
    let outside = false;
    const onMove = (e: MouseEvent) => {
      if (outside) return;
      // во время перетаскивания не вмешиваемся: раскрытие сдвигает то, что тащат
      if (e.buttons !== 0) return;
      if (
        e.clientX < 0 ||
        e.clientY < 0 ||
        e.clientX > window.innerWidth ||
        e.clientY > window.innerHeight
      )
        return;
      setOpen(e.clientX <= EDGE_ZONE_PX);
    };
    const onLeave = () => {
      outside = true;
    };
    const onEnter = () => {
      outside = false;
    };
    window.addEventListener("mousemove", onMove);
    document.addEventListener("mouseleave", onLeave);
    document.addEventListener("mouseenter", onEnter);
    return () => {
      window.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseleave", onLeave);
      document.removeEventListener("mouseenter", onEnter);
    };
  }, [push]);

  // наведение на саму панель держит её открытой, клавиатурный фокус тоже
  const hoverProps = push
    ? {
        onMouseEnter: () => setOpen(true),
        onFocusCapture: () => {
          if (keyboardRef.current) setOpen(true);
        },
      }
    : {};

  // отличаем переход по tab от системного возврата фокуса
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key.startsWith("Arrow")) keyboardRef.current = true;
    };
    const onPointer = () => {
      keyboardRef.current = false;
    };
    const onBlur = () => {
      keyboardRef.current = false;
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const items = navItems.filter(
    (item) => !layout.hiddenPages.includes(item.id),
  );
  const homeItem = items.find((item) => item.id === "home");
  const middleItems = items.filter((item) => item.id !== "home");
  // верхние плейлисты в рельсе: самый частый переход в клиенте музыки в один клик
  const playlists = useStore((s) => s.library.playlists);
  const railPlaylists = layout.sidebarPlaylists ? playlists.slice(0, 5) : [];

  // протяжка: зажал лкм на панели, ведешь по пунктам, страница меняется на ховере
  const dragRef = useRef(false);
  useEffect(() => {
    const release = () => {
      dragRef.current = false;
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, []);

  // подсказка уходит внутрь окна, а не за край
  const tipSide: "right" | "bottom" = horizontal ? "bottom" : "right";

  const navButton = (item: NavItem) => (
    <NavButton
      key={item.id}
      item={item}
      isActive={currentPath === item.path}
      tipSide={tipSide}
      dragRef={dragRef}
      onNavigate={onNavigate}
    />
  );

  const settingsButton = (
    <NavButton
      item={settingsItem}
      isActive={currentPath === settingsItem.path}
      tipSide={tipSide}
      dragRef={dragRef}
      onNavigate={onNavigate}
    />
  );

  // плейлисты живут и в вертикальном рельсе, и в полосе сверху или снизу
  const railLibrary = railPlaylists.length > 0 && (
    <>
      <div
        aria-hidden
        className={`flex-shrink-0 bg-white/[0.08] ${
          horizontal ? "mx-1 h-6 w-px" : "my-1 h-px w-6"
        }`}
      />
      <div
        className={`flex min-h-0 min-w-0 gap-1 scrollbar-hidden ${
          horizontal
            ? "flex-row items-center overflow-x-auto"
            : "flex-col items-center overflow-y-auto"
        }`}
      >
        {railPlaylists.map((playlist) => {
          const label = playlist.title || playlist.name;
          const cover =
            localCoverSrc(playlist.customArtworkUrl || playlist.artwork_url) ??
            playlist.tracks?.[0]?.artwork_url ??
            null;
          const isActive = currentPath === `/library/${playlist.id}`;
          return (
            <button
              key={playlist.id}
              type="button"
              onClick={() => onNavigate(`/library/${playlist.id}`)}
              onPointerEnter={() => {
                if (dragRef.current) onNavigate(`/library/${playlist.id}`);
              }}
              aria-label={label}
              aria-current={isActive ? "page" : undefined}
              data-tooltip={label}
              data-tooltip-side={tipSide}
              className="group relative flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              {/* активная обложка подсвечивается рамкой, пилюли под ней больше нет */}
              <span
                className={`flex h-full w-full items-center justify-center overflow-hidden ring-1 ring-transparent transition-ui duration-300 ${coverShape} ${
                  isActive ? "ring-white/[0.2]" : "group-hover:ring-white/[0.12]"
                }`}
              >
                {cover ? (
                  <img
                    src={cover}
                    alt=""
                    loading="lazy"
                    className="h-full w-full object-cover"
                    style={playlistCoverStyle(playlist)}
                  />
                ) : (
                  <span className="flex h-full w-full items-center justify-center bg-white/[0.06] text-text-tertiary">
                    <Icon name="music" size={14} />
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );

  // дом у начала, разделы по центру, настройки в конце
  const content = (
    <>
      {homeItem && navButton(homeItem)}
      <div className="flex-1" />
      {middleItems.map(navButton)}
      {railLibrary}
      <div className="flex-1" />
      {settingsButton}
    </>
  );

  const orientation = horizontal
    ? "flex w-full flex-row items-center gap-1 px-2 py-1.5"
    : "flex h-full w-14 flex-col items-center gap-1 px-2 py-3";
  const skin = backgroundOff ? "bg-bg-secondary" : "bg-bg-secondary/30";
  // сила размытия переменной, фильтр включает panel-blur
  const blurStyle = {
    ["--panel-blur" as string]: `${blurStrength}px`,
  } as CSSProperties;
  const blurClass = backgroundOff || blurStrength <= 0 ? "" : "panel-blur";

  // верхняя полоса: раскрывать некуда, живёт статично
  if (horizontal) {
    return (
      <aside
        onPointerDown={(e) => {
          // на горизонтальной полосе протяжку включаем только с кнопки
          if (!(e.target as HTMLElement).closest("button")) return;
          dragRef.current = true;
        }}
        style={blurStyle}
        className={`relative overflow-hidden rounded-xl ${orientation} ${skin} ${blurClass} mb-2`}
      >
        {content}
      </aside>
    );
  }

  // вертикальный рельс: ширина и зазор анимируются одной кривой, чтобы рабочая
  // область ехала без ступеньки. в покое зазора нет и она стоит симметрично.
  // скругляется сама карточка, а не обрезка: иначе на малой ширине её правые
  // углы схлопываются в тонкий блин
  return (
    <aside
      {...hoverProps}
      onPointerDown={() => {
        dragRef.current = true;
      }}
      data-state={push ? (expanded ? "open" : "closed") : undefined}
      style={blurStyle}
      className={`${railReady ? "sidebar-rail " : ""}relative h-full flex-shrink-0 overflow-hidden ${
        push && !expanded ? "mr-0 w-0" : "mr-3 w-14"
      }`}
    >
      <div
        className={`absolute left-0 top-0 bottom-0 w-14 overflow-hidden rounded-2xl ${skin} ${blurClass}`}
      >
        <div className="h-full flex w-14 flex-col items-center gap-1 px-2 py-3">
          {content}
        </div>
      </div>
    </aside>
  );
}
