import { startTransition, useCallback, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { ArrowLeft, BarChart3, ChevronRight, Clock3, Disc3, Download, Heart, House, LibraryBig, ListMusic, LoaderCircle, Menu, MoreHorizontal, Music2, Play, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, Trash2, Upload, UsersRound, Video, WifiOff, X } from 'lucide-react';
import { ApiError, json, messageOf, readLibrary, request, trackURL, API } from './api';
import { AlbumCards, Artwork, Empty, Modal, Pill, PlaylistCards, TrackPlaylists, TrackTable, type BulkTrackAction } from './components';
import { ArtistBrowser } from './artists';
import { HistoryView, StatsView } from './insights';
import { LibraryFilterModal } from './library-filter-modal';
import { activeFilterColumns, EMPTY_FILTERS, matchesFilters, type LibraryFilters } from './library-filters';
import { BulkEditor, LyricsPanel, PlayerBar, PlaylistEditor, QueuePanel, TrackEditor, UploadModal } from './panels';
import { usePlaybackClock, usePlayer, type Player } from './player';
import { LyricsWorkbench } from './lyrics-workbench';
import { writeInstrumentalLyrics } from './instrumental-lyrics';
import { TrackSyncModal, type TrackPair } from './track-sync-modal';
import { MVAudioExtractor, MVEditor, MVLibrary, MVPlayer } from './mvs';
import type { Reorder } from './reorder';
import { indexPlaylistMemberships } from './playlist-memberships';
import { PLAYLIST_LABELS } from './playlist-kinds';
import { type CollectionNavigation } from './track-links';
import { flushHistory, loadLibrary, saveLibrary } from './storage';
import type { Album, Artist, HistoryEntry, Library, MediaKind, MV, Playlist, Track, View } from './types';
import { useUploads, type UploadPlaylist } from './upload';
import { adjustLyricsOffset, bytes, date, duration, longDuration, matches, parseLyrics, readLocal, writeLocal } from './utils';

const EMPTY_LIBRARY: Library = { tracks: [], albums: [], artists: [], playlists: [], tags: [], stats: { totalTracks: 0, totalAlbums: 0, totalArtists: 0, totalDuration: 0, totalBytes: 0, favoriteTracks: 0, playedSeconds: 0, playCount: 0 } };
const navigation = [
  { kind: 'home', label: '首页', icon: House }, { kind: 'library', label: '音乐库', icon: LibraryBig },
  { kind: 'mvs', label: 'MV', icon: Video },
  { kind: 'albums', label: '专辑', icon: Disc3 }, { kind: 'artists', label: '艺术家', icon: UsersRound },
  { kind: 'favorites', label: '收藏', icon: Heart }, { kind: 'playlists', label: '歌单', icon: ListMusic },
  { kind: 'history', label: '最近播放', icon: Clock3 }, { kind: 'stats', label: '听歌统计', icon: BarChart3 },
  { kind: 'trash', label: '回收站', icon: Trash2 },
] as const;
function currentView(): View {
  const [kind, id] = location.hash.slice(1).split('/');
  return [...navigation.map(item => item.kind), 'album', 'artist', 'playlist'].includes(kind) ? { kind: kind as View['kind'], id: id ? decodeURIComponent(id) : undefined } : { kind: 'home' };
}

function ResumeCard({ track, player }: { track: Track; player: Player }) {
  const { position } = usePlaybackClock(player);
  if (player.playRequested || position <= 2) return null;
  return <section className="resume-card"><Artwork url={track.coverUrl} /><div><span className="eyebrow">继续上次播放</span><h3>{track.title}</h3><p>{track.artist} · {duration(position)}</p></div><button className="round-play" aria-label="继续上次播放" onClick={() => player.play()}><Play size={22} fill="currentColor" /></button></section>;
}

export default function App() {
  const [library, setLibrary] = useState<Library>(EMPTY_LIBRARY);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [online, setOnline] = useState(navigator.onLine);
  const [view, setView] = useState<View>(currentView);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [selectedTag, setSelectedTag] = useState('');
  const [libraryFilters, setLibraryFilters] = useState<LibraryFilters>({ ...EMPTY_FILTERS });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const tag = view.kind === 'library' ? libraryFilters.tag : selectedTag;
  function setTag(next: string) {
    if (view.kind === 'library') setLibraryFilters(old => ({ ...old, tag: next, tagState: '' }));
    else setSelectedTag(next);
  }
  const [sort, setSort] = useState('added');
  const [albumScope, setAlbumScope] = useState<'all' | 'multi' | 'single'>('all');
  const [albumSort, setAlbumSort] = useState<'added' | 'year' | 'tracks' | 'title' | 'artist'>('added');
  const [sidebar, setSidebar] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadKind, setUploadKind] = useState<MediaKind>('audio');
  const [mvPlaying, setMVPlaying] = useState<MV>();
  const [mvEditing, setMVEditing] = useState<MV>();
  const [mvExtracting, setMVExtracting] = useState<MV>();
  const [mvExtractorOpen, setMVExtractorOpen] = useState(false);
  const [mvExtractionBusy, setMVExtractionBusy] = useState(false);
  const [trashMVs, setTrashMVs] = useState<MV[]>([]);
  const [uploadPlaylist, setUploadPlaylist] = useState<UploadPlaylist>();
  const [panel, setPanel] = useState<'queue' | 'lyrics' | null>(null);
  const [editing, setEditing] = useState<Track>();
  const [lyricsEditing, setLyricsEditing] = useState<Track>();
  const [bulkEditing, setBulkEditing] = useState<Track[]>();
  const [syncing, setSyncing] = useState<TrackPair>();
  const [trackActions, setTrackActions] = useState<Track>();
  const [albumActions, setAlbumActions] = useState<Album>();
  const [playlistEditor, setPlaylistEditor] = useState<{ playlist?: Playlist; ids?: string[] }>();
  const [addPlaylistIds, setAddPlaylistIds] = useState<string[]>();
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [trash, setTrash] = useState<Track[]>([]);
  const [trashPlaylists, setTrashPlaylists] = useState<Playlist[]>([]);
  const [playlistTrack, setPlaylistTrack] = useState<Track>();
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);
  const refreshAbort = useRef<AbortController | undefined>(undefined);
  const hasLibrary = useRef(false);
  const cacheAllowed = useRef(true);
  const libraryEtag = useRef('');

  function notify(text: string) { setToast(text); if (toastTimer.current) clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 4500); }
  const player = usePlayer(library.tracks, notify);
  const playerRef = useRef(player);
  useEffect(() => { playerRef.current = player; }, [player]);

  async function refresh() {
    refreshAbort.current?.abort();
    const abort = new AbortController();
    refreshAbort.current = abort;
    setLoading(true);
    try {
      const response = await readLibrary(abort.signal, hasLibrary.current ? libraryEtag.current : '');
      if (abort.signal.aborted) return;
      if (!response.library) { setError(''); setLoaded(true); return; }
      const result = response.library;
      if (!Array.isArray(result.tracks)) throw new TypeError('音乐库响应不完整，请重试。');
      const next = { ...result, tracks: result.tracks || [], albums: result.albums || [], artists: result.artists || [], playlists: result.playlists || [], tags: result.tags || [] };
      setMVPlaying(current => current && next.mvs?.some(mv => mv.id === current.id) ? current : undefined);
      hasLibrary.current = true;
      libraryEtag.current = response.etag;
      startTransition(() => setLibrary(next)); setError(''); setLoaded(true);
      void saveLibrary(next, response.etag).catch(() => undefined);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { cacheAllowed.current = false; hasLibrary.current = false; libraryEtag.current = ''; setMVPlaying(undefined); setMVEditing(undefined); setMVExtracting(undefined); setLibrary(EMPTY_LIBRARY); setLoaded(false); setError(messageOf(error)); }
      else {
        setError(hasLibrary.current ? '当前无法连接，已保留音乐库，请重试。' : messageOf(error));
      }
    } finally { if (!abort.signal.aborted) setLoading(false); }
  }
  const uploader = useUploads(refresh, notify);
  function openUpload() {
    const target = view.kind === 'playlist' ? library.playlists.find(item => item.id === view.id && item.kind !== 'smart') : undefined;
    setUploadPlaylist(target ? { id: target.id, name: target.name } : undefined);
    setUploadKind(view.kind === 'mvs' ? 'mv' : 'audio');
    setUploadOpen(true);
  }
  const navigate = useCallback((next: View) => { setView(next); location.hash = `${next.kind}${next.id ? `/${encodeURIComponent(next.id)}` : ''}`; setSidebar(false); setQuery(''); setSelectedTag(''); setFiltersOpen(false); }, []);
  useEffect(() => {
    let active = true;
    void loadLibrary().then(saved => {
      if (!active || !cacheAllowed.current || hasLibrary.current || !saved) return;
      hasLibrary.current = true;
      libraryEtag.current = saved.etag;
      setLibrary(saved.library); setLoaded(true);
    }).catch(() => undefined).finally(() => { if (active) void refresh(); });
    void flushHistory();
    const hash = () => { setView(currentView()); setSidebar(false); setFiltersOpen(false); };
    const connected = () => { setOnline(true); void refresh(); void flushHistory(); };
    const disconnected = () => setOnline(false);
    window.addEventListener('hashchange', hash); window.addEventListener('online', connected); window.addEventListener('offline', disconnected);
    return () => { active = false; refreshAbort.current?.abort(); window.removeEventListener('hashchange', hash); window.removeEventListener('online', connected); window.removeEventListener('offline', disconnected); };
  }, []);
  useEffect(() => {
    if (view.kind === 'history' || view.kind === 'stats') {
      void request<{ history: HistoryEntry[] }>('/history').then(result => { setHistory(result.history || []); writeLocal('lilt.history', result.history || []); }).catch(error => { setHistory(readLocal('lilt.history', [])); if (online) notify(messageOf(error)); });
    }
  }, [view.kind]);
  useEffect(() => {
    if (view.kind === 'trash') {
      const abort = new AbortController();
      void Promise.all([request<{ tracks: Track[]; playlists: Playlist[] }>('/tracks?trash=true', { signal: abort.signal }), request<{ mvs: MV[] }>('/mvs?trash=true', { signal: abort.signal })]).then(([result, videos]) => { setTrash(result.tracks || []); setTrashPlaylists(result.playlists || []); setTrashMVs(videos.mvs || []); }).catch(error => { if (!abort.signal.aborted) notify(messageOf(error)); });
      return () => abort.abort();
    }
  }, [view.kind, library.playlists]);

  function saveMV(mv: MV) { setLibrary(old => ({ ...old, mvs: (old.mvs || []).map(item => item.id === mv.id ? mv : item) })); setMVEditing(undefined); void refresh(); }
  function extractMV(mv: MV) {
    if (mvExtractionBusy && mvExtracting && mvExtracting.id !== mv.id) { notify('另一个 MV 正在提取音频，请稍后重试'); setMVExtractorOpen(true); return; }
    setMVExtracting(mv); setMVExtractorOpen(true);
  }
  async function favoriteMV(mv: MV) { await run(async () => { const result = await json<{ mv: MV }>(`/mvs/${encodeURIComponent(mv.id)}`, 'PATCH', { favorite: !mv.favorite }); saveMV(result.mv); }); }
  async function trashMV(mv: MV) {
    if (!window.confirm(`将 MV「${mv.title}」移入回收站？可在回收站恢复。`)) return;
    await run(async () => { await request(`/mvs/${encodeURIComponent(mv.id)}`, { method: 'DELETE' }); if (mvPlaying?.id === mv.id) setMVPlaying(undefined); await refresh(); notify('MV 已移入回收站'); });
  }
  async function restoreMV(mv: MV) { await run(async () => { await json(`/mvs/${encodeURIComponent(mv.id)}/restore`, 'POST'); setTrashMVs(old => old.filter(item => item.id !== mv.id)); await refresh(); notify('已恢复 MV'); }); }

  async function run(action: () => Promise<void>) { try { await action(); } catch (error) { notify(messageOf(error)); } }
  async function favorite(track: Track) { await run(async () => { const result = await json<{ track: Track }>(`/tracks/${encodeURIComponent(track.id)}`, 'PATCH', { favorite: !track.favorite }); setLibrary(old => ({ ...old, tracks: old.tracks.map(item => item.id === track.id ? result.track : item) })); await refresh(); }); }
  function openEditor(track: Track) { setEditing(track); setTrackActions(undefined); }
  function openLyricsEditor(track: Track) { setLyricsEditing(track); setTrackActions(undefined); }
  async function addInstrumentalLyrics(track: Track) {
    try {
      const updated = await writeInstrumentalLyrics(track.id);
      if (!updated) throw new Error('此曲目已有歌词，请查看最新内容。');
      setLibrary(old => ({ ...old, tracks: old.tracks.map(item => item.id === track.id ? updated : item) }));
      notify('纯音乐歌词已写回歌曲文件');
    } finally { void refresh(); }
  }
  async function adjustLyrics(track: Track, seconds: number) {
    const path = `/tracks/${encodeURIComponent(track.id)}`;
    const current = await request<{ lyricsText: string; updatedAt: string }>(`${path}/lyrics`);
    if (!parseLyrics(current.lyricsText).lines.length) {
      void refresh();
      throw new Error('歌词已变更，请刷新后重试。');
    }
    const result = await json<{ track: Track }>(path, 'PATCH', {
      lyricsText: adjustLyricsOffset(current.lyricsText, seconds), expectedUpdatedAt: current.updatedAt,
    });
    setLibrary(old => ({ ...old, tracks: old.tracks.map(item => item.id === track.id ? result.track : item) }));
    void refresh();
    notify('歌词调整已写回歌曲文件');
  }
  async function locateUpload(id: string, kind: MediaKind = 'audio') {
    await run(async () => {
      if (kind === 'mv') {
        const mv = (library.mvs || []).find(item => item.id === id) || (await request<{ mv: MV }>(`/mvs/${encodeURIComponent(id)}`)).mv;
        setUploadOpen(false); navigate({ kind: mv.deletedAt ? 'trash' : 'mvs' });
        if (!mv.deletedAt) { await refresh(); setQuery(mv.title); }
        return;
      }
      const track = library.tracks.find(item => item.id === id) || (await request<{ track: Track }>(`/tracks/${encodeURIComponent(id)}`)).track;
      setUploadOpen(false);
      navigate({ kind: track.deletedAt ? 'trash' : 'library' });
      if (!track.deletedAt) { if (!library.tracks.some(item => item.id === id)) await refresh(); setLibraryFilters({ ...EMPTY_FILTERS }); setQuery(track.title); }
    });
  }
  async function moveToTrash(track: Track) {
    await run(async () => {
      await request(`/tracks/${encodeURIComponent(track.id)}`, { method: 'DELETE' });
      playerRef.current.removeTracks([track.id]);
      setTrackActions(undefined); await refresh(); notify('已移入回收站');
    });
  }
  async function bulkTrackAction(tracks: Track[], action: BulkTrackAction) {
    const targets = tracks.filter(track => action === 'trash' || action === 'instrumental' || track.favorite !== (action === 'favorite'));
    const updated = new Map<string, Track>();
    const deleted: string[] = [];
    let skipped = 0;
    let failure = '';
    for (const track of targets) {
      try {
        const path = `/tracks/${encodeURIComponent(track.id)}`;
        if (action === 'trash') { await request(path, { method: 'DELETE' }); deleted.push(track.id); }
        else if (action === 'instrumental') {
          const result = await writeInstrumentalLyrics(track.id);
          if (result) updated.set(track.id, result);
          else skipped++;
        }
        else { const result = await json<{ track: Track }>(path, 'PATCH', { favorite: action === 'favorite' }); updated.set(track.id, result.track); }
      } catch (error) { failure = `${track.title}：${messageOf(error)}`; break; }
    }
    if (deleted.length) playerRef.current.removeTracks(deleted);
    const removed = new Set(deleted);
    setLibrary(old => ({ ...old, tracks: old.tracks.filter(track => !removed.has(track.id)).map(track => updated.get(track.id) || track) }));
    await refresh();
    const count = deleted.length + updated.size;
    if (action === 'instrumental') {
      notify(`已设为纯音乐 ${count} 首${skipped ? `，跳过已有歌词 ${skipped} 首` : ''}${failure ? `，${failure}` : ''}`);
      return;
    }
    const label = action === 'trash' ? '移入回收站' : action === 'favorite' ? '收藏' : '取消收藏';
    notify(failure ? `已${label} ${count}/${targets.length} 首，${failure}` : `已${label} ${count} 首`);
  }
  async function restoreTrack(track: Track) { await run(async () => { await json(`/tracks/${encodeURIComponent(track.id)}/restore`, 'POST'); setTrash(old => old.filter(item => item.id !== track.id)); await refresh(); notify('已恢复曲目'); }); }
  function playTracks(tracks: Track[] | string[]) { player.begin(tracks.map(item => typeof item === 'string' ? item : item.id)); }
  function showPanel(next: 'queue' | 'lyrics') { setPanel(old => old === next ? null : next); }
  const onLyricsKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== '`' && event.code !== 'Backquote') return;
    if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return;
    event.preventDefault();
    showPanel('lyrics');
  });
  useEffect(() => {
    document.addEventListener('keydown', onLyricsKey);
    return () => document.removeEventListener('keydown', onLyricsKey);
  }, []);

  const album = library.albums.find(item => item.id === view.id);
  const playlist = library.playlists.find(item => item.id === view.id);
  const removePlaylistTracks = playlist && playlist.kind !== 'smart' && view.kind === 'playlist' ? (ids: string[]) => run(async () => {
    await json(`/playlists/${encodeURIComponent(playlist.id)}`, 'PUT', { removeTrackIds: ids });
    setTrackActions(undefined);
    await refresh();
    notify(`已从歌单移除 ${ids.length} 首`);
  }) : undefined;
  const reorderPlaylist: Reorder = (from, to) => run(async () => {
    if (!playlist) return;
    const ids = [...playlist.trackIds];
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    refreshAbort.current?.abort();
    setLibrary(old => ({ ...old, playlists: old.playlists.map(item => item.id === playlist.id ? { ...item, trackIds: ids } : item) }));
    try {
      const result = await json<{ playlist: Playlist }>(`/playlists/${encodeURIComponent(playlist.id)}`, 'PUT', { trackIds: ids });
      setLibrary(old => ({ ...old, playlists: old.playlists.map(item => item.id === playlist.id ? result.playlist : item) }));
    } catch (error) {
      setLibrary(old => ({ ...old, playlists: old.playlists.map(item => item.id === playlist.id ? { ...item, trackIds: playlist.trackIds } : item) }));
      throw error;
    } finally {
      void refresh();
    }
  });
  const playlistMemberships = useMemo(() => indexPlaylistMemberships(library.playlists), [library.playlists]);
  const collectionNavigation = useMemo<CollectionNavigation>(() => ({
    artistIds: new Map(library.artists.map(artist => [artist.name, artist.id])),
    albumIds: new Map(library.albums.flatMap(album => album.trackIds.map(id => [id, album.id] as const))),
    open: next => { setPanel(null); navigate(next); },
  }), [library.artists, library.albums, navigate]);
  const trashMemberships = useMemo(() => indexPlaylistMemberships(trashPlaylists), [trashPlaylists]);
  const joinedPlaylists = playlistTrack ? (playlistTrack.deletedAt ? trashMemberships : playlistMemberships).get(playlistTrack.id) || [] : [];
  const trackMap = useMemo(() => new Map(library.tracks.map(track => [track.id, track])), [library.tracks]);
  const trackAddedAt = useMemo(() => new Map(library.tracks.map(track => [track.id, Date.parse(track.addedAt) || 0])), [library.tracks]);
  const totalMVBytes = useMemo(() => (library.mvs || []).reduce((sum, mv) => sum + mv.size, 0), [library.mvs]);
  const albumActionTracks = useMemo(() => (albumActions?.trackIds || []).map(id => trackMap.get(id)).filter((track): track is Track => !!track), [albumActions, trackMap]);
  const isTrackView = ['library', 'favorites', 'album', 'playlist'].includes(view.kind);
  const isArtistView = view.kind === 'artists' || view.kind === 'artist';
  const libraryFilterColumns = useMemo(() => activeFilterColumns(libraryFilters), [libraryFilters]);
  const activeFilterCount = libraryFilterColumns.length;
  const visibleTracks = useMemo(() => {
    if (!isTrackView && !(view.kind === 'home' && !library.albums.length)) return [];
    let list = view.kind === 'favorites'
      ? library.tracks.filter(item => item.favorite)
      : view.kind === 'album'
        ? (album?.trackIds || []).map(id => trackMap.get(id)).filter((item): item is Track => !!item)
        : view.kind === 'playlist'
          ? (playlist?.trackIds || []).map(id => trackMap.get(id)).filter((item): item is Track => !!item)
          : library.tracks;
    list = list.filter(item => matches(item, deferredQuery) && (view.kind === 'library' ? matchesFilters(item, libraryFilters, playlistMemberships.get(item.id)?.length || 0) : !tag || item.tags?.includes(tag)));
    if (!['album', 'playlist'].includes(view.kind)) {
      list = [...list].sort((a, b) => sort === 'title' ? a.title.localeCompare(b.title, 'zh-CN') : sort === 'artist' ? a.artist.localeCompare(b.artist, 'zh-CN') : sort === 'album' ? a.album.localeCompare(b.album, 'zh-CN') : sort === 'played' ? b.playCount - a.playCount : sort === 'duration' ? b.duration - a.duration : (trackAddedAt.get(b.id) || 0) - (trackAddedAt.get(a.id) || 0));
    }
    return list;
  }, [isTrackView, view.kind, library.albums.length, library.tracks, album, playlist, trackMap, deferredQuery, libraryFilters, playlistMemberships, tag, sort, trackAddedAt]);
  const table = (tracks: Track[], compact = false, onReorder?: Reorder, albumTracks = false, options?: { hideArtist?: string; hideAlbum?: boolean; excludePlaylistId?: string }) => {
    if (!tracks.length && view.kind === 'library' && activeFilterCount) return <Empty title="没有匹配的曲目"><button className="button secondary" onClick={() => setFiltersOpen(true)}><SlidersHorizontal size={16} />调整筛选</button></Empty>;
    return <TrackTable key={`${view.kind}-${view.id || ''}`} tracks={tracks} player={player} favorite={track => { void favorite(track); }} edit={track => { void openEditor(track); }} actions={setTrackActions} playlistMemberships={playlistMemberships} showPlaylists={setPlaylistTrack} addToPlaylist={setAddPlaylistIds} bulkEdit={setBulkEditing} sync={setSyncing} selectionAction={bulkTrackAction} removeFromPlaylist={removePlaylistTracks} collectionNavigation={collectionNavigation} filterColumns={view.kind === 'library' ? libraryFilterColumns : undefined} compact={compact} albumTracks={albumTracks} hideArtist={options?.hideArtist} hideAlbum={options?.hideAlbum} excludePlaylistId={options?.excludePlaylistId} onReorder={onReorder} empty={deferredQuery || tag ? '没有匹配的曲目' : '没有曲目'} />;
  };
  const openedAlbum = (item: Album) => navigate({ kind: 'album', id: item.id });
  const openedArtist = (item: Artist) => navigate({ kind: 'artist', id: item.id });
  const pageName = navigation.find(item => item.kind === view.kind)?.label || (view.kind === 'album' ? '专辑' : view.kind === 'artist' ? '艺术家' : '歌单');
  const albumLatest = useMemo(() => {
    if (view.kind !== 'home' && view.kind !== 'albums') return new Map<string, number>();
    return new Map(library.albums.map(item => [item.id, item.trackIds.reduce((latest, id) => Math.max(latest, trackAddedAt.get(id) || 0), 0)]));
  }, [view.kind, library.albums, trackAddedAt]);
  const recentAlbums = useMemo(() => view.kind !== 'home' ? [] : [...library.albums].sort((a, b) => (albumLatest.get(b.id) || 0) - (albumLatest.get(a.id) || 0)).slice(0, 8), [view.kind, library.albums, albumLatest]);
  const recentTracks = useMemo(() => view.kind !== 'home' ? [] : [...library.tracks].sort((a, b) => (trackAddedAt.get(b.id) || 0) - (trackAddedAt.get(a.id) || 0)).slice(0, 8), [view.kind, library.tracks, trackAddedAt]);
  const queryAlbums = useMemo(() => {
    if (view.kind !== 'albums') return [];
    return deferredQuery ? library.albums.filter(item => item.trackIds.some(id => { const track = trackMap.get(id); return track && matches(track, deferredQuery); })) : library.albums;
  }, [view.kind, deferredQuery, library.albums, trackMap]);
  const multiAlbumCount = useMemo(() => queryAlbums.filter(item => item.trackCount > 1).length, [queryAlbums]);
  const singleAlbumCount = queryAlbums.length - multiAlbumCount;
  const visibleAlbums = useMemo(() => {
    if (view.kind !== 'albums') return [];
    return queryAlbums.filter(item => albumScope === 'all' || (albumScope === 'multi') === (item.trackCount > 1)).sort((a, b) => albumSort === 'year' ? b.year - a.year : albumSort === 'tracks' ? b.trackCount - a.trackCount : albumSort === 'title' ? a.title.localeCompare(b.title, 'zh-CN') : albumSort === 'artist' ? a.artist.localeCompare(b.artist, 'zh-CN') : (albumLatest.get(b.id) || 0) - (albumLatest.get(a.id) || 0));
  }, [view.kind, queryAlbums, albumScope, albumSort, albumLatest]);
  const unplayed = useMemo(() => view.kind !== 'home' ? [] : library.tracks.filter(item => !item.playCount && !item.playedSeconds), [view.kind, library.tracks]);
  const unheard = useMemo(() => {
    if (view.kind !== 'home') return [];
    const cutoff = Date.now() - 30 * 86400000;
    return library.tracks.filter(item => (item.playedSeconds > 0 || item.playCount > 0) && !!item.lastPlayedAt && (Date.parse(item.lastPlayedAt) || 0) < cutoff);
  }, [view.kind, library.tracks]);

  return <div className={`app-shell ${panel ? 'panel-open' : ''}`}>
    {sidebar && <div className="sidebar-scrim" onClick={() => setSidebar(false)} />}
    <aside className={`sidebar ${sidebar ? 'open' : ''}`}>
      <button className="brand" onClick={() => navigate({ kind: 'home' })}><img src="/lilt/favicon.svg" alt="" /><span>Lilt</span></button>
      <div className="sidebar-scroll">
        <nav>{navigation.map((item, index) => <button key={item.kind} className={`${view.kind === item.kind || view.kind === 'album' && item.kind === 'albums' || view.kind === 'artist' && item.kind === 'artists' || view.kind === 'playlist' && item.kind === 'playlists' ? 'active' : ''} ${index === 6 ? 'nav-separated' : ''}`} onClick={() => navigate({ kind: item.kind })}><item.icon size={19} strokeWidth={1.6} /><span>{item.label}</span>{item.kind === 'favorites' && library.stats.favoriteTracks > 0 && <small>{library.stats.favoriteTracks}</small>}</button>)}</nav>
        <div className="sidebar-playlists"><div><span>我的歌单</span><button aria-label="新建歌单" className="icon-button" onClick={() => setPlaylistEditor({})}><Plus size={17} /></button></div>{library.playlists.filter(item => item.kind === 'manual' || item.kind === 'smart').slice(0, 8).map(item => <button key={item.id} className={view.id === item.id ? 'active' : ''} onClick={() => navigate({ kind: 'playlist', id: item.id })}>{item.kind === 'smart' ? <Settings2 size={14} /> : <ListMusic size={14} />}<span>{item.name}</span></button>)}</div>
      </div>
      <div className="sidebar-bottom"><span className="connection-dot" data-online={online} title={online ? '在线' : '离线'} /><span>{library.stats.totalTracks} 首{(library.mvs || []).length > 0 && ` · ${library.mvs!.length} MV`}</span><span className="sidebar-size" title="音乐与 MV 原文件总大小">{bytes(library.stats.totalBytes + totalMVBytes)}</span></div>
    </aside>
    <main className={`main-content ${isArtistView ? 'artist-main' : ''}`}><header className="topbar"><button className="icon-button mobile-menu" aria-label="打开导航" onClick={() => setSidebar(true)}><Menu size={23} /></button><div className="breadcrumb"><span>Lilt</span><ChevronRight size={13} /><span>{pageName}</span></div><div className="search-box"><Search size={18} /><input ref={searchRef} aria-label={view.kind === 'mvs' ? '搜索 MV' : '搜索音乐'} placeholder={view.kind === 'mvs' ? '搜索 MV 名称、艺术家' : '搜索曲名、艺术家、专辑'} value={query} onChange={event => { setQuery(event.target.value); if (view.kind === 'home' || view.kind === 'stats' || view.kind === 'history' || view.kind === 'trash') { setView({ kind: 'library' }); location.hash = 'library'; } }} />{query && <button className="icon-button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={15} /></button>}</div><button className="button primary upload-button" onClick={openUpload}><Upload size={16} /><span>{view.kind === 'mvs' ? '上传 MV' : '上传音乐'}</span>{uploader.running && <LoaderCircle className="spin" size={15} />}</button></header>
      {error && <div className={`status-banner ${online ? 'warning' : ''}`}><WifiOff size={16} /><span>{error}</span><button onClick={() => { void refresh(); }} disabled={loading}>重试</button></div>}
      {!loaded && loading ? <div className="loading-state"><LoaderCircle size={28} className="spin" /><span>正在载入音乐库</span></div> : !loaded ? <Empty title="音乐库暂时无法载入"><button className="button secondary" onClick={() => { void refresh(); }}>重试</button></Empty> : <div className={`page-content ${isArtistView ? 'artist-page' : ''}`} key={isArtistView ? 'artists' : `${view.kind}-${view.id || ''}`}>
      {!isArtistView && !['album', 'playlist'].includes(view.kind) && <div className="page-heading"><div><h1>{view.kind === 'home' ? '音乐' : pageName}</h1>{view.kind === 'library' && <p>{activeFilterCount || deferredQuery ? `${visibleTracks.length} / ${library.tracks.length}` : library.tracks.length} 首 · {longDuration(library.stats.totalDuration)}</p>}{view.kind === 'favorites' && <p>{library.stats.favoriteTracks} 首</p>}{view.kind === 'albums' && <p>{visibleAlbums.length !== library.albums.length ? `${visibleAlbums.length} / ${library.albums.length}` : library.albums.length} 张专辑</p>}{view.kind === 'playlists' && <p>{library.playlists.length} 个歌单</p>}{view.kind === 'mvs' && <p>{(library.mvs || []).length} 个 MV</p>}</div><div className="heading-actions">{(view.kind === 'library' || view.kind === 'favorites') && library.tags.length === 0 && <select className="heading-sort" aria-label="曲目排序" value={sort} onChange={event => setSort(event.target.value)}><option value="added">最近加入</option><option value="title">曲名</option><option value="artist">艺术家</option><option value="album">专辑</option><option value="played">播放次数</option><option value="duration">时长</option></select>}{view.kind === 'library' && <button className={`button secondary library-filter-trigger ${activeFilterCount ? 'active' : ''}`} aria-haspopup="dialog" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(true)}><SlidersHorizontal size={16} /><span>筛选</span>{activeFilterCount > 0 && <small>{activeFilterCount}</small>}</button>}{isTrackView && visibleTracks.length > 0 && <button className="button primary" onClick={() => playTracks(visibleTracks)}><Play size={17} fill="currentColor" />播放</button>}{view.kind === 'playlists' && <button className="button primary" onClick={() => setPlaylistEditor({})}><Plus size={17} />新建歌单</button>}{view.kind === 'stats' && <a className="button secondary" href={`${API}/export`}><Download size={16} />导出收藏数据</a>}<button className="icon-button" aria-label="刷新音乐库" onClick={() => { void refresh(); }} disabled={loading}><RefreshCw size={18} className={loading ? 'spin' : ''} /></button></div></div>}
      {view.kind === 'home' && (library.tracks.length === 0 ? <Empty title="还没有音乐"><button className="button primary" onClick={openUpload}><Upload size={17} />上传音乐</button></Empty> : <>
        {player.track && !player.playRequested && <ResumeCard track={player.track} player={player} />}
        <section className="home-section"><div className="section-heading"><h2>最近加入</h2><button className="text-button" onClick={() => navigate({ kind: 'albums' })}>全部专辑<ChevronRight size={15} /></button></div>{recentAlbums.length ? <AlbumCards albums={recentAlbums} onOpen={openedAlbum} onPlay={playTracks} /> : table(visibleTracks.slice(0, 6), true)}</section>
        <div className="discovery-grid"><button className="discovery-card favorites-discovery" disabled={!library.stats.favoriteTracks} onClick={() => playTracks(library.tracks.filter(item => item.favorite))}><Heart size={31} strokeWidth={1.3} /><div><h3>收藏常听</h3><p>{library.stats.favoriteTracks} 首收藏</p></div><Play size={19} fill="currentColor" /></button><button className="discovery-card" disabled={!unplayed.length} onClick={() => playTracks(unplayed)}><Disc3 size={31} strokeWidth={1.3} /><div><h3>尚未播放</h3><p>{unplayed.length} 首待听</p></div><Play size={19} fill="currentColor" /></button><button className="discovery-card" disabled={!unheard.length} onClick={() => playTracks(unheard)}><Clock3 size={31} strokeWidth={1.3} /><div><h3>久未重听</h3><p>超过 30 天未听 · {unheard.length} 首</p></div><Play size={19} fill="currentColor" /></button></div>
        <section className="home-section"><div className="section-heading"><h2>最近曲目</h2><button className="text-button" onClick={() => navigate({ kind: 'library' })}>音乐库<ChevronRight size={15} /></button></div>{table(recentTracks, true)}</section>
      </>)}
      {view.kind === 'albums' && (library.albums.length ? <>
        <div className="library-tools"><div className="tag-filters">{([['all', `全部 (${queryAlbums.length})`], ['multi', `完整专辑 (${multiAlbumCount})`], ['single', `单曲 (${singleAlbumCount})`]] as const).map(([key, label]) => <Pill key={key} active={albumScope === key} onClick={() => setAlbumScope(key)}>{label}</Pill>)}</div>
          <select aria-label="专辑排序" value={albumSort} onChange={event => setAlbumSort(event.target.value as typeof albumSort)}><option value="added">最近加入</option><option value="year">发行年份</option><option value="tracks">曲目数</option><option value="title">专辑名称</option><option value="artist">艺术家</option></select></div>
        {visibleAlbums.length ? <AlbumCards albums={visibleAlbums} onOpen={openedAlbum} onPlay={playTracks} /> : <Empty title="没有匹配的专辑" />}
      </> : <Empty title="没有专辑" />)}
      {view.kind === 'mvs' && <MVLibrary mvs={library.mvs || []} query={deferredQuery} onPlay={mv => { playerRef.current.pause(); setPanel(null); setMVPlaying(mv); }} onEdit={setMVEditing} onExtract={extractMV} onFavorite={mv => { void favoriteMV(mv); }} onTrash={mv => { void trashMV(mv); }} onUpload={openUpload} />}
      {isArtistView && <ArtistBrowser library={library} artistId={view.kind === 'artist' ? view.id : undefined} query={deferredQuery} tag={tag} loading={loading} onSelect={item => { startTransition(() => setView({ kind: 'artist', id: item.id })); location.hash = `artist/${encodeURIComponent(item.id)}`; }} onTag={setTag} onRefresh={() => { void refresh(); }} onPlay={playTracks} onEnqueue={ids => player.enqueue(ids)} onOpenAlbum={openedAlbum} onAlbumActions={setAlbumActions} renderTracks={(tracks, artistName) => table(tracks, false, undefined, true, { hideArtist: artistName, hideAlbum: true })} />}
      {view.kind === 'playlists' && <PlaylistCards playlists={library.playlists.filter(item => !deferredQuery || item.name.toLocaleLowerCase().includes(deferredQuery.toLocaleLowerCase()))} onOpen={item => navigate({ kind: 'playlist', id: item.id })} empty={deferredQuery ? '没有匹配的歌单，请调整搜索' : undefined} />}
      {['album', 'playlist'].includes(view.kind) && <><button className="back-button" onClick={() => navigate({ kind: view.kind === 'album' ? 'albums' : 'playlists' })}><ArrowLeft size={16} />{pageName}</button>{(album && view.kind === 'album' || playlist && view.kind === 'playlist') ? <div className="collection-header"><Artwork url={view.kind === 'album' ? album?.coverUrl : playlist?.coverUrl} size={480} /><div><span className="eyebrow">{view.kind === 'playlist' && playlist ? PLAYLIST_LABELS[playlist.kind] : pageName}</span><h1>{view.kind === 'album' ? album?.title : playlist?.name}</h1><p>{view.kind === 'album' ? `${album?.artist} · ${album?.year ? `${album.year} · ` : ''}` : ''}{visibleTracks.length} 首 · {longDuration(visibleTracks.reduce((sum, item) => sum + item.duration, 0))}</p>{playlist?.description && view.kind === 'playlist' && <p>{playlist.description}</p>}<div className="collection-actions"><button className="button primary" disabled={!visibleTracks.length} onClick={() => playTracks(visibleTracks)}><Play size={17} fill="currentColor" />播放</button><button className="button secondary" disabled={!visibleTracks.length} onClick={() => player.enqueue(visibleTracks.map(item => item.id))}><ListMusic size={17} />加入队列</button>{playlist && view.kind === 'playlist' && <><button className="button secondary" onClick={() => setPlaylistEditor({ playlist })}>编辑歌单</button><a className="icon-button" aria-label="导出歌单" href={`${API}/playlists/${encodeURIComponent(playlist.id)}/export`}><Download size={19} /></a><button className="icon-button" aria-label="删除歌单" onClick={() => { if (window.confirm(`删除歌单「${playlist.name}」？音乐文件不会删除。`)) void run(async () => { await request(`/playlists/${encodeURIComponent(playlist.id)}`, { method: 'DELETE' }); await refresh(); navigate({ kind: 'playlists' }); notify('已删除歌单'); }); }}><Trash2 size={18} /></button></>}</div></div></div> : <Empty title="此收藏已不存在" />}</>}
      {isTrackView && <>{library.tags.length > 0 && <div className="library-tools"><div className="tag-filters"><Pill active={!tag} onClick={() => setTag('')}>全部</Pill>{library.tags.map(item => <Pill key={item} active={tag === item} onClick={() => setTag(tag === item ? '' : item)}>{item}</Pill>)}</div>{!['album', 'playlist'].includes(view.kind) && <select aria-label="曲目排序" value={sort} onChange={event => setSort(event.target.value)}><option value="added">最近加入</option><option value="title">曲名</option><option value="artist">艺术家</option><option value="album">专辑</option><option value="played">播放次数</option><option value="duration">时长</option></select>}</div>}{table(visibleTracks, false, playlist && playlist.kind !== 'smart' && view.kind === 'playlist' && !query && !tag ? reorderPlaylist : undefined, view.kind === 'album', { hideAlbum: view.kind === 'album', excludePlaylistId: view.kind === 'playlist' ? playlist?.id : undefined })}</>}
      {view.kind === 'history' && <HistoryView history={history} tracks={library.tracks} playlistMemberships={playlistMemberships} collectionNavigation={collectionNavigation} onPlay={track => player.begin([track.id])} onShowPlaylists={setPlaylistTrack} />}
      {view.kind === 'stats' && <StatsView library={library} history={history} onOpenArtist={openedArtist} onOpenAlbum={openedAlbum} onPlayTrack={track => player.begin([track.id])} />}
      {view.kind === 'trash' && (trash.length || trashMVs.length ? <><div className="trash-list">
        <div className="trash-heading"><span>曲目</span><span className="playlist-cell">歌单</span><span /></div>
        {trash.map(track => <article key={track.id}>
          <Artwork url={track.coverUrl} /><div className="trash-track"><strong>{track.title}</strong><p>{track.artist} · {track.album}</p><small>{date(track.deletedAt || '')} 移入</small></div>
          <div className="playlist-cell" aria-label="歌单"><TrackPlaylists playlists={trashMemberships.get(track.id)} onOpen={() => setPlaylistTrack(track)} /></div>
          <button className="button secondary" onClick={() => { void restoreTrack(track); }}>恢复</button>
        </article>)}
      </div>{trashMVs.length > 0 && <><h2 className="mv-trash-heading">MV</h2><div className="trash-list">{trashMVs.map(mv => <article key={mv.id}><Artwork url={mv.coverUrl} /><div className="trash-track"><strong>{mv.title}</strong><p>{mv.artist || '未知艺术家'} · {duration(mv.duration)}</p><small>{date(mv.deletedAt || '')} 移入</small></div><button className="button secondary" onClick={() => { void restoreMV(mv); }}>恢复</button></article>)}</div></>}</> : <Empty title="回收站为空" />)}
      </div>}
    </main>
    <PlayerBar player={player} panel={panel} onQueue={() => showPanel('queue')} onLyrics={() => showPanel('lyrics')} onMore={setTrackActions} collectionNavigation={collectionNavigation} />
    {mvPlaying && <MVPlayer key={mvPlaying.id} mv={(library.mvs || []).find(mv => mv.id === mvPlaying.id) || mvPlaying} onClose={() => setMVPlaying(undefined)} onExtract={extractMV} />}
    {mvEditing && <MVEditor key={mvEditing.id} mv={mvEditing} onClose={() => setMVEditing(undefined)} onSaved={saveMV} />}
    {mvExtracting && <MVAudioExtractor key={`mv-audio:${mvExtracting.id}`} mv={mvExtracting} visible={mvExtractorOpen} onClose={() => setMVExtractorOpen(false)} onCreated={() => { void refresh(); if (!mvExtractorOpen) notify('音频提取已完成'); }} onProcessing={setMVExtractionBusy} onEdit={track => { setMVExtractorOpen(false); void openEditor(track); }} />}
    {panel === 'queue' && <QueuePanel player={player} playlistMemberships={playlistMemberships} showPlaylists={setPlaylistTrack} onClose={() => setPanel(null)} onSave={ids => setPlaylistEditor({ ids })} onMore={setTrackActions} collectionNavigation={collectionNavigation} />}
    {panel === 'lyrics' && <LyricsPanel player={player} onClose={() => setPanel(null)} onEdit={track => { void openLyricsEditor(track); }} onAdjust={adjustLyrics} onInstrumental={addInstrumentalLyrics} />}
    {lyricsEditing && <LyricsWorkbench key={lyricsEditing.id} track={lyricsEditing} player={player} onClose={() => setLyricsEditing(undefined)} onSaved={track => { setLibrary(old => ({ ...old, tracks: old.tracks.map(item => item.id === track.id ? track : item) })); void refresh(); notify('歌词已写回歌曲文件'); }} />}
    {filtersOpen && view.kind === 'library' && <LibraryFilterModal value={libraryFilters} tracks={library.tracks} playlistMemberships={playlistMemberships} query={query} onClose={() => setFiltersOpen(false)} onApply={setLibraryFilters} />}
    {uploadOpen && <UploadModal uploader={uploader} playlist={uploadPlaylist} kind={uploadKind} onClose={() => setUploadOpen(false)} onLocate={(id, kind) => { void locateUpload(id, kind); }} />}
    {editing && <TrackEditor key={editing.id} track={editing} artists={library.artists} onClose={() => setEditing(undefined)} onSaved={async track => { setLibrary(old => ({ ...old, tracks: old.tracks.map(item => item.id === track.id ? track : item) })); await refresh(); notify('已写回音频文件'); }} />}
    {bulkEditing && <BulkEditor tracks={bulkEditing} artists={library.artists} onClose={() => setBulkEditing(undefined)} onRefresh={refresh} onSaved={() => notify(`已更新 ${bulkEditing.length} 首曲目`)} />}
    {syncing && <TrackSyncModal tracks={syncing} onClose={() => setSyncing(undefined)} onSaved={track => { setLibrary(old => ({ ...old, tracks: old.tracks.map(item => item.id === track.id ? track : item) })); void refresh(); notify('已同步并写回歌曲文件'); }} />}
    {playlistEditor && <PlaylistEditor playlist={playlistEditor.playlist} initialIds={playlistEditor.ids} onClose={() => setPlaylistEditor(undefined)} onSaved={async playlist => { await refresh(); navigate({ kind: 'playlist', id: playlist.id }); notify('歌单已保存'); }} />}
    {albumActions && <Modal title={`${albumActions.title} · 专辑操作`} onClose={() => setAlbumActions(undefined)}><div className="modal-body track-action-menu">
      <button disabled={!albumActionTracks.length} onClick={() => { player.enqueue(albumActionTracks.map(track => track.id), true); setAlbumActions(undefined); }}><Play size={18} />接下来播放</button>
      <button disabled={!albumActionTracks.length} onClick={() => { player.enqueue(albumActionTracks.map(track => track.id)); setAlbumActions(undefined); }}><ListMusic size={18} />加入播放队列</button>
      <button disabled={!albumActionTracks.length} onClick={() => { setAddPlaylistIds(albumActionTracks.map(track => track.id)); setAlbumActions(undefined); }}><Plus size={18} />加入歌单</button>
      <button disabled={!albumActionTracks.length} onClick={() => { setBulkEditing(albumActionTracks); setAlbumActions(undefined); }}><Settings2 size={18} />批量编辑</button>
      <button onClick={() => { openedAlbum(albumActions); setAlbumActions(undefined); }}><Disc3 size={18} />查看专辑</button>
    </div></Modal>}
    {playlistTrack && <Modal title="所属歌单" onClose={() => setPlaylistTrack(undefined)}><div className="modal-body joined-playlists">
      <div className="joined-track"><Artwork url={playlistTrack.coverUrl} /><div><strong>{playlistTrack.title}</strong><p>{playlistTrack.artist}</p></div><span>{joinedPlaylists.length} 个歌单</span></div>
      {joinedPlaylists.length ? joinedPlaylists.map(item => <button key={item.id} onClick={() => { setPlaylistTrack(undefined); setPanel(null); navigate({ kind: 'playlist', id: item.id }); }}>
        {item.kind === 'smart' ? <Settings2 size={18} /> : <ListMusic size={18} />}<span>{item.name}<small>{PLAYLIST_LABELS[item.kind]}</small></span><ChevronRight size={16} />
      </button>) : <p className="muted">未加入歌单</p>}
    </div></Modal>}
    {addPlaylistIds && <Modal title="加入歌单" onClose={() => setAddPlaylistIds(undefined)}><div className="modal-body add-playlist-list">{library.playlists.filter(item => item.kind !== 'smart').map(item => <button key={item.id} onClick={() => { void run(async () => { await json(`/playlists/${encodeURIComponent(item.id)}`, 'PUT', { name: item.name, description: item.description, trackIds: [...item.trackIds, ...addPlaylistIds.filter(id => !item.trackIds.includes(id))] }); await refresh(); setAddPlaylistIds(undefined); notify('已加入歌单'); }); }}><ListMusic size={18} /><span>{item.name}</span><Plus size={17} /></button>)}<button onClick={() => { setPlaylistEditor({ ids: addPlaylistIds }); setAddPlaylistIds(undefined); }}><Plus size={19} /><span>新建歌单</span></button></div></Modal>}
    {trackActions && <Modal title={`${trackActions.title} · 更多功能`} onClose={() => setTrackActions(undefined)}><div className="modal-body track-action-menu"><button onClick={() => { void favorite(trackActions); setTrackActions(undefined); }}><Heart size={18} fill={trackActions.favorite ? 'currentColor' : 'none'} />{trackActions.favorite ? '取消收藏' : '收藏'}</button><button onClick={() => { player.enqueue([trackActions.id], true); setTrackActions(undefined); }}><Play size={18} />下一首播放</button><button onClick={() => { player.enqueue([trackActions.id]); setTrackActions(undefined); }}><ListMusic size={18} />加入播放队列</button><button onClick={() => { setAddPlaylistIds([trackActions.id]); setTrackActions(undefined); }}><Plus size={18} />加入歌单</button>{removePlaylistTracks && <button onClick={() => { void removePlaylistTracks([trackActions.id]); }}><X size={18} />从歌单移除</button>}<button onClick={() => { void openEditor(trackActions); }}><Settings2 size={18} />编辑曲目</button><button onClick={() => { void openLyricsEditor(trackActions); }}><Music2 size={18} />歌词工作台</button><a href={trackURL(trackActions.id, 'download')}><Download size={18} />下载原文件</a><button className="danger" onClick={() => { void moveToTrash(trackActions); }}><Trash2 size={18} />移入回收站</button></div></Modal>}
    {player.conflict && <Modal title="其他标签页正在播放" className="playback-conflict" onClose={() => player.setConflict(false)}><div className="modal-body"><p>在此标签页播放，将暂停另一个标签页。</p></div><footer className="modal-footer"><button className="button secondary" onClick={() => player.setConflict(false)}>取消</button><button className="button primary" onClick={() => player.play(true)}>在此播放</button></footer></Modal>}
    {toast && <div className="toast" role="status">{toast}<button aria-label="关闭提示" onClick={() => setToast('')}><X size={15} /></button></div>}
  </div>;
}
