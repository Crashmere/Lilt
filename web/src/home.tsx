import { useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Clock3, Disc3, Heart, Pause, Play, Shuffle, Upload } from 'lucide-react';
import { AlbumCards, Artwork, Empty } from './components';
import { nextDistinctSeed, randomSeed, shuffleItems, weightedDiverseSample, weightedSample } from './home-picks';
import { usePlaybackClock, type Player } from './player';
import { PLAYLIST_LABELS } from './playlist-kinds';
import type { Album, Artist, Library, Playlist, Track, View } from './types';
import { duration } from './utils';

const DAY = 86400000;

type ListenScore = { plays: number; seconds: number; lastPlayed: number };
type TrackTab = 'frequent' | 'played' | 'added';
type OverlookedTone = 'fav' | 'playlist' | 'stale' | 'low' | 'fresh';
type OverlookedCandidate = { track: Track; weight: number; reason: string; tone: OverlookedTone };

function listenScore(ids: string[], trackMap: Map<string, Track>): ListenScore {
  let plays = 0;
  let seconds = 0;
  let lastPlayed = 0;
  for (const id of ids) {
    const track = trackMap.get(id);
    if (!track) continue;
    plays += track.playCount || 0;
    seconds += track.playedSeconds || 0;
    if (track.lastPlayedAt) {
      const time = Date.parse(track.lastPlayedAt) || 0;
      if (time > lastPlayed) lastPlayed = time;
    }
  }
  return { plays, seconds, lastPlayed };
}

function byListenScore(a: ListenScore, b: ListenScore): number {
  return b.plays - a.plays || b.seconds - a.seconds || b.lastPlayed - a.lastPlayed;
}

function primaryArtist(artist: string): string {
  return (artist || '').split('/')[0].trim().toLocaleLowerCase();
}

function ResumeCard({ track, player }: { track: Track; player: Player }) {
  const { position } = usePlaybackClock(player);
  if (player.playRequested || position <= 2) return null;
  return <section className="resume-card"><Artwork url={track.coverUrl} /><div><span className="eyebrow">继续上次播放</span><h3>{track.title}</h3><p>{track.artist} · {duration(position)}</p></div><button className="round-play" aria-label="继续上次播放" onClick={() => player.play()}><Play size={22} fill="currentColor" /></button></section>;
}

type HomeViewProps = {
  library: Library;
  trackMap: Map<string, Track>;
  trackAddedAt: Map<string, number>;
  albumLatest: Map<string, number>;
  player: Player;
  onNavigate: (view: View) => void;
  onOpenAlbum: (album: Album) => void;
  onOpenArtist: (artist: Artist) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
  onPlay: (tracks: Track[] | string[]) => void;
  onFavorite: (track: Track) => void;
  onUpload: () => void;
  renderTracks: (tracks: Track[], key: string) => ReactNode;
};

export function HomeView({
  library,
  trackMap,
  trackAddedAt,
  albumLatest,
  player,
  onNavigate,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
  onPlay,
  onFavorite,
  onUpload,
  renderTracks,
}: HomeViewProps) {
  const [trackTab, setTrackTab] = useState<TrackTab>('frequent');
  const [playlistSeed, setPlaylistSeed] = useState(randomSeed);
  const [albumSeed, setAlbumSeed] = useState(randomSeed);
  const [artistSeed, setArtistSeed] = useState(randomSeed);
  const [trackSeed, setTrackSeed] = useState(randomSeed);
  const [overlookedSeed, setOverlookedSeed] = useState(randomSeed);
  const [rareAlbumSeed, setRareAlbumSeed] = useState(randomSeed);
  const [mountedAt] = useState(() => Date.now());

  const playlistTrackSets = useMemo(() => {
    const manual = new Set<string>();
    const any = new Set<string>();
    for (const item of library.playlists) {
      for (const id of item.trackIds) {
        any.add(id);
        if (item.kind === 'manual' || item.kind === 'smart') manual.add(id);
      }
    }
    return { manual, any };
  }, [library.playlists]);

  const playlistPool = useMemo(() => {
    const nonEmpty = library.playlists.filter(item => item.trackIds.length > 0);
    if (!nonEmpty.length) return { title: '常听歌单', hasPlays: false, pool: [] as ({ playlist: Playlist; updated: number } & ListenScore)[] };
    const scored = nonEmpty.map(playlist => ({
      playlist,
      ...listenScore(playlist.trackIds, trackMap),
      updated: Date.parse(playlist.updatedAt) || 0,
    }));
    const played = scored
      .filter(item => item.plays > 0)
      .sort((a, b) => byListenScore(a, b) || b.updated - a.updated)
      .slice(0, 12);
    if (played.length) return { title: '常听歌单', hasPlays: true, pool: played };
    return {
      title: '歌单',
      hasPlays: false,
      pool: scored.sort((a, b) => b.updated - a.updated).slice(0, 12),
    };
  }, [library.playlists, trackMap]);

  const playlistShelf = useMemo(() => {
    if (!playlistPool.pool.length) return [];
    const picked = playlistPool.hasPlays
      ? weightedSample(playlistPool.pool, 6, item => item.playlist.id, item => Math.pow(item.plays, 0.8), playlistSeed)
        .sort((a, b) => byListenScore(a, b) || b.updated - a.updated)
      : playlistPool.pool.slice(0, 6);
    return picked.map(({ playlist, plays }) => ({ playlist, plays }));
  }, [playlistPool, playlistSeed]);

  const frequentAlbumPool = useMemo(() => {
    const scored = library.albums
      .map(album => ({ album, ...listenScore(album.trackIds, trackMap), latest: albumLatest.get(album.id) || 0 }))
      .filter(item => item.plays > 0);
    const named = scored.filter(item => item.album.title && item.album.title !== '未归属专辑');
    const pool = named.length ? named : scored;
    return pool.sort((a, b) => byListenScore(a, b) || b.latest - a.latest).slice(0, 24);
  }, [library.albums, trackMap, albumLatest]);

  const frequentAlbums = useMemo(() => weightedSample(
    frequentAlbumPool,
    8,
    item => item.album.id,
    item => Math.pow(item.plays, 0.65),
    albumSeed,
  ).sort((a, b) => byListenScore(a, b) || b.latest - a.latest), [frequentAlbumPool, albumSeed]);

  const frequentAlbumPlays = useMemo(
    () => new Map(frequentAlbums.map(item => [item.album.id, item.plays])),
    [frequentAlbums],
  );

  const frequentArtistPool = useMemo(() => library.artists
    .map(artist => ({ artist, ...listenScore(artist.trackIds, trackMap) }))
    .filter(item => item.plays > 0)
    .sort((a, b) => byListenScore(a, b) || b.artist.trackCount - a.artist.trackCount)
    .slice(0, 18), [library.artists, trackMap]);

  const frequentArtists = useMemo(() => weightedSample(
    frequentArtistPool,
    6,
    item => item.artist.id,
    item => Math.pow(item.plays, 0.55),
    artistSeed,
  ).sort((a, b) => byListenScore(a, b) || b.artist.trackCount - a.artist.trackCount), [frequentArtistPool, artistSeed]);

  const frequentTrackPool = useMemo(() => library.tracks
    .filter(item => item.playCount > 0)
    .sort((a, b) => b.playCount - a.playCount || b.playedSeconds - a.playedSeconds || (Date.parse(b.lastPlayedAt) || 0) - (Date.parse(a.lastPlayedAt) || 0))
    .slice(0, 36), [library.tracks]);

  const frequentTracks = useMemo(() => weightedSample(
    frequentTrackPool,
    8,
    item => item.id,
    item => Math.pow(item.playCount, 0.65),
    trackSeed,
  ).sort((a, b) => b.playCount - a.playCount || b.playedSeconds - a.playedSeconds || (Date.parse(b.lastPlayedAt) || 0) - (Date.parse(a.lastPlayedAt) || 0)), [frequentTrackPool, trackSeed]);

  const overlookedPool = useMemo<OverlookedCandidate[]>(() => {
    const candidates: OverlookedCandidate[] = [];
    for (const track of library.tracks) {
      const plays = track.playCount || 0;
      const secs = track.playedSeconds || 0;
      const last = track.lastPlayedAt ? (Date.parse(track.lastPlayedAt) || 0) : 0;
      const days = last ? Math.floor((mountedAt - last) / DAY) : null;
      const inManual = playlistTrackSets.manual.has(track.id);
      const inAny = playlistTrackSets.any.has(track.id);

      if (plays === 0) {
        if (track.favorite) candidates.push({ track, weight: 4.0, reason: '收藏未听', tone: 'fav' });
        else if (inManual) candidates.push({ track, weight: 2.5, reason: '歌单未听', tone: 'playlist' });
        else if (inAny) candidates.push({ track, weight: 1.4, reason: '歌单未听', tone: 'playlist' });
        else candidates.push({ track, weight: secs > 0 ? 1.15 : 1.0, reason: secs > 0 ? '未完整播放' : '尚未播放', tone: 'fresh' });
      } else if (plays === 1 && (days === null || days >= 7)) {
        const weight = track.favorite ? 2.8 : inManual ? 1.8 : 1.0;
        if (days !== null && days >= 21) candidates.push({ track, weight: weight * 1.15, reason: `${days} 天未听`, tone: 'stale' });
        else candidates.push({ track, weight, reason: '仅听 1 次', tone: 'low' });
      } else if (plays > 1 && days !== null && days >= 21) {
        const weight = track.favorite ? 3.2 : inManual ? 2.2 : 1.8;
        candidates.push({ track, weight, reason: `${days} 天未听`, tone: 'stale' });
      }
    }
    return candidates;
  }, [library.tracks, mountedAt, playlistTrackSets]);

  // Freeze picked IDs per overlookedSeed so favoriting a track never reshuffles the cards mid-click.
  const frozenOverlooked = useRef<{ seed: number; items: { id: string; reason: string; tone: OverlookedTone }[] } | null>(null);
  const overlookedPicks = useMemo(() => {
    const cached = frozenOverlooked.current;
    if (cached && cached.seed === overlookedSeed && cached.items.length > 0) {
      const resolved = cached.items
        .map(entry => {
          const track = trackMap.get(entry.id);
          return track ? { track, reason: entry.reason, tone: entry.tone } : null;
        })
        .filter((item): item is { track: Track; reason: string; tone: OverlookedTone } => !!item);
      if (resolved.length >= Math.min(6, overlookedPool.length)) return resolved;
    }
    const sampled = weightedDiverseSample(
      overlookedPool,
      8,
      item => item.track.id,
      item => primaryArtist(item.track.artist),
      item => item.weight,
      overlookedSeed,
    );
    frozenOverlooked.current = {
      seed: overlookedSeed,
      items: sampled.map(item => ({ id: item.track.id, reason: item.reason, tone: item.tone })),
    };
    return sampled.map(({ track, reason, tone }) => ({ track, reason, tone }));
  }, [overlookedPool, overlookedSeed, trackMap]);

  const rareAlbumPool = useMemo(() => {
    const frequentIds = new Set(frequentAlbumPool.map(item => item.album.id));
    const list: { album: Album; plays: number; weight: number }[] = [];
    for (const album of library.albums) {
      if (album.trackCount < 2 || !album.title || album.title === '未归属专辑' || frequentIds.has(album.id)) continue;
      const { plays } = listenScore(album.trackIds, trackMap);
      if (plays > 2 || (plays > 0 && plays / album.trackCount >= 0.4)) continue;
      const hasFavorite = album.trackIds.some(id => trackMap.get(id)?.favorite);
      const hasManualPlaylist = album.trackIds.some(id => playlistTrackSets.manual.has(id));
      const sizeBoost = album.trackCount >= 6 ? 2.0 : album.trackCount >= 3 ? 1.4 : 0.85;
      const weight = sizeBoost * (hasFavorite ? 2.6 : 1.0) * (hasManualPlaylist ? 1.7 : 1.0) * (plays === 0 ? 1.15 : 1.0);
      list.push({ album, plays, weight });
    }
    return list;
  }, [library.albums, frequentAlbumPool, trackMap, playlistTrackSets]);

  const rareAlbums = useMemo(() => weightedDiverseSample(
    rareAlbumPool,
    4,
    item => item.album.id,
    item => primaryArtist(item.album.artist),
    item => item.weight,
    rareAlbumSeed,
  ), [rareAlbumPool, rareAlbumSeed]);

  const rareAlbumPlays = useMemo(
    () => new Map(rareAlbums.map(item => [item.album.id, item.plays])),
    [rareAlbums],
  );

  const recentAlbums = useMemo(() => [...library.albums]
    .sort((a, b) => (albumLatest.get(b.id) || 0) - (albumLatest.get(a.id) || 0))
    .slice(0, frequentAlbums.length ? 4 : 8), [library.albums, albumLatest, frequentAlbums.length]);

  const recentlyPlayedTracks = useMemo(() => library.tracks
    .filter(item => !!item.lastPlayedAt && (item.playCount > 0 || item.playedSeconds > 0))
    .sort((a, b) => (Date.parse(b.lastPlayedAt) || 0) - (Date.parse(a.lastPlayedAt) || 0))
    .slice(0, 8), [library.tracks]);

  const recentAddedTracks = useMemo(() => [...library.tracks]
    .sort((a, b) => (trackAddedAt.get(b.id) || 0) - (trackAddedAt.get(a.id) || 0))
    .slice(0, 8), [library.tracks, trackAddedAt]);

  const favoriteTracks = useMemo(() => library.tracks.filter(item => item.favorite), [library.tracks]);
  const unplayed = useMemo(() => library.tracks.filter(item => !item.playCount && !item.playedSeconds), [library.tracks]);
  const unheard = useMemo(() => {
    const cutoff = mountedAt - 30 * DAY;
    return library.tracks.filter(item => (item.playedSeconds > 0 || item.playCount > 0) && !!item.lastPlayedAt && (Date.parse(item.lastPlayedAt) || 0) < cutoff);
  }, [library.tracks, mountedAt]);

  if (library.tracks.length === 0) {
    return <Empty title="还没有音乐"><button className="button primary" onClick={onUpload}><Upload size={17} />上传音乐</button></Empty>;
  }

  function rerollPlaylists() {
    setPlaylistSeed(old => nextDistinctSeed(
      playlistShelf.map(item => item.playlist.id),
      seed => weightedSample(playlistPool.pool, 6, item => item.playlist.id, item => Math.pow(item.plays, 0.8), seed).map(item => item.playlist.id),
      old,
    ));
  }

  function rerollAlbums() {
    setAlbumSeed(old => nextDistinctSeed(
      frequentAlbums.map(item => item.album.id),
      seed => weightedSample(frequentAlbumPool, 8, item => item.album.id, item => Math.pow(item.plays, 0.65), seed).map(item => item.album.id),
      old,
    ));
  }

  function rerollArtists() {
    setArtistSeed(old => nextDistinctSeed(
      frequentArtists.map(item => item.artist.id),
      seed => weightedSample(frequentArtistPool, 6, item => item.artist.id, item => Math.pow(item.plays, 0.55), seed).map(item => item.artist.id),
      old,
    ));
  }

  function rerollFrequentTracks() {
    setTrackSeed(old => nextDistinctSeed(
      frequentTracks.map(item => item.id),
      seed => weightedSample(frequentTrackPool, 8, item => item.id, item => Math.pow(item.playCount, 0.65), seed).map(item => item.id),
      old,
    ));
  }

  function rerollOverlooked() {
    setOverlookedSeed(old => nextDistinctSeed(
      overlookedPicks.map(item => item.track.id),
      seed => weightedDiverseSample(overlookedPool, 8, item => item.track.id, item => primaryArtist(item.track.artist), item => item.weight, seed).map(item => item.track.id),
      old,
    ));
  }

  function rerollRareAlbums() {
    setRareAlbumSeed(old => nextDistinctSeed(
      rareAlbums.map(item => item.album.id),
      seed => weightedDiverseSample(rareAlbumPool, 4, item => item.album.id, item => primaryArtist(item.album.artist), item => item.weight, seed).map(item => item.album.id),
      old,
    ));
  }

  const availableTabs: { key: TrackTab; label: string; title: string; linkLabel: string; target: View; tracks: Track[] }[] = [];
  if (frequentTracks.length) availableTabs.push({ key: 'frequent', label: '常听', title: '常听曲目', linkLabel: '听歌统计', target: { kind: 'stats' }, tracks: frequentTracks });
  if (recentlyPlayedTracks.length) availableTabs.push({ key: 'played', label: '最近播放', title: '最近播放', linkLabel: '全部记录', target: { kind: 'history' }, tracks: recentlyPlayedTracks });
  availableTabs.push({ key: 'added', label: '最近加入', title: '最近曲目', linkLabel: '音乐库', target: { kind: 'library' }, tracks: recentAddedTracks });
  const activeTab = availableTabs.find(item => item.key === trackTab) || availableTabs[0];
  const overlookedIds = overlookedPicks.map(item => item.track.id);

  const recentAlbumsSection = <section className="home-section">
    <div className="section-heading">
      <h2>最近加入</h2>
      <button className="text-button" onClick={() => onNavigate({ kind: 'albums' })}>全部专辑<ChevronRight size={15} /></button>
    </div>
    {recentAlbums.length ? <AlbumCards albums={recentAlbums} onOpen={onOpenAlbum} onPlay={onPlay} /> : renderTracks(recentAddedTracks.slice(0, 6), 'home-fallback')}
  </section>;

  return <>
    {player.track && !player.playRequested && <ResumeCard track={player.track} player={player} />}
    {playlistShelf.length > 0 && <section className="home-section">
      <div className="section-heading">
        <h2>{playlistPool.title}</h2>
        <div className="section-actions">
          {playlistPool.hasPlays && playlistPool.pool.length > 6 && <button className="text-button" onClick={rerollPlaylists}><Shuffle size={13} />换一批</button>}
          <button className="text-button" onClick={() => onNavigate({ kind: 'playlists' })}>全部歌单<ChevronRight size={15} /></button>
        </div>
      </div>
      <div className="home-playlist-grid">
        {playlistShelf.map(({ playlist, plays }) => <article className="home-playlist-card" key={playlist.id}>
          <button className="home-playlist-open" onClick={() => onOpenPlaylist(playlist)}>
            <Artwork url={playlist.coverUrl} title={playlist.name} />
            <div className="home-playlist-meta">
              <h3>{playlist.name}</h3>
              <p>{playlist.kind !== 'manual' ? `${PLAYLIST_LABELS[playlist.kind]} · ` : ''}{playlist.trackIds.length} 首</p>
              {plays > 0 && <small>{plays} 次播放</small>}
            </div>
          </button>
          <button className="home-playlist-play" onClick={() => onPlay(playlist.trackIds)} aria-label={`播放歌单 ${playlist.name}`} title={`播放歌单 ${playlist.name}`}>
            <Play size={16} fill="currentColor" />
          </button>
        </article>)}
      </div>
    </section>}
    {frequentAlbums.length > 0 ? <section className="home-section">
      <div className="section-heading">
        <h2>常听专辑</h2>
        <div className="section-actions">
          {frequentAlbumPool.length > 8 && <button className="text-button" onClick={rerollAlbums}><Shuffle size={13} />换一批</button>}
          <button className="text-button" onClick={() => onNavigate({ kind: 'albums' })}>全部专辑<ChevronRight size={15} /></button>
        </div>
      </div>
      <AlbumCards
        albums={frequentAlbums.map(item => item.album)}
        onOpen={onOpenAlbum}
        onPlay={onPlay}
        meta={item => <><strong className="album-plays">{frequentAlbumPlays.get(item.id)} 次播放</strong> · {item.trackCount} 首</>}
      />
    </section> : recentAlbumsSection}
    {overlookedPicks.length > 0 && <section className="home-section">
      <div className="section-heading">
        <h2>少听推荐</h2>
        <div className="section-actions">
          <button className="text-button" onClick={() => onPlay(overlookedIds)}><Play size={13} fill="currentColor" />播放全部</button>
          {overlookedPool.length > 8 && <button className="text-button" onClick={rerollOverlooked}><Shuffle size={13} />换一批</button>}
        </div>
      </div>
      <div className="home-rediscover-grid">
        {overlookedPicks.map(({ track, reason, tone }, index) => {
          const current = player.trackId === track.id;
          const pausable = current && player.playRequested;
          return <article className={`home-rediscover-card ${current ? 'current' : ''}`} key={track.id}>
            <button className="home-rediscover-open" onClick={() => {
              if (!current) player.begin(overlookedIds, index);
              else if (pausable) player.pause();
              else player.play();
            }}>
              <div className="home-rediscover-art">
                <Artwork url={track.coverUrl} title={track.title} />
                <span className="home-rediscover-play" aria-hidden="true">{pausable ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}</span>
              </div>
              <div className="home-rediscover-meta">
                <strong>{track.title || track.originalName}</strong>
                <p>{track.artist}{track.album && track.album !== '未归属专辑' ? ` · ${track.album}` : ''}</p>
              </div>
            </button>
            <span className={`home-rediscover-tag tone-${tone}`}>{reason}</span>
            <button className={`icon-button ${track.favorite ? 'accent' : ''}`} aria-label={track.favorite ? `取消收藏 ${track.title}` : `收藏 ${track.title}`} onClick={() => onFavorite(track)}>
              <Heart size={16} fill={track.favorite ? 'currentColor' : 'none'} />
            </button>
          </article>;
        })}
      </div>
    </section>}
    {rareAlbums.length > 0 && <section className="home-section">
      <div className="section-heading">
        <h2>少听专辑</h2>
        <div className="section-actions">
          {rareAlbumPool.length > 4 && <button className="text-button" onClick={rerollRareAlbums}><Shuffle size={13} />换一批</button>}
          <button className="text-button" onClick={() => onNavigate({ kind: 'albums' })}>全部专辑<ChevronRight size={15} /></button>
        </div>
      </div>
      <AlbumCards
        albums={rareAlbums.map(item => item.album)}
        onOpen={onOpenAlbum}
        onPlay={onPlay}
        meta={item => {
          const plays = rareAlbumPlays.get(item.id) || 0;
          return <><span className="album-rare-meta">{plays === 0 ? '尚未播放' : `仅听 ${plays} 次`}</span> · {item.trackCount} 首</>;
        }}
      />
    </section>}
    {frequentArtists.length > 0 && <section className="home-section">
      <div className="section-heading">
        <h2>常听艺术家</h2>
        <div className="section-actions">
          {frequentArtistPool.length > 6 && <button className="text-button" onClick={rerollArtists}><Shuffle size={13} />换一批</button>}
          <button className="text-button" onClick={() => onNavigate({ kind: 'artists' })}>全部艺术家<ChevronRight size={15} /></button>
        </div>
      </div>
      <div className="home-artist-grid">
        {frequentArtists.map(({ artist, plays }) => <article className="home-artist-card" key={artist.id}>
          <div className="home-artist-art">
            <button className="art-open" onClick={() => onOpenArtist(artist)} aria-label={`查看艺术家 ${artist.name}`}>
              <Artwork url={artist.coverUrl} title={artist.name} className="round" size={480} />
            </button>
            <button className="art-play" onClick={() => onPlay(artist.trackIds)} aria-label={`播放艺术家 ${artist.name}`}>
              <Play size={18} fill="currentColor" />
            </button>
          </div>
          <button className="home-artist-name" onClick={() => onOpenArtist(artist)}>{artist.name}</button>
          <span>{plays} 次播放</span>
        </article>)}
      </div>
    </section>}
    <div className="discovery-grid">
      <button className="discovery-card favorites-discovery" disabled={!favoriteTracks.length} onClick={() => onPlay(shuffleItems(favoriteTracks))}><Heart size={31} strokeWidth={1.3} /><div><h3>收藏常听</h3><p>{library.stats.favoriteTracks} 首收藏</p></div><Play size={19} fill="currentColor" /></button>
      <button className="discovery-card" disabled={!unplayed.length} onClick={() => onPlay(shuffleItems(unplayed))}><Disc3 size={31} strokeWidth={1.3} /><div><h3>尚未播放</h3><p>{unplayed.length} 首待听</p></div><Play size={19} fill="currentColor" /></button>
      <button className="discovery-card" disabled={!unheard.length} onClick={() => onPlay(shuffleItems(unheard))}><Clock3 size={31} strokeWidth={1.3} /><div><h3>久未重听</h3><p>超过 30 天未听 · {unheard.length} 首</p></div><Play size={19} fill="currentColor" /></button>
    </div>
    <section className="home-section">
      <div className="section-heading home-tracks-heading">
        <div className="home-tracks-title">
          <h2>{activeTab.title}</h2>
          {availableTabs.length > 1 && <div className="home-track-tabs" role="group" aria-label="首页曲目视图">
            {availableTabs.map(tab => <button key={tab.key} className={activeTab.key === tab.key ? 'active' : ''} aria-pressed={activeTab.key === tab.key} onClick={() => setTrackTab(tab.key)}>{tab.label}</button>)}
          </div>}
        </div>
        <div className="section-actions">
          {activeTab.key === 'frequent' && frequentTrackPool.length > 8 && <button className="text-button" onClick={rerollFrequentTracks}><Shuffle size={13} />换一批</button>}
          <button className="text-button" onClick={() => onNavigate(activeTab.target)}>{activeTab.linkLabel}<ChevronRight size={15} /></button>
        </div>
      </div>
      {renderTracks(activeTab.tracks, `home-${activeTab.key}`)}
    </section>
    {frequentAlbums.length > 0 && recentAlbumsSection}
  </>;
}
