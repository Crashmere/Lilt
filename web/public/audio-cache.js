const AUDIO_CACHE = 'lilt-audio-v1';
const AUDIO_FILE_LIMIT = 128 * 1024 * 1024;
const AUDIO_CACHE_LIMIT = 256 * 1024 * 1024;
const AUDIO_CACHE_COUNT = 48;
const AUDIO_MAX_CHUNK = 2 * 1024 * 1024;
const AUDIO_MIN_CHUNK = 256 * 1024;
const AUDIO_FIRST_AAC_CHUNK = 384 * 1024;
const AUDIO_FIRST_ORIG_CHUNK = 2 * 1024 * 1024;
const AUDIO_NEXT_AAC_CHUNK = 384 * 1024;
const AUDIO_NEXT_ORIG_CHUNK = 512 * 1024;
const AUDIO_NEXT_RATE = 192 * 1024;
const AUDIO_NEXT_FULL_RATE = 512 * 1024;
const AUDIO_SMALL_FILE_LIMIT = 10 * 1024 * 1024;
const AUDIO_STREAM_WINDOW = 8 * 1024 * 1024;
const AUDIO_FAST_THROUGHPUT = 1024 * 1024;
const AUDIO_MAX_FILL_SECONDS = 120;
const AUDIO_CLIENT_TTL = 90000;
const AUDIO_VERIFY_TTL = 180000;
const AUDIO_VALID_QUALITIES = new Set(['original', 'standard', 'compact']);

const audioEntries = new Map();
const audioClients = new Map();
const audioEditors = new Map();
const audioChecks = new Map();
const audioVerified = new Map();
const audioPrefetchDone = new Map();
const audioPrefetchBackoff = new Map();
const audioBypass = new Set();
const audioConstructed = new Set();
let audioStorage = Promise.resolve();
let audioNetwork = Promise.resolve();
let audioPumping;
let audioPumpWake;
let audioPumpTimer;
let audioPumpDirty = false;
let audioForeground = 0;
let audioPageUntil = 0;
let audioActive;
let audioThroughput = 0;
let audioLastMetricAt = 0;

function audioURL(value) {
  try {
    const url = new URL(value, self.location.origin);
    const quality = url.searchParams.get('quality') || '';
    return url.origin === self.location.origin && /^\/lilt\/api\/tracks\/[^/]+\/stream$/.test(url.pathname)
      && AUDIO_VALID_QUALITIES.has(quality) && url.searchParams.get('buffer') === '1'
      && /^[a-f0-9]{64}$/.test(url.searchParams.get('v') || '') ? url.href : '';
  } catch { return ''; }
}

function audioIsLAN() {
  const host = self.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || /^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) || /\.local$/i.test(host);
}

function audioMarkBypass(url) {
  if (!url) return;
  if (audioBypass.size >= 256 && !audioBypass.has(url)) audioBypass.clear();
  audioBypass.add(url);
}

function audioQuality(url) {
  try { return new URL(url).searchParams.get('quality') || 'original'; }
  catch { return 'original'; }
}

function audioExpectedETag(url) {
  try {
    const parsed = new URL(url);
    return `"${parsed.searchParams.get('v')}-${parsed.searchParams.get('quality')}"`;
  } catch { return ''; }
}

function audioMarkVerified(url, etag, size, headers) {
  if (!url || !etag || !size) return;
  if (audioVerified.size >= 128 && !audioVerified.has(url)) audioVerified.clear();
  audioVerified.set(url, { at: Date.now(), etag, size, headers });
}

function audioIsFreshlyVerified(url, etag, size) {
  const rec = audioVerified.get(url);
  return !!rec && Date.now() - rec.at < AUDIO_VERIFY_TTL && rec.etag === etag && rec.size === size;
}

function audioChunkSize(quality, first = false) {
  const isAAC = quality === 'standard' || quality === 'compact';
  if (audioThroughput <= 0) return first ? (isAAC ? AUDIO_FIRST_AAC_CHUNK : AUDIO_FIRST_ORIG_CHUNK) : (isAAC ? 512 * 1024 : AUDIO_MAX_CHUNK);
  if (first) {
    if (audioThroughput < 100 * 1024) return isAAC ? AUDIO_MIN_CHUNK : 512 * 1024;
    if (audioThroughput < 300 * 1024) return isAAC ? AUDIO_FIRST_AAC_CHUNK : 1024 * 1024;
    return isAAC ? 512 * 1024 : AUDIO_MAX_CHUNK;
  }
  const maxForQuality = isAAC ? 1024 * 1024 : AUDIO_MAX_CHUNK;
  const target = Math.round(audioThroughput * 4);
  return Math.max(AUDIO_MIN_CHUNK, Math.min(maxForQuality, Math.ceil(target / (64 * 1024)) * 64 * 1024));
}

function audioBroadcastMetrics(url, sampleBps, complete, force = false) {
  const now = Date.now();
  if (!force && !complete && now - audioLastMetricAt < 1500) return;
  audioLastMetricAt = now;
  const payload = {
    type: 'lilt-audio-metrics',
    url,
    quality: audioQuality(url),
    bps: Math.round(audioThroughput),
    sampleBps: Math.round(sampleBps),
    complete: !!complete,
  };
  void self.clients.matchAll({ type: 'window' }).then(list => {
    for (const client of list) client.postMessage(payload);
  }).catch(() => undefined);
}

function audioRecordSpeed(bytes, elapsedMs, url, complete, force = false) {
  if (bytes < 32 * 1024) return;
  const sample = Math.min(50 * 1024 * 1024, (bytes * 1000) / Math.max(1, elapsedMs));
  audioThroughput = audioThroughput > 0 ? audioThroughput * 0.65 + sample * 0.35 : sample;
  audioBroadcastMetrics(url, sample, complete, force);
}

function audioWake(entry) {
  for (const wake of entry.waiters) wake();
  entry.waiters.clear();
}

function audioMarkPrefetchDone(url) {
  if (audioPrefetchDone.size >= 128) audioPrefetchDone.clear();
  audioPrefetchDone.set(url, true);
}

function audioRecordPrefetchFailure(url, terminal = false) {
  if (audioPrefetchBackoff.size >= 128 && !audioPrefetchBackoff.has(url)) audioPrefetchBackoff.clear();
  const prev = audioPrefetchBackoff.get(url) || { failures: 0, retryAt: 0, terminal: false };
  prev.failures++;
  prev.terminal = prev.terminal || terminal;
  prev.retryAt = Date.now() + 1000 * 2 ** Math.min(3, prev.failures - 1);
  audioPrefetchBackoff.set(url, prev);
}

function audioStates() {
  return [...audioClients.values()].filter(state => Date.now() - state.at <= AUDIO_CLIENT_TTL);
}

function audioEditorStates() {
  return [...audioEditors.values()].filter(state => Date.now() - state.at <= AUDIO_CLIENT_TTL);
}

function audioRequested(url) {
  // Editor preloading is explicit demand, independent of audible playback intent.
  return audioEditorStates().some(state => state.url === url)
    || audioStates().some(state => state.playing && (state.current === url || state.next === url && state.prefetch));
}

function audioWanted(entry) {
  return audioEditorStates().some(state => state.url === entry.url) || audioStates().some(state => state.current === entry.url || state.next === entry.url);
}

function audioRetain(size) {
  const total = () => [...audioEntries.values()].reduce((sum, entry) => sum + (entry.size || 0), 0);
  for (const entry of [...audioEntries.values()].sort((a, b) => a.at - b.at)) {
    if (total() + size <= AUDIO_CACHE_LIMIT && audioEntries.size < AUDIO_CACHE_COUNT) break;
    if (entry.loading || entry.publishing || entry.consumers.size || audioWanted(entry)) continue;
    entry.discarded = true; entry.abort?.abort(); audioWake(entry); audioEntries.delete(entry.url);
  }
  return total() + size <= AUDIO_CACHE_LIMIT;
}

function audioRange(value, size) {
  if (!value) return { start: 0, end: size - 1, partial: false, openEnd: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || !match[1] && !match[2]) return;
  const openEnd = !!match[1] && !match[2];
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && start < size ? { start, end, partial: true, openEnd } : undefined;
}

// Sorted sparse parts let metadata tail reads and seeks share the same bytes as the fill.
function audioPart(entry, offset) {
  let low = 0, high = entry.parts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (entry.parts[mid].start + entry.parts[mid].bytes.length <= offset) low = mid + 1;
    else high = mid;
  }
  return { index: low, part: entry.parts[low] };
}

function audioMissing(entry, offset) {
  while (offset < entry.size) {
    const { part } = audioPart(entry, offset);
    if (!part || part.start > offset) return offset;
    offset = part.start + part.bytes.length;
  }
  return entry.size;
}

function audioPlan(entry) {
  if (entry.loading || entry.initializing || entry.complete || entry.error || entry.discarded) return;
  const states = audioStates();
  const paused = states.some(state => state.current === entry.url && !state.playing);
  const current = states.filter(state => state.current === entry.url && state.playing);
  const next = states.filter(state => state.next === entry.url && state.prefetch && state.playing);
  const editor = audioEditorStates().some(state => state.url === entry.url);
  let consumerStart;
  for (const consumer of [...entry.consumers].reverse()) {
    if (consumer.offset <= consumer.end && audioMissing(entry, consumer.offset) === consumer.offset) {
      consumerStart = consumer.offset;
      break;
    }
  }
  const activeConsumer = !paused && consumerStart !== undefined;
  if (!current.length && !next.length && !editor && !activeConsumer) return;
  const quality = audioQuality(entry.url);
  const isSmall = entry.size <= AUDIO_SMALL_FILE_LIMIT || quality !== 'original';
  // Finish caching the active track promptly on LAN or fast links so the SW
  // pump never lingers past Chromium's 5-minute execution timeout.
  const fastFill = isSmall || audioIsLAN() || audioThroughput >= AUDIO_FAST_THROUGHPUT;
  const urgent = current.some(state => state.seeking || state.ahead < 30 || fastFill)
    || (activeConsumer && !current.length && !next.length && !editor);
  if (!urgent && audioForeground > 0) return;
  const start = consumerStart !== undefined ? consumerStart : audioMissing(entry, 0);
  if (start >= entry.size) return;
  const rate = Math.max(12 * 1024, ...current.map(state => state.rate || entry.rate), entry.rate || 0);
  const minFillRate = Math.max(rate * 1.5, Math.ceil(entry.size / AUDIO_MAX_FILL_SECONDS));
  const fullNext = next.some(state => state.complete);
  const nextChunkBase = quality === 'original' ? AUDIO_NEXT_ORIG_CHUNK : AUDIO_NEXT_AAC_CHUNK;
  const nextLimit = Math.min(entry.size, Math.max(nextChunkBase, Math.ceil(entry.rate * 15) + (quality === 'original' ? 256 * 1024 : 64 * 1024)));
  if (!current.length && !editor && !activeConsumer && !fullNext && entry.received >= nextLimit) return;
  const due = Math.max(entry.retryAt, urgent || editor ? 0 : Math.max(entry.paceAt, audioPageUntil));
  const adaptive = audioChunkSize(quality, false);
  const length = urgent || editor || fullNext
    ? adaptive
    : current.length
      ? Math.min(adaptive, Math.max(AUDIO_MIN_CHUNK, Math.ceil(minFillRate * 15)))
      : Math.min(nextChunkBase, Math.max(AUDIO_MIN_CHUNK, nextLimit - entry.received));
  const { part } = audioPart(entry, start);
  const pacingRate = urgent || editor
    ? 0
    : current.length
      ? (fastFill ? 0 : minFillRate)
      : fullNext
        ? (fastFill ? 0 : AUDIO_NEXT_FULL_RATE)
        : AUDIO_NEXT_RATE;
  return {
    entry,
    start,
    end: Math.min(entry.size - 1, start + length - 1, part ? part.start - 1 : entry.size - 1),
    due,
    priority: urgent ? 0 : current.length || editor ? 1 : 2,
    rate: pacingRate,
  };
}

function audioPrefetchCandidate() {
  if (audioForeground > 0) return;
  for (const state of audioStates()) {
    if (!state.playing || !state.prefetch || !state.next) continue;
    const url = state.next;
    if (audioEntries.has(url) || audioPrefetchDone.has(url)) continue;
    const backoff = audioPrefetchBackoff.get(url);
    if (backoff && (backoff.terminal || backoff.failures > 3)) continue;
    return { url, due: Math.max(backoff?.retryAt || 0, audioPageUntil), priority: 2, prefetchInit: true, at: Number.MAX_SAFE_INTEGER };
  }
}

async function audioPrefetchInit(url) {
  if (audioEntries.has(url) || audioPrefetchDone.has(url)) return;
  const saved = await caches.open(AUDIO_CACHE).then(cache => cache.match(url)).catch(() => undefined);
  if (saved) { audioMarkPrefetchDone(url); return; }
  if (!audioRequested(url) || audioEntries.has(url)) return;
  let resolveEntry;
  const ready = new Promise(yes => { resolveEntry = yes; });
  const pending = { url, loading: ready, at: Date.now() };
  audioEntries.set(url, pending);
  let resolved = false;
  const finishLoading = result => { if (!resolved) { resolved = true; resolveEntry(result); } };
  await audioWithNetwork(async () => {
    if (audioEntries.get(url) !== pending || !audioRequested(url)) {
      if (audioEntries.get(url) === pending) audioEntries.delete(url);
      finishLoading({});
      return;
    }
    const started = Date.now();
    const abort = new AbortController();
    const activeMarker = { url, initializing: true, abort };
    audioActive = activeMarker;
    const quality = audioQuality(url);
    const firstChunk = quality === 'original' ? AUDIO_NEXT_ORIG_CHUNK : AUDIO_NEXT_AAC_CHUNK;
    try {
      const response = await fetch(url, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45000)]),
        headers: { Range: `bytes=0-${firstChunk - 1}` },
      });
      if (response.status === 401 || response.status === 403) audioVerified.clear();
      if (!response.ok) {
        audioRecordPrefetchFailure(url, response.status === 401 || response.status === 403 || response.status === 404);
        if (audioEntries.get(url) === pending) audioEntries.delete(url);
        finishLoading({});
        return;
      }
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
      const size = Number(match?.[3]);
      const etag = response.headers.get('ETag');
      const retainable = size > 0 && size <= AUDIO_FILE_LIMIT && audioRetain(size);
      if (response.status !== 206 || !match || Number(match[1]) !== 0 || !retainable || etag !== audioExpectedETag(url)) {
        await response.body?.cancel();
        if (size > AUDIO_FILE_LIMIT) { audioMarkBypass(url); audioMarkPrefetchDone(url); }
        else audioRecordPrefetchFailure(url, size > 0 && size <= AUDIO_FILE_LIMIT ? retainable : true);
        if (audioEntries.get(url) === pending) audioEntries.delete(url);
        finishLoading({});
        return;
      }
      audioMarkVerified(url, etag, size, response.headers);
      const rate = Number(response.headers.get('X-Lilt-Bitrate')) / 8 || (quality === 'compact' ? 12 * 1024 : quality === 'standard' ? 24 * 1024 : 140 * 1024);
      const end = Math.min(size - 1, firstChunk - 1);
      const entry = {
        url, size, etag, rate, received: 0, complete: false, initializing: true, abort, hadAuth: true,
        headers: response.headers, parts: [], consumers: new Set(), waiters: new Set(),
        at: Date.now(), failures: 0, retryAt: 0, paceAt: started + (end + 1) / AUDIO_NEXT_RATE * 1000,
      };
      audioActive = entry;
      audioEntries.set(url, entry);
      audioPrefetchBackoff.delete(url);
      finishLoading({ entry });
      if (!audioRequested(url)) abort.abort();
      try { await audioRead(entry, response, 0, end, Date.now()); }
      catch (error) { if (!abort.signal.aborted) { if (error.terminal) entry.error = error; entry.failures = 1; entry.retryAt = Date.now() + 1000; } }
      finally { entry.initializing = false; entry.abort = undefined; audioActive = undefined; audioWake(entry); }
    } catch {
      if (!abort.signal.aborted) audioRecordPrefetchFailure(url);
      if (audioEntries.get(url) === pending) audioEntries.delete(url);
      finishLoading({});
    } finally {
      if (audioActive === activeMarker) audioActive = undefined;
    }
  });
}

function audioWithNetwork(task) {
  const work = audioNetwork.catch(() => undefined).then(task);
  audioNetwork = work.catch(() => undefined);
  return work;
}

async function audioRead(entry, response, start, end, startedAt = Date.now()) {
  if (response.status === 401 || response.status === 403) audioVerified.clear();
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
  if (response.status !== 206 || !response.body || !match || Number(match[1]) !== start || Number(match[2]) !== end
    || Number(match[3]) !== entry.size || Number(response.headers.get('Content-Length')) !== end - start + 1
    || response.headers.get('ETag') !== entry.etag) {
    await response.body?.cancel();
    const error = new Error('Audio range or version changed');
    error.terminal = response.status === 401 || response.status === 403 || response.status === 404 || response.status === 200 || response.status === 206;
    throw error;
  }
  audioMarkVerified(entry.url, entry.etag, entry.size, response.headers);
  const reader = response.body.getReader();
  let offset = start;
  let chunkBytes = 0;
  let lastProgressReport = startedAt;
  try {
    while (offset <= end) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Incomplete audio response');
      if (offset + value.length > end + 1) throw new Error('Invalid audio response length');
      const { index, part } = audioPart(entry, offset);
      if (part && part.start < offset + value.length) throw new Error('Overlapping audio response');
      entry.parts.splice(index, 0, { start: offset, bytes: value });
      entry.received += value.length;
      chunkBytes += value.length;
      offset += value.length;
      audioWake(entry);
      const now = Date.now();
      if (now - lastProgressReport >= 2000 && chunkBytes >= 16 * 1024) {
        audioRecordSpeed(chunkBytes, now - startedAt, entry.url, false, false);
        lastProgressReport = now;
      }
    }
    audioRecordSpeed(chunkBytes, Date.now() - startedAt, entry.url, entry.received === entry.size, entry.received === entry.size);
    // Completion is determined by validated bytes, not by a later transport EOF.
    if (entry.received === entry.size) {
      entry.complete = true; entry.publishing = true; audioWake(entry);
      await audioPersist(entry);
      entry.publishing = false;
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

async function audioPumpLoop() {
  while (true) {
    audioPumpDirty = false;
    const plans = [...audioEntries.values()].map(audioPlan).filter(Boolean);
    const prefetchInit = audioPrefetchCandidate();
    if (prefetchInit) plans.push(prefetchInit);
    if (!plans.length) return;
    const now = Date.now();
    const ready = plans.filter(plan => plan.due <= now).sort((a, b) => a.priority - b.priority || (a.entry ? a.entry.at : a.at) - (b.entry ? b.entry.at : b.at));
    if (!ready.length) {
      const delay = Math.max(1, Math.min(...plans.map(plan => plan.due)) - now);
      await new Promise(resolve => {
        audioPumpWake = resolve;
        audioPumpTimer = setTimeout(() => { audioPumpTimer = undefined; audioPumpWake = undefined; resolve(); }, delay);
      });
      continue;
    }
    const plan = ready[0];
    if (plan.prefetchInit) { await audioPrefetchInit(plan.url); continue; }
    const entry = plan.entry;
    await audioWithNetwork(async () => {
      const activePlan = audioPlan(entry);
      if (!activePlan || activePlan.due > Date.now()) return;
      const started = Date.now(), before = entry.received;
      entry.abort = new AbortController(); audioActive = entry;
      try {
        const response = await fetch(entry.url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(45000)]),
          headers: { Range: `bytes=${activePlan.start}-${activePlan.end}`, 'If-Range': entry.etag } });
        await audioRead(entry, response, activePlan.start, activePlan.end, Date.now());
        entry.failures = 0; entry.retryAt = 0;
      } catch (error) {
        if (!entry.abort.signal.aborted) {
          entry.failures++;
          entry.retryAt = Date.now() + 1000 * 2 ** Math.min(3, entry.failures - 1);
          if (error.terminal || entry.failures > 3) { entry.error = error; audioWake(entry); }
        }
      } finally {
        if (activePlan.rate) entry.paceAt = Math.max(Date.now(), started + (entry.received - before) / activePlan.rate * 1000);
        audioActive = undefined; entry.abort = undefined;
      }
    });
  }
}

function audioPump() {
  if (!audioPumping) {
    audioPumping = audioPumpLoop().finally(() => {
      audioPumping = undefined;
      if (audioPumpDirty) { audioPumpDirty = false; audioPump(); }
    });
  }
  return audioPumping;
}

function audioWakePump() {
  if (audioPumpTimer) { clearTimeout(audioPumpTimer); audioPumpTimer = undefined; }
  if (audioPumpWake) { const wake = audioPumpWake; audioPumpWake = undefined; wake(); }
  else if (audioPumping) audioPumpDirty = true;
  return audioPump();
}

function audioBody(entry, start, end) {
  const consumer = { offset: start, end };
  let canceled = false;
  entry.consumers.add(consumer);
  const finish = () => { entry.consumers.delete(consumer); audioWake(entry); };
  return new ReadableStream({
    async pull(controller) {
      while (!canceled) {
        if (consumer.offset > end) { finish(); controller.close(); return; }
        if (entry.discarded) { finish(); controller.error(new Error('Audio request superseded')); return; }
        const { part } = audioPart(entry, consumer.offset);
        if (part && part.start <= consumer.offset) {
          const from = consumer.offset - part.start;
          const length = Math.min(part.bytes.length - from, end - consumer.offset + 1);
          controller.enqueue(part.bytes.slice(from, from + length)); consumer.offset += length; return;
        }
        if (entry.error) { finish(); controller.error(entry.error); return; }
        const waiting = new Promise(resolve => entry.waiters.add(resolve));
        void audioWakePump();
        await waiting;
      }
    },
    cancel() { canceled = true; finish(); },
  });
}

function audioResponse(entry, range) {
  // Bound open-ended JS ReadableStream responses so long tracks close cleanly
  // instead of keeping a Service Worker stream alive past browser idle limits;
  // follow-up Range requests hit the completed cache seamlessly.
  const end = !entry.blob && range.partial && range.openEnd && range.end - range.start + 1 > AUDIO_STREAM_WINDOW
    ? Math.min(entry.size - 1, range.start + AUDIO_STREAM_WINDOW - 1)
    : range.end;
  const headers = new Headers(entry.headers);
  headers.delete('Content-Encoding'); headers.delete('Content-Range');
  headers.set('Accept-Ranges', 'bytes'); headers.set('Content-Length', String(end - range.start + 1));
  if (range.partial) headers.set('Content-Range', `bytes ${range.start}-${end}/${entry.size}`);
  headers.set('X-Lilt-Buffer', entry.complete ? 'complete' : 'stream');
  return new Response(entry.blob ? entry.blob.slice(range.start, end + 1).stream() : audioBody(entry, range.start, end), { status: range.partial ? 206 : 200, headers });
}

function audioPersist(entry) {
  audioStorage = audioStorage.catch(() => undefined).then(async () => {
    const cache = await caches.open(AUDIO_CACHE);
    const records = [];
    for (const key of await cache.keys()) {
      const response = await cache.match(key);
      if (response) records.push({ key, size: Number(response.headers.get('Content-Length')) || 0, at: Number(response.headers.get('X-Lilt-Cached-At')) || 0 });
    }
    let total = entry.size, count = 1;
    for (const record of records.sort((a, b) => b.at - a.at)) {
      if (new URL(record.key.url).pathname === new URL(entry.url).pathname || total + record.size > AUDIO_CACHE_LIMIT || count >= AUDIO_CACHE_COUNT) {
        audioPrefetchDone.delete(record.key.url);
        await cache.delete(record.key);
      } else { total += record.size; count++; }
    }
    const response = audioResponse(entry, { start: 0, end: entry.size - 1, partial: false });
    response.headers.set('X-Lilt-Cached-At', String(Date.now()));
    await cache.put(entry.url, response);
    audioMarkPrefetchDone(entry.url);
  });
  return audioStorage.catch(() => undefined);
}

async function audioCheck(request, url) {
  let pending = audioChecks.get(url);
  if (!pending) {
    pending = fetch(url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(15000) }).then(res => {
        if (res.status === 401 || res.status === 403) audioVerified.clear();
        return res;
      }).finally(() => { if (audioChecks.get(url) === pending) audioChecks.delete(url); });
    audioChecks.set(url, pending);
  }
  const response = await new Promise((resolve, reject) => {
    if (request.signal?.aborted) { reject(request.signal.reason || new DOMException('Aborted', 'AbortError')); return; }
    const onAbort = () => reject(request.signal.reason || new DOMException('Aborted', 'AbortError'));
    request.signal?.addEventListener('abort', onAbort, { once: true });
    pending.then(res => { request.signal?.removeEventListener('abort', onAbort); resolve(res); },
      err => { request.signal?.removeEventListener('abort', onAbort); reject(err); });
  });
  return response.clone();
}

async function audioLoad(request, url) {
  const expectedETag = audioExpectedETag(url);
  const saved = await caches.open(AUDIO_CACHE).then(cache => cache.match(url)).catch(() => undefined);
  if (saved) {
    const savedSize = Number(saved.headers.get('Content-Length')) || 0;
    const savedETag = saved.headers.get('ETag') || '';
    if (savedSize > 0 && savedETag === expectedETag && audioRetain(savedSize)) {
      if (audioIsFreshlyVerified(url, savedETag, savedSize)) {
        const blob = await saved.blob();
        return { entry: { url, size: blob.size, etag: savedETag, received: blob.size, complete: true, hadAuth: true, headers: saved.headers, blob, consumers: new Set(), waiters: new Set(), at: Date.now() } };
      }
      const check = await audioCheck(request, url);
      if (!check.ok) return { response: check };
      if (check.headers.get('ETag') === savedETag && Number(check.headers.get('Content-Length')) === savedSize) {
        audioMarkVerified(url, savedETag, savedSize, check.headers);
        const blob = await saved.blob();
        return { entry: { url, size: blob.size, etag: savedETag, received: blob.size, complete: true, hadAuth: true, headers: check.headers, blob, consumers: new Set(), waiters: new Set(), at: Date.now() } };
      }
      audioPrefetchDone.delete(url);
      await caches.open(AUDIO_CACHE).then(cache => cache.delete(url)).catch(() => undefined);
    }
  }
  if (!audioRequested(url)) return { response: await fetch(request) };
  let resolve, reject;
  const ready = new Promise((yes, no) => { resolve = yes; reject = no; });
  const download = audioWithNetwork(async () => {
    const started = Date.now();
    const abort = new AbortController();
    const start = Number(/^bytes=(\d+)-/.exec(request.headers.get('Range') || '')?.[1] || 0);
    const current = audioEditorStates().some(state => state.url === url) || audioStates().some(state => state.current === url && state.playing);
    const quality = audioQuality(url);
    const length = current ? audioChunkSize(quality, true) : (quality === 'original' ? AUDIO_NEXT_ORIG_CHUNK : AUDIO_NEXT_AAC_CHUNK);
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45000)]), headers: { Range: `bytes=${start}-${start + length - 1}` } });
    if (response.status === 401 || response.status === 403) audioVerified.clear();
    if (!response.ok) { resolve({ response }); return; }
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
    const size = Number(match?.[3]);
    const etag = response.headers.get('ETag');
    if (response.status !== 206 || !match || size <= 0 || size > AUDIO_FILE_LIMIT || !audioRetain(size) || etag !== expectedETag) {
      await response.body?.cancel();
      if (size > AUDIO_FILE_LIMIT) { audioMarkBypass(url); audioMarkPrefetchDone(url); }
      resolve({ response: await fetch(request) }); return;
    }
    audioMarkVerified(url, etag, size, response.headers);
    const rate = Number(response.headers.get('X-Lilt-Bitrate')) / 8 || (quality === 'compact' ? 12 * 1024 : quality === 'standard' ? 24 * 1024 : 140 * 1024);
    const entry = { url, size, etag, rate, received: 0, complete: false, initializing: true, abort, hadAuth: true, headers: response.headers, parts: [], consumers: new Set(), waiters: new Set(), at: Date.now(), failures: 0, retryAt: 0, paceAt: current ? 0 : started + length / AUDIO_NEXT_RATE * 1000 };
    audioActive = entry;
    resolve({ entry, download });
    if (!audioRequested(url)) abort.abort();
    try { await audioRead(entry, response, start, Math.min(size - 1, start + length - 1), Date.now()); }
    catch (error) { if (!abort.signal.aborted) { if (error.terminal) entry.error = error; entry.failures = 1; entry.retryAt = Date.now() + 1000; } }
    finally { entry.initializing = false; entry.abort = undefined; audioActive = undefined; audioWake(entry); }
  }).catch(error => { reject(error); });
  return ready;
}

async function audioFetch(event, url) {
  const request = event.request;
  let entry = audioEntries.get(url);
  if (entry?.loading) {
    const loaded = await entry.loading;
    if (!loaded.entry) return fetch(request);
    entry = loaded.entry;
    if (!audioIsFreshlyVerified(url, entry.etag, entry.size)) {
      const check = await audioCheck(request, url);
      if (!check.ok) return check;
      if (check.headers.get('ETag') !== entry.etag) return fetch(request);
      audioMarkVerified(url, entry.etag, entry.size, check.headers);
    }
  } else if (entry && !entry.discarded) {
    if (!audioIsFreshlyVerified(url, entry.etag, entry.size)) {
      let check;
      try { check = await audioCheck(request, url); }
      catch (err) {
        // Keep serving already-authorized bytes of the active track through brief mobile drops.
        const activeCurrent = entry.hadAuth && audioStates().some(state => state.current === url);
        if (!activeCurrent) throw err;
        check = undefined;
      }
      if (check) {
        if (!check.ok) return check;
        if (check.headers.get('ETag') !== entry.etag || Number(check.headers.get('Content-Length')) !== entry.size) {
          entry.discarded = true; entry.abort?.abort(); audioWake(entry); audioEntries.delete(url); audioVerified.delete(url); return fetch(request);
        }
        audioMarkVerified(url, entry.etag, entry.size, check.headers);
      }
    }
    if (entry.error && !entry.complete) { entry.error = undefined; entry.failures = 0; entry.retryAt = 0; }
  } else {
    const loading = audioLoad(request, url);
    const pending = { url, loading, at: Date.now() };
    audioEntries.set(url, pending);
    let loaded;
    try { loaded = await loading; }
    catch (error) { if (audioEntries.get(url) === pending) audioEntries.delete(url); throw error; }
    if (!loaded.entry) { audioEntries.delete(url); return loaded.response; }
    entry = loaded.entry; audioEntries.set(url, entry);
    if (loaded.download) event.waitUntil(loaded.download.then(() => audioWakePump()));
  }
  entry.at = Date.now();
  const range = audioRange(request.headers.get('Range'), entry.size);
  if (!range) return fetch(request);
  const response = audioResponse(entry, range);
  event.waitUntil(audioWakePump());
  return response;
}

self.addEventListener('message', event => {
  const data = event.data;
  if (data?.type === 'lilt-audio-ping') {
    event.source?.postMessage({ type: 'lilt-audio-ready', bps: Math.round(audioThroughput) });
    return;
  }
  if (data?.type === 'lilt-audio-reset') {
    const resetUrl = audioURL(data.url);
    audioBypass.delete(resetUrl);
    audioConstructed.delete(resetUrl);
    audioPrefetchDone.delete(resetUrl);
    audioPrefetchBackoff.delete(resetUrl);
    const entry = audioEntries.get(resetUrl);
    if (entry && !entry.loading && !entry.complete) { entry.error = undefined; entry.failures = 0; entry.retryAt = 0; audioWake(entry); }
  } else if (data?.type === 'lilt-audio-editor' && event.source?.id) {
    const url = audioURL(data.url);
    if (url) audioEditors.set(event.source.id, { url, at: Date.now() });
    else audioEditors.delete(event.source.id);
    for (const [id, state] of audioEditors) if (Date.now() - state.at > AUDIO_CLIENT_TTL) audioEditors.delete(id);
    event.ports[0]?.postMessage({ ready: true });
  } else if (data?.type === 'lilt-audio-state' && event.source?.id) {
    audioClients.set(event.source.id, { current: audioURL(data.current), next: audioURL(data.next), prefetch: !!data.prefetch,
      playing: !!data.playing, ahead: Math.max(0, Number(data.ahead) || 0), rate: Math.max(0, Number(data.rate) || 0), complete: !!data.complete, seeking: !!data.seeking, at: Date.now() });
    for (const [id, state] of audioClients) if (Date.now() - state.at > AUDIO_CLIENT_TTL) audioClients.delete(id);
  } else return;
  if (audioActive) {
    const plan = audioActive.initializing ? audioRequested(audioActive.url) : audioPlan(audioActive);
    const urgentElsewhere = audioStates().some(state => state.playing && state.current && state.current !== audioActive.url && (state.seeking || state.ahead < 15));
    const activeUrgent = audioStates().some(state => state.playing && state.current === audioActive.url && (state.seeking || state.ahead < 15));
    if (!plan || urgentElsewhere && !activeUrgent) audioActive.abort?.abort();
  }
  for (const entry of audioEntries.values()) if (!entry.loading) audioWake(entry);
  event.waitUntil(audioWakePump());
});

self.addEventListener('fetch', event => {
  const url = event.request.method === 'GET' && audioURL(event.request.url);
  if (url) {
    if (audioBypass.has(url) && !audioConstructed.has(url)) return;
    // Chrome rejects mixing native response URLs with constructed range responses.
    // Keep bypassed (>128 MiB) tracks purely native from request #1; wrap all other
    // native fallbacks (such as paused metadata probes) so later cached ranges match.
    event.respondWith(audioFetch(event, url).then(response => {
      if (!response.url) {
        if (audioConstructed.size >= 256) audioConstructed.clear();
        audioConstructed.add(url);
        return response;
      }
      if (audioBypass.has(url) && !audioConstructed.has(url)) return response;
      if (audioConstructed.size >= 256) audioConstructed.clear();
      audioConstructed.add(url);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }));
    return;
  }
  const path = new URL(event.request.url).pathname;
  if (event.request.method !== 'GET' || !/^\/lilt\/api\/(library$|tracks\/[^/]+\/(cover|lyrics)$)/.test(path)) return;
  const holdMs = path.endsWith('/library') ? 800 : 250;
  audioForeground++;
  audioPageUntil = Math.max(audioPageUntil, Date.now() + holdMs);
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request);
      if (response.status === 401 || response.status === 403) audioVerified.clear();
      audioPageUntil = Math.max(audioPageUntil, Date.now() + holdMs);
      return response;
    } finally { audioForeground--; event.waitUntil(audioWakePump()); }
  })());
});
