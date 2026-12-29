import { useEffect, useMemo, useState } from 'react';
import { HomeHero } from '@components/home/HomeHero';
import { RecentTracks } from '@components/home/RecentTracks';
import { MixesRail, mixDisplayName } from '@components/home/MixesRail';
import { usePlaylistDrawer } from '@components/playlist/PlaylistDrawerProvider';
import { useStore } from '@store/store';
import { hasProfileSeeds } from '@store/slices/profile';
import { useProxyReady } from '@hooks/app/useProxySync';
import type { Mix, RecBucket } from '@lib/api/recommend';
import type { Playlist, Track } from '@store/types';

const TAB_ORDER: RecBucket[] = ['wave', 'fresh', 'same_artist', 'adjacent', 'same_vibe', 'other'];
const TAB_LABELS: Record<RecBucket, string> = {
  wave: 'Для вас',
  fresh: 'Новые находки',
  same_artist: 'Любимые артисты',
  adjacent: 'Новые имена',
  same_vibe: 'Похожая атмосфера',
  other: 'Ещё из волны',
};
const MIN_TAB_TRACKS = 3;
const MAX_TABS = 3;

export default function HomePage() {
  const wave = useStore((s) => s.recs.wave);
  const mixes = useStore((s) => s.recs.mixes);
  const history = useStore((s) => s.library.history);
  const profileVersion = useStore((s) => s.profile.version);
  const hasSeeds = useStore((s) => hasProfileSeeds(s.profile));
  const loadWave = useStore((s) => s.loadWave);
  const loadMixes = useStore((s) => s.loadMixes);
  const dropWaveTrack = useStore((s) => s.dropWaveTrack);
  const playTrack = useStore((s) => s.playTrack);
  const { openPlaylist } = usePlaylistDrawer();
  const proxyReady = useProxyReady();
  const [selectedTab, setSelectedTab] = useState<RecBucket>('wave');

  // волна и миксы сами решают, пора ли обновляться: по ttl или по событиям профиля
  useEffect(() => {
    if (!hasSeeds || !proxyReady) return;
    void loadWave();
  }, [loadWave, profileVersion, hasSeeds, proxyReady]);

  // миксы не соревнуются с волной за сеть: запускаем их, когда она уже не грузится
  useEffect(() => {
    if (!hasSeeds || !proxyReady || wave.loading) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!cancelled) void loadMixes();
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hasSeeds, profileVersion, wave.loading, loadMixes, proxyReady]);

  const waveTracks = useMemo(() => [...wave.tracks, ...wave.buffer], [wave.tracks, wave.buffer]);

  const tabs = useMemo(() => {
    const byId = new Map(waveTracks.map((track) => [track.id, track]));
    return TAB_ORDER.map((id) => {
      const section = wave.sections.find((item) => item.id === id);
      const tracks = (section?.trackIds ?? [])
        .map((trackId) => byId.get(trackId))
        .filter((track): track is Track => Boolean(track));
      return { id, label: TAB_LABELS[id], tracks };
    })
      .filter((tab) => tab.tracks.length >= MIN_TAB_TRACKS)
      .slice(0, MAX_TABS);
  }, [wave.sections, waveTracks]);

  const activeTab = tabs.find((tab) => tab.id === selectedTab) ?? tabs[0];
  const activeTracks = activeTab?.tracks.length ? activeTab.tracks : wave.tracks;

  const playWave = () => {
    if (!activeTracks.length) return;
    const activeIds = new Set(activeTracks.map((track) => track.id));
    const queue = [...activeTracks, ...waveTracks.filter((track) => !activeIds.has(track.id))];
    const label = activeTab ? `Моя волна · ${activeTab.label}` : 'Моя волна';
    void playTrack(queue[0], queue, 0, label);
  };

  const titleOfMix = (mix: Mix) => mixDisplayName(mix);

  const playMix = (mix: Mix) => {
    if (mix.tracks.length) void playTrack(mix.tracks[0], mix.tracks, 0, titleOfMix(mix));
  };

  const openMix = (mix: Mix) => {
    const title = titleOfMix(mix);
    const playlist: Playlist = {
      id: mix.id,
      name: title,
      title,
      tracks: mix.tracks,
      track_count: mix.tracks.length,
      artwork_url: mix.tracks[0]?.artwork_url || mix.tracks[0]?.user?.avatar_url,
    };
    openPlaylist(playlist, { tracks: mix.tracks, local: true });
  };

  return (
    <div data-scroll-fade className="flex-1 min-h-0 overflow-auto scrollbar-hidden overscroll-contain">
      <div className="flex w-full flex-col gap-8">
        <HomeHero
          tabs={tabs.map(({ id, label }) => ({ id, label }))}
          activeTabId={activeTab?.id ?? ''}
          onSelectTab={(id) => setSelectedTab(id as RecBucket)}
          tracks={activeTracks}
          loading={wave.loading}
          error={wave.error}
          hasSeeds={hasSeeds}
          onPlay={playWave}
          onRefresh={() => void loadWave(true)}
          onDrop={(trackId) => void dropWaveTrack(trackId)}
        />

        <MixesRail
          mixes={mixes.mixes}
          loading={mixes.loading}
          error={mixes.error}
          hasSeeds={hasSeeds}
          onOpen={openMix}
          onPlay={playMix}
          onRetry={() => void loadMixes(true)}
        />

        <RecentTracks tracks={history} />
      </div>
    </div>
  );
}
