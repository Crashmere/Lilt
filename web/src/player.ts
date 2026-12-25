import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isTransient, streamURL } from './api';
import { recordHistory } from './storage';
import type { PlayerState, Quality, QualityMode, Track } from './types';
import { identity, readLocal, writeLocal } from './utils';
import { useLyrics } from './lyrics';

export type PlaybackClock = {
  position: number;
  bufferedEnd: number;
  playbackRate: number;
  revision: number;
};

type Session = { id: string; trackId: string; seconds: number; lastPosition: number };
type Lease = { tabId: string; updatedAt: number; playing: boolean };
type NetInfo = { saveData?: boolean; effectiveType?: string; downlink?: number; addEventListener?: (type: string, fn: () => void) => void; removeEventListener?: (type: string, fn: () => void) => void };
const PREFETCH_START = 15;
const PREFETCH_STOP = 8;
const SW_BUFFER_SIZE_LIMIT = 128 * 1024 * 1024;
const SW_WAN_DURATION_LIMIT = 20 * 60;
const QUALITY_STORAGE_KEY = 'lilt.quality';
const QUALITY_LABELS: Record<Quality, string> = { compact: '流畅', standard: '标准', original: '原件' };

function networkInfo(): NetInfo | undefined {
  return (navigator as Navigator & { connection?: NetInfo }).connection;
}
function isLANHost(): boolean {
  const host = location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || /^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) || /\.local$/i.test(host);
}
function isMobileClient(): boolean {
  return /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent) || !!window.matchMedia?.('(pointer: coarse)').matches;
}
function initialQualityMode(): QualityMode {
  const saved = readLocal<string>(QUALITY_STORAGE_KEY, 'auto');
  return saved === 'original' || saved === 'standard' || saved === 'compact' ? saved : 'auto';
}
function initialAutoQuality(): Quality {
  if (isLANHost()) return 'original';
  const conn = networkInfo();
  if (conn?.saveData || conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g' || conn?.effectiveType === '3g' || (typeof conn?.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.2)) {
    return 'compact';
  }
  if (isMobileClient()) return 'standard';
  if (typeof conn?.downlink === 'number' && conn.downlink > 0 && conn.downlink < 3.5) return 'standard';
  return 'original';
}
function estimatedByteRate(track: Track | undefined, quality: Quality): number {
  if (quality === 'compact') return 12 * 1024;
  if (quality === 'standard') return 24 * 1024;
  return track && track.duration > 0 ? track.size / track.duration : 140 * 1024;
}
function estimatedStreamSize(track: Track | undefined, quality: Quality): number {
  if (!track) return 0;
  if (quality === 'original') return track.size;
  if (track.duration > 0) return Math.ceil(estimatedByteRate(track, quality) * track.duration);
  return track.size;
}
function shouldBufferStream(track: Track | undefined, quality: Quality): boolean {
  if (!track?.audioVersion) return false;
  const size = estimatedStreamSize(track, quality);
  if (size <= 0 || size > SW_BUFFER_SIZE_LIMIT) return false;
  if (!isLANHost() && track.duration > SW_WAN_DURATION_LIMIT) return false;
  return true;
}

function shuffledIds(ids: string[]): string[] {
  const result = [...ids];
  for (let index = result.length - 1; index > 0; index--) { const other = Math.floor(Math.random() * (index + 1)); [result[index], result[other]] = [result[other], result[index]]; }
  return result;
}
function initialState(): PlayerState {
  return readLocal<PlayerState>('lilt.player', {
    trackId: '', position: 0, queueIds: [], queueIndex: 0, shuffle: false, repeat: 'off', volume: 0.8, updatedAt: '',
  });
}

export function usePlayer(tracks: Track[], notify: (text: string) => void) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const cacheReady = useRef(false);
  const prefetching = useRef(false);
  const [snapshot, setSnapshot] = useState(initialState);
  const [qualityMode, setQualityModeState] = useState<QualityMode>(initialQualityMode);
  const [autoQuality, setAutoQuality] = useState<Quality>(initialAutoQuality);
  const qualityModeRef = useRef<QualityMode>(qualityMode);
  const autoQualityRef = useRef<Quality>(autoQuality);
  qualityModeRef.current = qualityMode;
  autoQualityRef.current = autoQuality;
  const activeQuality: Quality = qualityMode === 'auto' ? autoQuality : qualityMode;
  const measuredBps = useRef(0);
  const goodSamples = useRef(0);
  const lastDegradeAt = useRef(0);
  const waitingSince = useRef(0);
  const clockRef = useRef<PlaybackClock>({ position: snapshot.position || 0, bufferedEnd: 0, playbackRate: 1, revision: 0 });
  const clockListeners = useRef(new Set<() => void>());
  const revisionListeners = useRef(new Set<() => void>());
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [playRequested, setPlayRequested] = useState(false);
  const [lyricsNextId, setLyricsNextId] = useState('');
  const [failure, setFailure] = useState('');
  const [conflict, setConflict] = useState(false);
  const [auditionTrack, setAuditionTrack] = useState<Track>();
  const auditionRef = useRef<Track | undefined>(undefined);
  const auditionAudio = useRef<{ trackId: string; version?: string; url: string } | undefined>(undefined);
  const auditionToggle = useRef<(() => void) | undefined>(undefined);
  const auditionReturn = useRef<{ position: number } | undefined>(undefined);
  const tabId = useRef(identity());
  const intent = useRef({ play: false, position: snapshot.position || 0 });
  const session = useRef<Session>({ id: identity(), trackId: '', seconds: 0, lastPosition: snapshot.position || 0 });
  const source = useRef({ trackId: '', url: '', fill: false });
  const initialSeekPending = useRef(false);
  const sourceAbort = useRef(new AbortController());
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retries = useRef(0);
  const lastProgress = useRef(Date.now());
  const recoveryPosition = useRef(0);
  const pendingStart = useRef<{ ids: string[]; index?: number; start: number } | null>(null);
  const pendingAudition = useRef<{ target: Track; start: number } | null>(null);
  const lastWorkerState = useRef({ key: '', at: 0 });
  const lastPersist = useRef({ at: 0, key: '' });
  const snapshotMounted = useRef(false);

  function updateClock(next: Partial<PlaybackClock>, bumpRevision = false): void {
    const current = clockRef.current;
    const position = next.position ?? current.position;
    const bufferedEnd = next.bufferedEnd ?? current.bufferedEnd;
    const playbackRate = next.playbackRate ?? current.playbackRate;
    const revision = bumpRevision ? current.revision + 1 : current.revision;
    if (position === current.position && bufferedEnd === current.bufferedEnd && playbackRate === current.playbackRate && revision === current.revision) return;
    clockRef.current = { position, bufferedEnd, playbackRate, revision };
    for (const listener of clockListeners.current) listener();
    if (revision !== current.revision) {
      for (const listener of revisionListeners.current) listener();
    }
  }
  const subscribeClock = useCallback((listener: () => void) => {
    clockListeners.current.add(listener);
    return () => { clockListeners.current.delete(listener); };
  }, []);
  const getClock = useCallback(() => clockRef.current, []);
  const subscribeRevision = useCallback((listener: () => void) => {
    revisionListeners.current.add(listener);
    return () => { revisionListeners.current.delete(listener); };
  }, []);
  const getRevision = useCallback(() => clockRef.current.revision, []);
  const getPlaybackRate = useCallback(() => audioRef.current?.playbackRate || 1, []);

  const trackById = useMemo(() => new Map(tracks.map(item => [item.id, item])), [tracks]);
  const trackId = auditionTrack?.id || snapshot.queueIds[snapshot.queueIndex] || '';
  const track = trackById.get(trackId) || auditionTrack;
  const queue = useMemo(() => snapshot.queueIds.map(id => trackById.get(id)).filter((item): item is Track => !!item), [snapshot.queueIds, trackById]);
  const nextId = auditionTrack || snapshot.repeat === 'one' ? '' : snapshot.queueIds[snapshot.queueIndex + 1] || (snapshot.repeat === 'all' && !snapshot.shuffle ? snapshot.queueIds[0] : '');
  const nextTrack = nextId && nextId !== trackId ? trackById.get(nextId) : undefined;
  const lyrics = useLyrics(track);
  useLyrics(nextTrack?.id === lyricsNextId ? nextTrack : undefined);

  function ensureAudioSession(): void {
    const audioSession = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (audioSession && audioSession.type !== 'playback') {
      try { audioSession.type = 'playback'; } catch { /* Ignore unsupported audio session changes. */ }
    }
  }

  function syncMediaMetadata(target: Track | undefined): void {
    if (!target || !('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: target.title,
      artist: target.artist,
      album: target.album,
      artwork: target.coverUrl ? [{ src: new URL(target.coverUrl, location.origin).href }] : [],
    });
  }

  const updatePrefetch = useEffectEvent((force = false) => {
    const audio = audioRef.current;
    const worker = navigator.serviceWorker?.controller;
    if (!audio || !worker || !cacheReady.current) return;
    let end = audio.currentTime;
    for (let i = 0; i < audio.buffered.length; i++) {
      if (audio.buffered.start(i) <= audio.currentTime + 0.1 && audio.buffered.end(i) >= audio.currentTime) end = audio.buffered.end(i);
    }
    const complete = Number.isFinite(audio.duration) && end >= audio.duration - 0.25;
    const ahead = end - audio.currentTime;
    if (!intent.current.play || audio.seeking || audio.readyState < 3 || !complete && ahead < PREFETCH_STOP) prefetching.current = false;
    else if (complete || ahead >= PREFETCH_START) prefetching.current = true;
    setLyricsNextId(prefetching.current ? nextTrack?.id || '' : '');
    const nextQuality = effectiveQualityFor(nextTrack);
    const nextUrl = prefetching.current && nextTrack && shouldBufferStream(nextTrack, nextQuality)
      ? streamURL(nextTrack, true, nextQuality) : '';
    const seeking = audio.seeking || audio.readyState < 3;
    const lowAhead = !complete && ahead < PREFETCH_STOP;
    const stateKey = `${source.current.url}|${nextUrl}|${prefetching.current ? 1 : 0}|${intent.current.play ? 1 : 0}|${complete ? 1 : 0}|${seeking ? 1 : 0}|${lowAhead ? 1 : 0}`;
    const now = Date.now();
    if (force || stateKey !== lastWorkerState.current.key || (intent.current.play && now - lastWorkerState.current.at >= 2500)) {
      worker.postMessage({ type: 'lilt-audio-state', current: source.current.url, next: nextUrl, prefetch: prefetching.current, playing: intent.current.play,
        ahead, complete, seeking, rate: estimatedByteRate(track, sourceQuality()) });
      lastWorkerState.current = { key: stateKey, at: now };
    }
  });

  function playbackError(): string {
    if (!navigator.onLine) return '当前无法连接，请联网后重试播放。';
    return sourceQuality() === 'original' ? '原件无法播放，请重试或切换其他音质。' : '音频加载失败，请重试播放。';
  }

  function cancelRecovery(reset = true): void {
    clearTimeout(retryTimer.current); retryTimer.current = undefined;
    sourceAbort.current.abort(); sourceAbort.current = new AbortController();
    if (reset) retries.current = 0;
  }

  function failPlayback(message: string): void {
    intent.current.play = false; setPlayRequested(false);
    cancelRecovery(); audioRef.current?.pause(); releaseLease();
    setLoading(false); setPlaying(false); setFailure(message); notify(message);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  }

  function tryPlay(): void {
    const audio = audioRef.current;
    if (!audio) return;
    ensureAudioSession();
    const signal = sourceAbort.current.signal;
    void audio.play().catch(error => {
      if (signal.aborted || !intent.current.play || error.name === 'AbortError' || error.name === 'NotSupportedError') return;
      failPlayback(error.name === 'NotAllowedError' ? '点击播放以继续。' : playbackError());
    });
  }

  function effectiveQualityFor(target: Track | undefined, mode = qualityModeRef.current, auto = autoQualityRef.current): Quality {
    const chosen: Quality = mode === 'auto' ? auto : mode;
    if (chosen === 'original' && mode === 'auto' && target?.mimeType && audioRef.current && !audioRef.current.canPlayType(target.mimeType)) {
      return 'standard';
    }
    return chosen;
  }

  function sourceQuality(): Quality {
    const url = source.current.url;
    if (url.includes('quality=compact')) return 'compact';
    if (url.includes('quality=standard')) return 'standard';
    return 'original';
  }

  function stepDownAutoQuality(reason: string): boolean {
    if (qualityModeRef.current !== 'auto' || isLANHost() || !track || auditionRef.current) return false;
    const current = sourceQuality();
    const nextQuality: Quality | undefined = current === 'original' ? 'standard' : current === 'standard' ? 'compact' : undefined;
    if (!nextQuality) return false;
    const now = Date.now();
    if (now - lastDegradeAt.current < 8000) return false;
    lastDegradeAt.current = now;
    goodSamples.current = 0;
    autoQualityRef.current = nextQuality;
    setAutoQuality(nextQuality);
    const pos = getPosition();
    notify(`${reason}，已切至${QUALITY_LABELS[nextQuality]}音质`);
    prepareSource(track, pos, intent.current.play, false, nextQuality);
    return true;
  }

  function setQualityMode(mode: QualityMode): void {
    writeLocal(QUALITY_STORAGE_KEY, mode);
    qualityModeRef.current = mode;
    setQualityModeState(mode);
    const nextAuto = mode === 'auto' ? initialAutoQuality() : autoQualityRef.current;
    if (mode === 'auto') {
      autoQualityRef.current = nextAuto;
      setAutoQuality(nextAuto);
      goodSamples.current = 0;
    }
    if (track && !auditionRef.current && audioRef.current?.getAttribute('src')) {
      const targetQuality = effectiveQualityFor(track, mode, nextAuto);
      if (targetQuality !== sourceQuality()) {
        prepareSource(track, getPosition(), intent.current.play, false, targetQuality);
        return;
      }
    }
    updatePrefetch(true);
  }

  function prepareSource(nextTrack: Track, start: number, autoplay: boolean, recovering = false, qualityOverride?: Quality): void {
    const audio = audioRef.current;
    if (!audio) return;
    const quality = qualityOverride ?? effectiveQualityFor(nextTrack);
    const url = playbackURL(nextTrack, quality);
    if (recovering) navigator.serviceWorker?.controller?.postMessage({ type: 'lilt-audio-reset', url });
    prefetching.current = false;
    cancelRecovery(!recovering);
    source.current = { trackId: nextTrack.id, url, fill: autoplay };
    if (session.current.trackId !== nextTrack.id) session.current = { id: identity(), trackId: nextTrack.id, seconds: 0, lastPosition: start };
    intent.current = { play: autoplay, position: start };
    setPlayRequested(autoplay); setFailure(''); updateClock({ position: start, bufferedEnd: 0 }, true);
    initialSeekPending.current = true;
    const now = Date.now();
    lastProgress.current = now; recoveryPosition.current = start;
    waitingSince.current = autoplay ? now : 0;
    setLoading(true);
    audio.volume = snapshot.volume;
    audio.preload = autoplay ? 'auto' : 'metadata';
    syncMediaMetadata(nextTrack);
    const worker = navigator.serviceWorker?.controller;
    if (worker) {
      worker.postMessage({ type: 'lilt-audio-state', current: url, next: '', prefetch: false, playing: autoplay, ahead: 0, seeking: autoplay,
        rate: estimatedByteRate(nextTrack, quality) });
      lastWorkerState.current = { key: `${url}||0|${autoplay ? 1 : 0}|0|${autoplay ? 1 : 0}|1`, at: now };
    }
    const sameSrc = audio.getAttribute('src') === url;
    audio.src = url;
    // Reuse the single active audio element without a redundant load() during autoplay track switches
    // so mobile browsers (especially iOS Safari/PWA) preserve the background audio session when locked.
    if (recovering || !autoplay || sameSrc) audio.load();
    if (autoplay) tryPlay();
  }

  function retryPlayback(immediate = false): void {
    const audio = audioRef.current;
    if (!audio || !track || !intent.current.play || retryTimer.current !== undefined) return;
    setLoading(true);
    if (!navigator.onLine) return;
    if (retries.current >= 3) { failPlayback('播放未恢复，请点击播放重试。'); return; }
    const attempt = retries.current++;
    retryTimer.current = setTimeout(() => {
      retryTimer.current = undefined;
      if (!intent.current.play || source.current.trackId !== track.id) return;
      const start = initialSeekPending.current ? intent.current.position : audio.currentTime;
      prepareSource(track, start, true, true);
    }, immediate ? 0 : 1000 * 2 ** attempt);
  }

  function claim(takeover = false): boolean {
    window.dispatchEvent(new Event('lilt-audio-claim'));
    const lease = readLocal<Lease | null>('lilt.playback-lease', null);
    if (!takeover && lease && lease.tabId !== tabId.current && lease.playing && Date.now() - lease.updatedAt < 9000) { setConflict(true); return false; }
    writeLocal('lilt.playback-lease', { tabId: tabId.current, updatedAt: Date.now(), playing: true });
    setConflict(false);
    return true;
  }

  function releaseLease(): void {
    const lease = readLocal<Lease | null>('lilt.playback-lease', null);
    if (lease?.tabId === tabId.current) writeLocal('lilt.playback-lease', { ...lease, playing: false, updatedAt: Date.now() });
  }

  function getPosition(): number {
    const audio = audioRef.current;
    return initialSeekPending.current || !audio?.getAttribute('src') ? intent.current.position : audio.currentTime;
  }
  const syncPosition = useEffectEvent((bumpRevision = false) => { updateClock({ position: getPosition() }, bumpRevision); });
  const syncMediaPosition = useEffectEvent(() => {
    const audio = audioRef.current;
    if (!audio || !('mediaSession' in navigator) || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        position: Math.max(0, Math.min(getPosition(), audio.duration)),
        playbackRate: audio.playbackRate,
      });
    } catch { /* Some browsers expose only partial Media Session support. */ }
  });
  const persist = useEffectEvent((force = true) => {
    if (auditionRef.current) return;
    const lease = readLocal<Lease | null>('lilt.playback-lease', null);
    if (lease?.playing && lease.tabId !== tabId.current && Date.now() - lease.updatedAt < 9000) return;
    const currentPos = getPosition();
    const now = Date.now();
    const key = `${trackId}|${snapshot.queueIndex}|${snapshot.queueIds.length}|${snapshot.shuffle ? 1 : 0}|${snapshot.repeat}|${snapshot.volume}|${Math.round(currentPos)}`;
    if (!force && (now - lastPersist.current.at < 10000 || key === lastPersist.current.key)) return;
    const state: PlayerState = { ...snapshot, trackId, position: currentPos, updatedAt: new Date(now).toISOString() };
    writeLocal('lilt.player', state);
    lastPersist.current = { at: now, key };
  });
  const finish = useEffectEvent((completed = false) => {
    if (auditionRef.current) return;
    const current = session.current;
    if (current.trackId && current.seconds > 0) recordHistory({ trackId: current.trackId, sessionId: current.id, seconds: Math.floor(current.seconds), completed });
  });

  function begin(ids: string[], index?: number, start = 0, autoplay = true, takeover = false): void {
    if (!ids.length) return;
    if (autoplay && !claim(takeover)) { pendingStart.current = { ids, index, start }; return; }
    pendingAudition.current = null;
    if (auditionRef.current) endAudition(false);
    pendingStart.current = null;
    finish();
    let nextIndex = index === undefined ? 0 : Math.max(0, Math.min(index, ids.length - 1));
    let queueIds = [...ids];
    if (snapshot.shuffle) {
      queueIds = index === undefined
        ? shuffledIds(ids)
        : [ids[nextIndex], ...shuffledIds(ids.filter((_, i) => i !== nextIndex))];
      nextIndex = 0;
    }
    intent.current = { play: autoplay, position: Math.max(0, start) };
    setPlayRequested(autoplay); cancelRecovery(); setFailure('');
    setSnapshot(old => ({ ...old, queueIds, queueIndex: nextIndex, position: start, trackId: queueIds[nextIndex] }));
    updateClock({ position: start }, true);
    session.current = { id: identity(), trackId: queueIds[nextIndex], seconds: 0, lastPosition: start };
    if (trackId === queueIds[nextIndex] && audioRef.current?.src && !audioRef.current.error) {
      audioRef.current.currentTime = start;
      if (autoplay) { source.current.fill = true; updatePrefetch(true); tryPlay(); }
      else audioRef.current.pause();
    } else { const nextTrack = trackById.get(queueIds[nextIndex]); if (nextTrack) prepareSource(nextTrack, start, autoplay); }
  }

  function play(takeover = false): void {
    if (takeover && pendingAudition.current) { const pending = pendingAudition.current; startAudition(pending.target, pending.start, true); return; }
    if (takeover && pendingStart.current) { const pending = pendingStart.current; begin(pending.ids, pending.index, pending.start, true, true); return; }
    if (!trackId || !audioRef.current?.src) { if (tracks.length) begin(tracks.map(item => item.id), undefined, 0, true, takeover); return; }
    if (!claim(takeover)) return;
    cancelRecovery(); setFailure(''); setPlayRequested(true);
    if (audioRef.current.error || failure) {
      if (track) prepareSource(track, initialSeekPending.current ? intent.current.position : audioRef.current.currentTime, true);
      return;
    }
    if (audioRef.current.ended) { session.current = { id: identity(), trackId, seconds: 0, lastPosition: 0 }; seek(0); }
    intent.current.play = true;
    source.current.fill = true;
    updatePrefetch(true);
    audioRef.current.preload = 'auto'; lastProgress.current = Date.now();
    setLoading(audioRef.current.readyState < 3); tryPlay();
  }
  // Source changes can discard the native pause event, so update playback state here.
  function pause(): void { intent.current.play = false; setPlayRequested(false); setPlaying(false); setLoading(false); cancelRecovery(); audioRef.current?.pause(); releaseLease(); persist(true); updatePrefetch(true); syncMediaPosition(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; }
  function seek(value: number): void {
    const audio = audioRef.current;
    if (!audio) return;
    const next = Math.max(0, Math.min(value, Number.isFinite(audio.duration) ? audio.duration : track?.duration || value));
    intent.current.position = next;
    lastProgress.current = Date.now();
    session.current.lastPosition = next;
    audio.currentTime = next;
    updateClock({ position: next }, true);
    syncMediaPosition();
    persist(true);
  }
  const next = useEffectEvent((automatic = false) => {
    if (auditionRef.current && !automatic) endAudition();
    if (!snapshot.queueIds.length) return;
    if (automatic && snapshot.repeat === 'one') { session.current = { id: identity(), trackId, seconds: 0, lastPosition: 0 }; seek(0); play(); return; }
    if (!claim()) return;
    let index = snapshot.queueIndex + 1;
    let queueIds = snapshot.queueIds;
    if (index >= snapshot.queueIds.length) {
      if (snapshot.repeat !== 'all') { pause(); return; }
      if (snapshot.shuffle) queueIds = shuffledIds(snapshot.queueIds);
      index = 0;
    }
    finish(automatic);
    intent.current = { play: true, position: 0 };
    setPlayRequested(true);
    updateClock({ position: 0 }, true);
    session.current = { id: identity(), trackId: queueIds[index], seconds: 0, lastPosition: 0 };
    setSnapshot(old => ({ ...old, queueIds, queueIndex: index, position: 0 }));
    if (queueIds[index] === source.current.trackId) { seek(0); play(); }
    else { const nextTrack = trackById.get(queueIds[index]); if (nextTrack) prepareSource(nextTrack, 0, true); }
  });
  function previous(): void {
    const auditioning = !!auditionRef.current;
    if (auditioning) endAudition();
    if (!auditioning && getPosition() > 3) { seek(0); return; }
    if (!claim()) return;
    const index = Math.max(0, snapshot.queueIndex - 1);
    finish(); session.current = { id: identity(), trackId: snapshot.queueIds[index], seconds: 0, lastPosition: 0 };
    setSnapshot(old => ({ ...old, queueIndex: index, position: 0 })); updateClock({ position: 0 }, true);
    const previousTrack = trackById.get(snapshot.queueIds[index]); if (previousTrack) prepareSource(previousTrack, 0, true);
  }
  function enqueue(ids: string[], nextUp = false): void {
    if (!snapshot.queueIds.length) { begin(ids, 0, 0, false); return; }
    setSnapshot(old => {
      const nextIds = [...old.queueIds];
      nextIds.splice(nextUp ? old.queueIndex + 1 : nextIds.length, 0, ...ids);
      return { ...old, queueIds: nextIds };
    });
    notify(nextUp ? '已设为下一首' : '已加入播放队列');
  }
  function reorder(from: number, to: number): void {
    setSnapshot(old => {
      const entries = old.queueIds.map((id, index) => ({ id, current: index === old.queueIndex }));
      const [entry] = entries.splice(from, 1);
      entries.splice(to, 0, entry);
      return { ...old, queueIds: entries.map(item => item.id), queueIndex: entries.findIndex(item => item.current) };
    });
  }
  function removeEntries(remove: (id: string, index: number) => boolean): void {
    // Indices distinguish the current entry from other occurrences of the same track.
    const entries = snapshot.queueIds.map((id, index) => ({ id, index })).filter(entry => !remove(entry.id, entry.index));
    if (entries.length === snapshot.queueIds.length) return;
    const queueIds = entries.map(entry => entry.id);
    const currentIndex = entries.findIndex(entry => entry.index === snapshot.queueIndex);
    if (auditionRef.current && currentIndex < 0) endAudition(false);
    if (currentIndex >= 0) {
      setSnapshot(old => ({ ...old, queueIds, queueIndex: currentIndex }));
    } else if (!entries.length) {
      pause(); updateClock({ position: 0, bufferedEnd: 0 }, true);
      setSnapshot(old => ({ ...old, queueIds: [], queueIndex: 0, trackId: '', position: 0 }));
    } else {
      const following = entries.findIndex(entry => entry.index > snapshot.queueIndex);
      const queueIndex = following >= 0 ? following : entries.length - 1;
      finish(); cancelRecovery(); setFailure('');
      intent.current = { play: intent.current.play, position: 0 };
      updateClock({ position: 0 }, true);
      session.current = { id: identity(), trackId: queueIds[queueIndex], seconds: 0, lastPosition: 0 };
      setSnapshot(old => ({ ...old, queueIds, queueIndex, trackId: queueIds[queueIndex], position: 0 }));
      const nextTrack = trackById.get(queueIds[queueIndex]);
      if (nextTrack) prepareSource(nextTrack, 0, intent.current.play);
    }
  }
  function remove(index: number): void { removeEntries((_id, entryIndex) => entryIndex === index); }
  function removeTracks(ids: string[]): void {
    const removed = new Set(ids);
    removeEntries(id => removed.has(id));
  }
  function setVolume(volume: number): void { setSnapshot(old => ({ ...old, volume })); if (audioRef.current) audioRef.current.volume = volume; }

  function setPlaybackRate(rate: number): void {
    const audio = audioRef.current;
    if (audio) { audio.defaultPlaybackRate = rate; audio.playbackRate = rate; audio.preservesPitch = true; }
    updateClock({ playbackRate: rate }, true);
    syncMediaPosition();
  }
  function playbackURL(target: Track, quality = effectiveQualityFor(target)): string {
    const local = auditionAudio.current;
    return auditionRef.current?.id === target.id && local?.trackId === target.id && local.version === target.audioVersion
      ? local.url : streamURL(target, !!navigator.serviceWorker?.controller && shouldBufferStream(target, quality), quality);
  }
  function setAuditionSource(target: Track, url?: string): void {
    if (url) { auditionAudio.current = { trackId: target.id, version: target.audioVersion, url }; return; }
    const local = auditionAudio.current;
    if (local?.trackId !== target.id || local.version !== target.audioVersion) return;
    if (source.current.url === local.url) endAudition();
    auditionAudio.current = undefined;
  }
  function setAuditionToggle(toggle?: () => void): void { auditionToggle.current = toggle; }
  function startAudition(target: Track, start = 0, takeover = false): void {
    if (!claim(takeover)) { pendingAudition.current = { target, start }; return; }
    pendingAudition.current = null; pendingStart.current = null;
    if (!auditionRef.current) { finish(); persist(true); auditionReturn.current = { position: getPosition() }; }
    auditionRef.current = target; setAuditionTrack(target);
    intent.current = { play: true, position: start };
    setPlayRequested(true); updateClock({ position: start }, true); prefetching.current = false; cancelRecovery(); setFailure('');
    session.current = { id: identity(), trackId: target.id, seconds: 0, lastPosition: start };
    if (source.current.url === playbackURL(target) && audioRef.current?.src && !audioRef.current.error) {
      initialSeekPending.current = audioRef.current.readyState < 1;
      if (!initialSeekPending.current) audioRef.current.currentTime = start;
      tryPlay();
    }
    else prepareSource(target, start, true);
  }
  function endAudition(restore = true): void {
    if (!auditionRef.current) return;
    pause(); setPlaybackRate(1);
    auditionRef.current = undefined; setAuditionTrack(undefined);
    const saved = auditionReturn.current; auditionReturn.current = undefined;
    if (restore && saved) {
      const original = trackById.get(snapshot.queueIds[snapshot.queueIndex]);
      setSnapshot(old => ({ ...old, position: saved.position }));
      updateClock({ position: saved.position }, true); intent.current = { play: false, position: saved.position };
      session.current = { id: identity(), trackId: original?.id || '', seconds: 0, lastPosition: saved.position };
      if (original) prepareSource(original, saved.position, false);
      else { audioRef.current?.removeAttribute('src'); audioRef.current?.load(); }
    }
  }

  const onCanPlay = useEffectEvent(() => {
    const audio = audioRef.current;
    if (!audio || audio.readyState < 1) return;
    if (initialSeekPending.current) {
      const start = Math.min(intent.current.position, Number.isFinite(audio.duration) ? audio.duration : intent.current.position);
      if (Math.abs(audio.currentTime - start) > 0.2) audio.currentTime = start;
      session.current.lastPosition = start; initialSeekPending.current = false;
    }
    syncPosition(true);
    syncMediaPosition();
    setLoading(intent.current.play && audio.readyState < 3);
    if (intent.current.play && audio.readyState >= 3 && audio.paused && claim()) tryPlay();
  });
  const onProgress = useEffectEvent(() => {
    const audio = audioRef.current;
    if (!audio) return;
    lastProgress.current = Date.now();
    let end = audio.currentTime;
    for (let i = 0; i < audio.buffered.length; i++) {
      if (audio.buffered.start(i) <= audio.currentTime + 0.1 && audio.buffered.end(i) >= audio.currentTime) end = audio.buffered.end(i);
    }
    updateClock({ bufferedEnd: end });
    updatePrefetch();
  });
  const onWaiting = useEffectEvent(() => {
    if (intent.current.play) {
      setLoading(true);
      if (!waitingSince.current) waitingSince.current = Date.now();
    }
    updatePrefetch();
  });
  const onPlaying = useEffectEvent(() => {
    lastProgress.current = Date.now();
    waitingSince.current = 0;
    syncPosition(true); syncMediaPosition(); setLoading(false); setFailure(''); onProgress();
  });
  const onRateChange = useEffectEvent(() => { updateClock({ playbackRate: audioRef.current?.playbackRate || 1 }, true); syncMediaPosition(); });
  const onTime = useEffectEvent(() => {
    const audio = audioRef.current;
    if (!audio || initialSeekPending.current) return;
    const delta = audio.currentTime - session.current.lastPosition;
    if (!auditionRef.current && !audio.paused && !audio.seeking && delta > 0) {
      session.current.seconds += delta; lastProgress.current = Date.now(); waitingSince.current = 0;
      if (audio.currentTime - recoveryPosition.current >= 5) retries.current = 0;
    }
    session.current.lastPosition = audio.currentTime;
    updateClock({ position: audio.currentTime });
    if (intent.current.play && cacheReady.current && Date.now() - lastWorkerState.current.at >= 5000) updatePrefetch();
  });
  const onPlay = useEffectEvent(() => { if (!intent.current.play) { audioRef.current?.pause(); return; } setPlaying(true); syncMediaPosition(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; });
  const onPause = useEffectEvent(() => {
    const audio = audioRef.current;
    // A queued pause event can arrive after playback has already resumed.
    if (audio && !audio.paused) return;
    if (intent.current.play && !initialSeekPending.current && !audio?.error && !audio?.ended && retryTimer.current === undefined) {
      intent.current.play = false; setPlayRequested(false); setLoading(false); cancelRecovery();
    }
    syncPosition(true); setPlaying(false); finish(); persist(true); syncMediaPosition();
    if (!intent.current.play) {
      releaseLease(); updatePrefetch(true);
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    }
  });
  const onEnded = useEffectEvent(() => { if (auditionRef.current) { pause(); return; } finish(true); next(true); });
  const onError = useEffectEvent(() => {
    const audio = audioRef.current;
    if (!audio || !audio.error || audio.error.code === 1) return;
    setPlaying(false);
    if (!intent.current.play) { setLoading(false); setFailure(playbackError()); return; }
    if (audio.error.code === 3) { failPlayback(playbackError()); return; }
    const code = audio.error.code;
    setLoading(true);
    const signal = sourceAbort.current.signal;
    void (async () => {
      try {
        const response = await fetch(source.current.url, { method: 'HEAD', credentials: 'same-origin', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
        if (signal.aborted || !intent.current.play) return;
        if (response.status === 401) { failPlayback('设备授权已失效，请重新打开服务。'); return; }
        if (response.status === 404) { failPlayback('曲目已不可用，请选择其他曲目。'); return; }
        const mime = response.headers.get('Content-Type')?.split(';')[0];
        if (response.ok && code === 4 && mime && !audio.canPlayType(mime)) {
          if (sourceQuality() === 'original' && track && !auditionRef.current) {
            notify('浏览器不支持原格式，已切至标准音质');
            prepareSource(track, getPosition(), true, false, 'standard');
            return;
          }
          failPlayback(playbackError()); return;
        }
        if (!response.ok && ![408, 429, 500, 502, 503, 504].includes(response.status)) { failPlayback(playbackError()); return; }
        retryPlayback();
      } catch (error) {
        if (signal.aborted || !intent.current.play) return;
        if (isTransient(error)) retryPlayback(); else failPlayback(playbackError());
      }
    })();
  });

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const handlers = { loadedmetadata: onCanPlay, canplay: onCanPlay, seeked: onCanPlay, progress: onProgress, playing: onPlaying, waiting: onWaiting, seeking: onWaiting, timeupdate: onTime, ratechange: onRateChange, play: onPlay, pause: onPause, ended: onEnded, error: onError };
    for (const [event, handler] of Object.entries(handlers)) audio.addEventListener(event, handler);
    return () => { for (const [event, handler] of Object.entries(handlers)) audio.removeEventListener(event, handler); };
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !trackId || !track) { pause(); if (audio) { audio.removeAttribute('src'); audio.load(); } source.current = { trackId: '', url: '', fill: false }; updateClock({ bufferedEnd: 0 }, true); updatePrefetch(true); return; }
    if (source.current.trackId !== trackId) prepareSource(track, intent.current.position, intent.current.play);
    return () => { if (source.current.trackId === trackId) cancelRecovery(); };
  }, [trackId, !!track]);

  useEffect(() => { updatePrefetch(); }, [nextId, nextTrack?.audioVersion, snapshot.repeat, snapshot.shuffle, qualityMode, autoQuality]);

  const mediaPlay = useEffectEvent(() => play());
  const mediaPause = useEffectEvent(() => pause());
  const mediaPrevious = useEffectEvent(() => previous());
  const mediaNext = useEffectEvent(() => next());
  const mediaSeek = useEffectEvent((details: MediaSessionActionDetails) => seek(details.seekTime ?? getPosition()));
  const mediaBack = useEffectEvent((details: MediaSessionActionDetails) => seek(getPosition() - (details.seekOffset || 10)));
  const mediaForward = useEffectEvent((details: MediaSessionActionDetails) => seek(getPosition() + (details.seekOffset || 10)));
  const onPlaybackKey = useEffectEvent((event: KeyboardEvent) => {
    if (document.querySelector('.mv-player')) return;
    if (conflict || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    const inputs = auditionToggle.current && event.key === ' ' ? 'input:not([type="range"]):not([type="checkbox"]), textarea, select, [role="textbox"]' : 'input:not([type="range"]), textarea, select, [role="textbox"]';
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest(inputs))) return;
    if (event.shiftKey && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (auditionToggle.current && event.key.startsWith('Arrow')) {
      // The workbench owns navigation keys; never seek or switch a hidden queue.
      return;
    }

    switch (event.key) {
      case ' ':
        if (auditionToggle.current) { event.preventDefault(); if (!event.repeat) auditionToggle.current(); break; }
        if (!queue.length && !auditionRef.current) return;
        event.preventDefault();
        if (!event.repeat) { if (intent.current.play) pause(); else play(); }
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        if (!track) return;
        event.preventDefault();
        if (event.shiftKey) {
          if (!event.repeat) { if (event.key === 'ArrowLeft') previous(); else next(); }
        } else seek(getPosition() + (event.key === 'ArrowLeft' ? -5 : 5));
        break;
      case 'ArrowUp':
      case 'ArrowDown':
        event.preventDefault();
        setVolume(Math.max(0, Math.min(1, snapshot.volume + (event.key === 'ArrowUp' ? 0.05 : -0.05))));
        break;
    }
  });
  useEffect(() => {
    // Capture before focused buttons and ranges perform their native key actions.
    document.addEventListener('keydown', onPlaybackKey, true);
    return () => document.removeEventListener('keydown', onPlaybackKey, true);
  }, []);
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = { play: mediaPlay, pause: mediaPause, previoustrack: mediaPrevious, nexttrack: mediaNext, seekto: mediaSeek, seekbackward: mediaBack, seekforward: mediaForward };
    for (const [action, handler] of Object.entries(handlers)) { try { navigator.mediaSession.setActionHandler(action as MediaSessionAction, handler!); } catch { /* Unsupported actions remain ordinary player controls. */ } }
    return () => { for (const action of Object.keys(handlers)) { try { navigator.mediaSession.setActionHandler(action as MediaSessionAction, null); } catch {} } };
  }, []);

  const heartbeat = useEffectEvent(() => {
    updatePrefetch();
    const lease = readLocal<Lease | null>('lilt.playback-lease', null);
    if (intent.current.play && lease?.tabId === tabId.current) writeLocal('lilt.playback-lease', { ...lease, updatedAt: Date.now() });
    if (!lease?.playing || lease.tabId === tabId.current) persist(false);
    const audio = audioRef.current;
    if (!intent.current.play || !audio) return;
    const now = Date.now();
    if (audio.readyState < 3) {
      if (!waitingSince.current) waitingSince.current = now;
      const stalledMs = now - waitingSince.current;
      const curQ = sourceQuality();
      const coldStart = clockRef.current.bufferedEnd <= 0.1;
      const origWait = coldStart ? 10000 : 5000;
      const stdWait = coldStart ? 12000 : 6000;
      if (qualityModeRef.current === 'auto' && !isLANHost() && ((curQ === 'original' && stalledMs >= origWait) || (curQ === 'standard' && stalledMs >= stdWait))) {
        if (stepDownAutoQuality('网络较慢')) return;
      }
      if (document.visibilityState === 'visible' && now - lastProgress.current > 18000) retryPlayback();
    } else {
      waitingSince.current = 0;
    }
  });
  const historyHeartbeat = useEffectEvent(() => { if (playing) finish(); });
  const onStorage = useEffectEvent((event: StorageEvent) => {
    if (event.key !== 'lilt.playback-lease' || !intent.current.play) return;
    const lease = readLocal<Lease | null>('lilt.playback-lease', null);
    if (lease?.playing && lease.tabId !== tabId.current) { pause(); notify('已在另一个标签页继续播放'); }
  });
  const leave = useEffectEvent(() => { finish(); pause(); });
  const videoClaim = useEffectEvent(() => pause());
  const reconnect = useEffectEvent(() => { if (intent.current.play && audioRef.current && (audioRef.current.error || audioRef.current.readyState < 3)) { retries.current = 0; retryPlayback(true); } });
  const visible = useEffectEvent(() => {
    if (document.visibilityState === 'hidden') { persist(true); return; }
    lastProgress.current = Date.now();
    syncPosition(true);
    syncMediaPosition();
    updatePrefetch(true);
  });
  const onWorkerMessage = useEffectEvent((event: MessageEvent) => {
    const data = event.data;
    if (data?.type === 'lilt-audio-ready') {
      cacheReady.current = true;
      if (typeof data.bps === 'number' && data.bps > 0) measuredBps.current = data.bps;
      updatePrefetch(true);
      return;
    }
    if (data?.type !== 'lilt-audio-metrics' || typeof data.bps !== 'number' || data.bps <= 0) return;
    const bps = data.bps;
    measuredBps.current = bps;
    if (qualityModeRef.current !== 'auto' || auditionRef.current) return;
    const curQ = sourceQuality();
    const audio = audioRef.current;
    let ahead = 0;
    if (audio) {
      for (let i = 0; i < audio.buffered.length; i++) {
        if (audio.buffered.start(i) <= audio.currentTime + 0.1 && audio.buffered.end(i) >= audio.currentTime) {
          ahead = audio.buffered.end(i) - audio.currentTime;
        }
      }
    }
    const isCurrentUrl = data.url === source.current.url;
    if (isCurrentUrl && intent.current.play && !data.complete) {
      if (curQ === 'original' && bps < 140 * 1024 && ahead < 10) {
        stepDownAutoQuality('网络较慢');
        return;
      }
      if (curQ === 'standard' && bps < 34 * 1024 && ahead < 8) {
        stepDownAutoQuality('网络较慢');
        return;
      }
    }
    // Gentle upgrade for upcoming tracks once sustained bandwidth recovers.
    const now = Date.now();
    const targetAuto = autoQualityRef.current;
    if (targetAuto === 'compact' && bps >= 110 * 1024 && now - lastDegradeAt.current > 45000) {
      goodSamples.current++;
      if (goodSamples.current >= 2) {
        goodSamples.current = 0;
        autoQualityRef.current = 'standard';
        setAutoQuality('standard');
        updatePrefetch(true);
      }
    } else if (targetAuto === 'standard' && (!isMobileClient() || isLANHost()) && bps >= 320 * 1024 && now - lastDegradeAt.current > 60000) {
      goodSamples.current++;
      if (goodSamples.current >= 3) {
        goodSamples.current = 0;
        autoQualityRef.current = 'original';
        setAutoQuality('original');
        updatePrefetch(true);
      }
    } else if (bps < 80 * 1024) {
      goodSamples.current = 0;
    }
  });
  const onConnectionChange = useEffectEvent(() => {
    if (qualityModeRef.current !== 'auto') return;
    const nextAuto = initialAutoQuality();
    if (nextAuto !== autoQualityRef.current) {
      autoQualityRef.current = nextAuto;
      setAutoQuality(nextAuto);
      updatePrefetch(true);
    }
  });
  useEffect(() => {
    const ping = () => { lastWorkerState.current = { key: '', at: 0 }; navigator.serviceWorker?.controller?.postMessage({ type: 'lilt-audio-ping' }); };
    navigator.serviceWorker?.addEventListener('message', onWorkerMessage);
    navigator.serviceWorker?.addEventListener('controllerchange', ping);
    ping();
    const conn = networkInfo();
    conn?.addEventListener?.('change', onConnectionChange);
    window.addEventListener('storage', onStorage);
    window.addEventListener('lilt-video-claim', videoClaim);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', visible);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', visible);
    return () => { cancelRecovery(); conn?.removeEventListener?.('change', onConnectionChange); window.removeEventListener('storage', onStorage); window.removeEventListener('lilt-video-claim', videoClaim); window.removeEventListener('pagehide', leave); window.removeEventListener('pageshow', visible); window.removeEventListener('online', reconnect); document.removeEventListener('visibilitychange', visible); navigator.serviceWorker?.removeEventListener('message', onWorkerMessage); navigator.serviceWorker?.removeEventListener('controllerchange', ping); };
  }, []);
  useEffect(() => {
    if (!playRequested) return;
    const tick = setInterval(heartbeat, 2000);
    return () => clearInterval(tick);
  }, [playRequested]);
  useEffect(() => {
    if (!playing) return;
    const historyTick = setInterval(historyHeartbeat, 60000);
    return () => clearInterval(historyTick);
  }, [playing]);
  useEffect(() => {
    if (!snapshotMounted.current) { snapshotMounted.current = true; return; }
    persist(true);
  }, [snapshot]);
  useEffect(() => {
    syncMediaMetadata(track);
  }, [track?.title, track?.artist, track?.album, track?.coverUrl]);

  return {
    audioRef, lyrics, snapshot, track, trackId, queue, playing, loading, playRequested, failure,
    conflict, setConflict, qualityMode, activeQuality, setQualityMode,
    subscribeClock, getClock, subscribeRevision, getRevision, getPlaybackRate,
    begin, play, pause, seek, getPosition, next, previous, enqueue, reorder, remove, removeTracks, setVolume,
    startAudition, endAudition, setAuditionSource, setAuditionToggle, setPlaybackRate, auditionTrack,
    toggleShuffle: () => setSnapshot(old => {
      if (old.shuffle || !old.queueIds.length) return { ...old, shuffle: !old.shuffle };
      return { ...old, shuffle: true, queueIds: [old.queueIds[old.queueIndex], ...shuffledIds(old.queueIds.filter((_, index) => index !== old.queueIndex))], queueIndex: 0 };
    }),
    toggleRepeat: () => setSnapshot(old => ({ ...old, repeat: old.repeat === 'off' ? 'all' : old.repeat === 'all' ? 'one' : 'off' })),
    clear: () => { endAudition(false); pause(); updateClock({ position: 0, bufferedEnd: 0 }, true); setSnapshot(old => ({ ...old, queueIds: [], queueIndex: 0, trackId: '', position: 0 })); },
  };
}
export type Player = ReturnType<typeof usePlayer>;

export function usePlaybackClock(player: Player): PlaybackClock {
  return useSyncExternalStore(player.subscribeClock, player.getClock, player.getClock);
}

export function useClockRevision(player: Player): number {
  return useSyncExternalStore(player.subscribeRevision, player.getRevision, player.getRevision);
}
