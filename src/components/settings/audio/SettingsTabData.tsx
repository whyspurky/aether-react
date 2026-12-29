import { useState } from "react";
import { Icon } from "@components/ui/Icon";
import { open } from "@tauri-apps/plugin-dialog";
import { ConfirmModal } from "../../ui/ConfirmModal";
import { useStore } from "@store/store";
import { api } from "@lib/api";
import { clearTauriStorage } from "@lib/store/tauriStorage";
import { SettingsCard, SettingsRow, SettingsStat } from "../SettingsUi";

type ConfirmKind = "cache" | "history" | "favorites";

const CONFIRM_MESSAGES: Record<
  ConfirmKind,
  { title: string; message: string }
> = {
  cache: {
    title: "очистка кеша",
    message:
      "вы уверены, что хотите полностью очистить кеш? будут удалены история, избранное и все плейлисты. настройки громкости сохранятся.",
  },
  history: {
    title: "очистка истории",
    message: "вы уверены, что хотите очистить историю прослушиваний?",
  },
  favorites: {
    title: "очистка избранного",
    message: "вы уверены, что хотите очистить избранное?",
  },
};

export function SettingsTabData() {
  const clearHistory = useStore((s) => s.clearHistory);
  const clearFavorites = useStore((s) => s.clearFavorites);
  const favorites = useStore((s) => s.library.favorites);
  const history = useStore((s) => s.library.history);
  const playlists = useStore((s) => s.library.playlists);

  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);

  const handleConfirm = async () => {
    if (confirm === "cache") {
      useStore.setState({
        library: {
          favorites: [],
          history: [],
          playlists: [],
        },
      });
      await clearTauriStorage();
      await api.libraryClear();
    } else if (confirm === "history") {
      clearHistory();
    } else if (confirm === "favorites") {
      clearFavorites();
    }
    setConfirm(null);
  };

  const handleOpenStorage = async () => {
    try {
      await open({ directory: true, title: "папка aether" });
    } catch {}
  };

  return (
    <div className="flex flex-col gap-4">
      {/* статистика */}
      <SettingsCard
        icon="chart-line"
        title="ваша статистика"
        hint="локально на этом устройстве"
        bodyClassName="grid grid-cols-3 gap-2 p-4"
      >
        <SettingsStat
          icon="heart"
          label="избранное"
          value={favorites.length}
          hint="треков"
          accent={favorites.length > 0}
        />
        <SettingsStat
          icon="history"
          label="в истории"
          value={history.length}
          hint="прослушано"
          accent={history.length > 0}
        />
        <SettingsStat
          icon="folder"
          label="плейлистов"
          value={playlists.length}
          hint="списков"
          accent={playlists.length > 0}
        />
      </SettingsCard>

      {/* очистка данных */}
      <SettingsCard
        icon="x-circle"
        title="очистка данных"
        hint="удаляет записи на этом устройстве"
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          icon="history"
          title="очистить историю"
          hint={`${history.length} треков в истории`}
          onClick={() => setConfirm("history")}
          right={
            <Icon
              name="chevron-right"
              size={16}
              className="text-[var(--text-tertiary)] transition-ui duration-200 group-hover:translate-x-0.5 group-hover:text-[var(--accent-primary)]"
            />
          }
        />

        <SettingsRow
          icon="heart"
          title="очистить избранное"
          hint={`${favorites.length} треков в избранном`}
          onClick={() => setConfirm("favorites")}
          right={
            <Icon
              name="chevron-right"
              size={16}
              className="text-[var(--text-tertiary)] transition-ui duration-200 group-hover:translate-x-0.5 group-hover:text-[var(--accent-primary)]"
            />
          }
        />

        <SettingsRow
          icon="trash-2"
          title="полная очистка кеша"
          hint="история, избранное, плейлисты"
          danger
          onClick={() => setConfirm("cache")}
          right={
            <Icon
              name="chevron-right"
              size={16}
              className="text-red-400 transition-ui duration-200 group-hover:translate-x-0.5"
            />
          }
        />
      </SettingsCard>

      {/* хранилище */}
      <SettingsCard
        icon="package"
        title="хранилище данных"
        hint="настройки сохраняются локально"
        bodyClassName="space-y-2.5 px-5 py-4"
      >
        <div className="flex items-center gap-2.5 rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
          <Icon
            name="folder"
            size={14}
            className="flex-shrink-0 text-[var(--text-tertiary)]"
          />
          <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-secondary">
            %LOCALAPPDATA%\com.aether.desktop\
          </code>
        </div>

        <button
          type="button"
          onClick={handleOpenStorage}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-border-subtle bg-white/[0.04] px-3 py-2.5 text-xs text-text-secondary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.99]"
        >
          <Icon
            name="external-link"
            size={12}
            className="text-[var(--text-tertiary)]"
          />
          открыть папку данных
        </button>
      </SettingsCard>

      <ConfirmModal
        isOpen={confirm !== null}
        title={confirm ? CONFIRM_MESSAGES[confirm].title : ""}
        message={confirm ? CONFIRM_MESSAGES[confirm].message : ""}
        confirmText="очистить"
        onConfirm={handleConfirm}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
