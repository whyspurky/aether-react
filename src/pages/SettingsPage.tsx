import { useEffect, useRef, useState } from "react";
import { useStore } from "@store/store";
import { api } from "@lib/api";
import { normalizeQuery, searchSettings, type SettingsEntry } from "@lib/settingsSearch";
import { SETTINGS_ENTRIES } from "@lib/settingsEntries";
import { ProxySettings } from "@components/proxy/ProxySettings";
import {
  SettingsSidebar,
  type AppearanceSection,
  type AudioSection,
  type SettingsTab,
} from "@components/settings/SettingsSidebar";
import { SettingsSearchResults } from "@components/settings/SettingsSearch";
import { SettingsTabData } from "@/components/settings/audio/SettingsTabData";
import { SettingsTabAudio } from "@/components/settings/audio/SettingsTabAudio";
import { SettingsTabAppearance } from "@components/settings/SettingsTabAppearance";
import { SettingsTabPerformance } from "@components/settings/SettingsTabPerformance";
import { SettingsTabAbout } from "@components/settings/SettingsTabAbout";
import { SettingsTabBinds } from "@components/settings/SettingsTabBinds";
import { SettingsTabIntegrations } from "@components/settings/SettingsTabIntegrations";
import { SettingsTabAccount } from "@components/settings/SettingsTabAccount";

export default function SettingsPage() {
  // раздел и прокрутка живут в сторе: возврат на страницу открывает то же место
  const activeTab = useStore((s) => s.settingsTab);
  const setActiveTab = useStore((s) => s.setSettingsTab);
  const audioSection = useStore((s) => s.settingsAudioSection);
  const setAudioSection = useStore((s) => s.setSettingsAudioSection);
  const appearanceSection = useStore((s) => s.settingsAppearanceSection);
  const setAppearanceSection = useStore((s) => s.setSettingsAppearanceSection);
  const savedScroll = useStore((s) => s.settingsScroll);
  const setSavedScroll = useStore((s) => s.setSettingsScroll);
  const [searchQuery, setSearchQuery] = useState("");
  const searching = searchQuery.trim() !== "";

  const scrollRef = useRef<HTMLElement>(null);
  const restoreRef = useRef(false);
  const saveTimerRef = useRef(0);
  const zapretStatus = useStore((s) => s.proxy.zapret.status);
  const setZapretStatus = useStore((s) => s.setZapretStatus);

  useEffect(() => {
    if (activeTab !== "proxy") return;
    (async () => {
      try {
        const s = await api.zapretStatus();
        setZapretStatus(s);
      } catch {}
    })();
  }, [setZapretStatus, activeTab]);

  // восстановление после монтирования: контент успевает отрисоваться,
  // поэтому ждём два кадра, иначе scrollTop срезается до высоты лейаута
  useEffect(() => {
    if (restoreRef.current) return;
    restoreRef.current = true;
    const node = scrollRef.current;
    if (!node || savedScroll <= 0) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        node.scrollTop = savedScroll;
      });
    });
    return () => {
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
    };
  }, [savedScroll]);

  // запись прокрутки с задержкой: скролл не должен дёргать стор каждый кадр
  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const value = node.scrollTop;
    window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => setSavedScroll(value), 200);
  };

  // смена раздела это новое место: прокрутка начинается сверху
  // и поиск закрывается, иначе пользователь останется в выдаче
  const changeTab = (tab: SettingsTab) => {
    setSearchQuery("");
    if (tab !== activeTab) {
      setSavedScroll(0);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    setActiveTab(tab);
  };

  const changeAudioSection = (section: AudioSection) => {
    setSearchQuery("");
    if (section !== audioSection) {
      setSavedScroll(0);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    setAudioSection(section);
  };

  const changeAppearanceSection = (section: AppearanceSection) => {
    setSearchQuery("");
    if (section !== appearanceSection) {
      setSavedScroll(0);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    setAppearanceSection(section);
  };

  // подсветка найденного блока: акцентное кольцо гаснет через пару секунд
  const flashTarget = (element: HTMLElement) => {
    element.style.transition = "box-shadow 400ms ease-out";
    element.style.boxShadow =
      "inset 0 0 0 2px color-mix(in srgb, var(--accent-primary) 70%, transparent)";
    window.setTimeout(() => {
      element.style.boxShadow = "inset 0 0 0 2px transparent";
    }, 1600);
    window.setTimeout(() => {
      element.style.boxShadow = "";
      element.style.transition = "";
    }, 2100);
  };

  // попадание в настройку после перехода: карточки и строки помечены
  // data-settings-title, точное совпадение важнее совпадения по тексту
  const scrollToEntry = (entry: SettingsEntry) => {
    const main = scrollRef.current;
    if (!main) return;

    const wanted = normalizeQuery(entry.title);
    const firstWord = wanted.split(" ")[0];
    const items = Array.from(
      main.querySelectorAll<HTMLElement>("[data-settings-item]"),
    );
    let target: HTMLElement | null = null;
    let bestScore = 0;

    for (const item of items) {
      const title = normalizeQuery(item.dataset.settingsTitle ?? "");
      const text = normalizeQuery(item.textContent ?? "");
      let score = 0;
      if (title && title === wanted) score = 100;
      else if (title && wanted.startsWith(title)) score = 80 + title.length;
      else if (text.includes(wanted)) score = 60;
      else if (firstWord.length >= 4 && text.includes(firstWord)) {
        score = 30 + firstWord.length;
      }
      if (score > bestScore) {
        bestScore = score;
        target = item;
      }
    }

    if (!target) {
      main.scrollTop = 0;
      return;
    }

    // блок ниже видимой части: прижимаем страницу к низу, но не дальше
    // максимума прокрутки, чтобы настройка была видна целиком
    const margin = 24;
    const mainRect = main.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const maxScroll = Math.max(0, main.scrollHeight - main.clientHeight);

    if (rect.top < mainRect.top + margin) {
      main.scrollTop = Math.max(
        0,
        main.scrollTop + rect.top - mainRect.top - margin,
      );
    } else if (rect.bottom > mainRect.bottom - margin) {
      main.scrollTop = Math.min(
        maxScroll,
        main.scrollTop + rect.bottom - mainRect.bottom + margin,
      );
    }

    flashTarget(target);
  };

  // переход из поиска: сразу в нужный раздел и подпункт, содержимое с начала
  const openEntry = (entry: SettingsEntry) => {
    setSearchQuery("");
    setSavedScroll(0);
    setActiveTab(entry.tab);
    if (entry.tab === "audio" && entry.section) {
      setAudioSection(entry.section as AudioSection);
    }
    if (entry.tab === "appearance" && entry.section) {
      setAppearanceSection(entry.section as AppearanceSection);
    }
    // прокрутку считаем после кадра: пока выдача открыта, main скрыт,
    // а при смене раздела содержимое перемонтируется
    requestAnimationFrame(() => {
      requestAnimationFrame(() => scrollToEntry(entry));
    });
  };

  const openFirstHit = () => {
    const first = searchSettings(searchQuery, SETTINGS_ENTRIES).hits[0];
    if (first) openEntry(first.entry);
  };

  return (
    <div className="relative -mx-4 -mt-4 flex flex-1 min-h-0 overflow-hidden">
      <SettingsSidebar
        activeTab={activeTab}
        audioSection={audioSection}
        onAudioSectionChange={changeAudioSection}
        appearanceSection={appearanceSection}
        onAppearanceSectionChange={changeAppearanceSection}
        zapretRunning={zapretStatus === "running"}
        onChange={changeTab}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onSearchOpenFirst={openFirstHit}
      />

      <main
        ref={scrollRef}
        data-scroll-fade
        onScroll={handleScroll}
        className={`relative z-10 flex-1 overflow-auto p-6 scrollbar-hidden overscroll-contain ${
          searching ? "hidden" : ""
        }`}
      >
        <div
          key={activeTab === 'audio' ? 'audio' : `${activeTab}-${appearanceSection}`}
          className={`mx-auto max-w-3xl ${activeTab === 'audio' ? '' : 'animate-settings-in'}`}
        >
          <div>
            {activeTab === "account" && <SettingsTabAccount />}
            {activeTab === "data" && <SettingsTabData />}
            {activeTab === "audio" && (
              <SettingsTabAudio section={audioSection} />
            )}
            {activeTab === "appearance" && (
              <SettingsTabAppearance section={appearanceSection} />
            )}
            {activeTab === "performance" && <SettingsTabPerformance />}
            {activeTab === "proxy" && <ProxySettings />}
            {activeTab === "binds" && <SettingsTabBinds />}
            {activeTab === "integrations" && <SettingsTabIntegrations />}
            {activeTab === "about" && <SettingsTabAbout />}
          </div>
        </div>
      </main>

      {searching && (
        <SettingsSearchResults query={searchQuery} onOpen={openEntry} />
      )}
    </div>
  );
}
