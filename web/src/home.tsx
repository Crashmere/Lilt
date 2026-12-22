import { useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, Clock3, Disc3, Heart, Play, Upload } from 'lucide-react';
import { AlbumCards, Artwork, Empty } from './components';
import { usePlaybackClock, type Player } from './player';
import { PLAYLIST_LABELS } from './playlist-kinds';
import type { Album, Artist, Library, Playlist, Track, View } from './types';
import { duration } from './utils';

type ListenScore = { plays: number; seconds: number; lastPlayed: number };
type TrackTab = 'frequent' | 'played' | 'added';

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
  onUpload,
  renderTracks,
}: HomeViewProps) {
  const [trackTab, setTrackTab] = useState<TrackTab>('frequent');

  const playlistShelf = useMemo(() => {
    const nonEmpty = library.playlists.filter(item => item.trackIds.length > 0);
    if (!nonEmpty.length) return { title: '常听歌单', items: [] as { playlist: Playlist; plays: number }[] };
    const scored = nonEmpty.map(playlist => ({
      playlist,
      ...listenScore(playlist.trackIds, trackMap),
      updated: Date.parse(playlist.updatedAt) || 0,
    }));
    const played = scored
      .filter(item => item.plays > 0)
      .sort((a, b) => byListenScore(a, b) || b.updated - a.updated)
      .slice(0, 6);
    if (played.length) return { title: '常听歌单', items: played.map(({ playlist, plays }) => ({ playlist, plays })) };
    return {
      title: '歌单',
      items: scored.sort((a, b) => b.updated - a.updated).slice(0, 6).map(({ playlist }) => ({ playlist, plays: 0 })),
    };
  }, [library.playlists, trackMap]);

  const frequentAlbums = useMemo(() => {
    const scored = library.albums
      .map(album => ({ album, ...listenScore(album.trackIds, trackMap), latest: albumLatest.get(album.id) || 0 }))
      .filter(item => item.plays > 0);
    const named = scored.filter(item => item.album.title && item.album.title !== '未归属专辑');
    const pool = named.length ? named : scored;
    return pool.sort((a, b) => byListenScore(a, b) || b.latest - a.latest).slice(0, 8);
  }, [library.albums, trackMap, albumLatest]);

  const frequentAlbumPlays = useMemo(
    () => new Map(frequentAlbums.map(item => [item.album.id, item.plays])),
    [frequentAlbums],
  );

  const frequentArtists = useMemo(() => library.artists
    .map(artist => ({ artist, ...listenScore(artist.trackIds, trackMap) }))
    .filter(item => item.plays > 0)
    .sort((a, b) => byListenScore(a, b) || b.artist.trackCount - a.artist.trackCount)
    .slice(0, 6), [library.artists, trackMap]);

  const recentAlbums = useMemo(() => [...library.albums]
    .sort((a, b) => (albumLatest.get(b.id) || 0) - (albumLatest.get(a.id) || 0))
    .slice(0, frequentAlbums.length ? 4 : 8), [library.albums, albumLatest, frequentAlbums.length]);

  const frequentTracks = useMemo(() => library.tracks
    .filter(item => item.playCount > 0)
    .sort((a, b) => b.playCount - a.playCount || b.playedSeconds - a.playedSeconds || (Date.parse(b.lastPlayedAt) || 0) - (Date.parse(a.lastPlayedAt) || 0))
    .slice(0, 8), [library.tracks]);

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
    const cutoff = Date.now() - 30 * 86400000;
    return library.tracks.filter(item => (item.playedSeconds > 0 || item.playCount > 0) && !!item.lastPlayedAt && (Date.parse(item.lastPlayedAt) || 0) < cutoff);
  }, [library.tracks]);

  if (library.tracks.length === 0) {
    return <Empty title="还没有音乐"><button className="button primary" onClick={onUpload}><Upload size={17} />上传音乐</button></Empty>;
  }

  const availableTabs: { key: TrackTab; label: string; title: string; linkLabel: string; target: View; tracks: Track[] }[] = [];
  if (frequentTracks.length) availableTabs.push({ key: 'frequent', label: '常听', title: '常听曲目', linkLabel: '听歌统计', target: { kind: 'stats' }, tracks: frequentTracks });
  if (recentlyPlayedTracks.length) availableTabs.push({ key: 'played', label: '最近播放', title: '最近播放', linkLabel: '全部记录', target: { kind: 'history' }, tracks: recentlyPlayedTracks });
  availableTabs.push({ key: 'added', label: '最近加入', title: '最近曲目', linkLabel: '音乐库', target: { kind: 'library' }, tracks: recentAddedTracks });
  const activeTab = availableTabs.find(item => item.key === trackTab) || availableTabs[0];

  const recentAlbumsSection = <section className="home-section">
    <div className="section-heading">
      <h2>最近加入</h2>
      <button className="text-button" onClick={() => onNavigate({ kind: 'albums' })}>全部专辑<ChevronRight size={15} /></button>
    </div>
    {recentAlbums.length ? <AlbumCards albums={recentAlbums} onOpen={onOpenAlbum} onPlay={onPlay} /> : renderTracks(recentAddedTracks.slice(0, 6), 'home-fallback')}
  </section>;

  return <>
    {player.track && !player.playRequested && <ResumeCard track={player.track} player={player} />}
    {playlistShelf.items.length > 0 && <section className="home-section">
      <div className="section-heading">
        <h2>{playlistShelf.title}</h2>
        <button className="text-button" onClick={() => onNavigate({ kind: 'playlists' })}>全部歌单<ChevronRight size={15} /></button>
      </div>
      <div className="home-playlist-grid">
        {playlistShelf.items.map(({ playlist, plays }) => <article className="home-playlist-card" key={playlist.id}>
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
        <button className="text-button" onClick={() => onNavigate({ kind: 'albums' })}>全部专辑<ChevronRight size={15} /></button>
      </div>
      <AlbumCards
        albums={frequentAlbums.map(item => item.album)}
        onOpen={onOpenAlbum}
        onPlay={onPlay}
        meta={item => <><strong className="album-plays">{frequentAlbumPlays.get(item.id)} 次播放</strong> · {item.trackCount} 首</>}
      />
    </section> : recentAlbumsSection}
    {frequentArtists.length > 0 && <section className="home-section">
      <div className="section-heading">
        <h2>常听艺术家</h2>
        <button className="text-button" onClick={() => onNavigate({ kind: 'artists' })}>全部艺术家<ChevronRight size={15} /></button>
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
      <button className="discovery-card favorites-discovery" disabled={!favoriteTracks.length} onClick={() => onPlay(favoriteTracks)}><Heart size={31} strokeWidth={1.3} /><div><h3>收藏常听</h3><p>{library.stats.favoriteTracks} 首收藏</p></div><Play size={19} fill="currentColor" /></button>
      <button className="discovery-card" disabled={!unplayed.length} onClick={() => onPlay(unplayed)}><Disc3 size={31} strokeWidth={1.3} /><div><h3>尚未播放</h3><p>{unplayed.length} 首待听</p></div><Play size={19} fill="currentColor" /></button>
      <button className="discovery-card" disabled={!unheard.length} onClick={() => onPlay(unheard)}><Clock3 size={31} strokeWidth={1.3} /><div><h3>久未重听</h3><p>超过 30 天未听 · {unheard.length} 首</p></div><Play size={19} fill="currentColor" /></button>
    </div>
    <section className="home-section">
      <div className="section-heading home-tracks-heading">
        <div className="home-tracks-title">
          <h2>{activeTab.title}</h2>
          {availableTabs.length > 1 && <div className="home-track-tabs" role="group" aria-label="首页曲目视图">
            {availableTabs.map(tab => <button key={tab.key} className={activeTab.key === tab.key ? 'active' : ''} aria-pressed={activeTab.key === tab.key} onClick={() => setTrackTab(tab.key)}>{tab.label}</button>)}
          </div>}
        </div>
        <button className="text-button" onClick={() => onNavigate(activeTab.target)}>{activeTab.linkLabel}<ChevronRight size={15} /></button>
      </div>
      {renderTracks(activeTab.tracks, `home-${activeTab.key}`)}
    </section>
    {frequentAlbums.length > 0 && recentAlbumsSection}
  </>;
}
