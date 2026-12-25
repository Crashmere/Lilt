package music

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

type PlaybackInfo struct {
	Path       string `json:"-"`
	Format     string `json:"format"`
	Bitrate    int64  `json:"bitrate"`
	SampleRate int    `json:"sampleRate"`
	Channels   int    `json:"channels"`
}

type playbackCall struct {
	done chan struct{}
	info PlaybackInfo
	err  error
}

const maxWarmupDuration = 30 * 60

func compatibleOriginalForQuality(track Track, quality string) bool {
	if track.Format != "aac" {
		return false
	}
	if track.Container != "mp4" && track.MIMEType != "audio/mp4" {
		return false
	}
	if track.Channels < 1 || track.Channels > 2 || track.SampleRate <= 0 || track.SampleRate > 48000 {
		return false
	}
	switch quality {
	case "standard":
		return track.Bitrate > 0 && track.Bitrate <= 224000
	case "compact":
		return track.Bitrate > 0 && track.Bitrate <= 112000
	default:
		return false
	}
}

func playbackEncodeTimeout(duration float64) time.Duration {
	timeout := 5 * time.Minute
	if duration > 0 {
		scaled := time.Duration(duration/20)*time.Second + 3*time.Minute
		if scaled > timeout {
			timeout = scaled
		}
	}
	if timeout > 45*time.Minute {
		timeout = 45 * time.Minute
	}
	return timeout
}

func playbackCached(dataDir, fingerprint, quality string) (PlaybackInfo, bool) {
	dir := filepath.Join(dataDir, "playback", fingerprint)
	path := filepath.Join(dir, quality+".m4a")
	meta := filepath.Join(dir, quality+".json")
	if data, err := os.ReadFile(meta); err == nil {
		var info PlaybackInfo
		if json.Unmarshal(data, &info) == nil {
			if stat, e := os.Stat(path); e == nil && stat.Size() > 0 {
				info.Path = path
				return info, true
			}
		}
	}
	return PlaybackInfo{}, false
}

func encodePlaybackDerivative(ctx context.Context, dataDir string, track Track, fingerprint, original, quality string, threads int) (PlaybackInfo, error) {
	if quality != "standard" && quality != "compact" {
		return PlaybackInfo{}, ErrInvalid
	}
	if info, ok := playbackCached(dataDir, fingerprint, quality); ok {
		return info, nil
	}
	dir := filepath.Join(dataDir, "playback", fingerprint)
	path := filepath.Join(dir, quality+".m4a")
	meta := filepath.Join(dir, quality+".json")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return PlaybackInfo{}, err
	}
	if _, err := os.Stat(path); os.IsNotExist(err) {
		temp, err := os.CreateTemp(dir, ".encode-*.m4a")
		if err != nil {
			return PlaybackInfo{}, err
		}
		name := temp.Name()
		temp.Close()
		defer os.Remove(name)
		bitrate := "192k"
		if quality == "compact" {
			bitrate = "96k"
		}
		channels := min(max(track.Channels, 1), 2)
		rate := track.SampleRate
		if rate <= 0 {
			rate = 44100
		}
		rate = min(max(rate, 8000), 48000)
		t := strconv.Itoa(max(1, threads))
		encCtx, cancel := context.WithTimeout(ctx, playbackEncodeTimeout(track.Duration))
		defer cancel()
		_, err = runMedia(encCtx, "ffmpeg", "-nostdin", "-v", "error", "-y", "-threads", t, "-filter_threads", "1", "-protocol_whitelist", "file,pipe", "-format_whitelist", allowedFormats, "-i", original, "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1", "-c:a", "aac", "-b:a", bitrate, "-ac", strconv.Itoa(channels), "-ar", strconv.Itoa(rate), "-threads", t, "-movflags", "+faststart", "-f", "ipod", name)
		if err != nil {
			return PlaybackInfo{}, fmt.Errorf("兼容音频生成失败：%w", err)
		}
		f, err := os.Open(name)
		if err != nil {
			return PlaybackInfo{}, err
		}
		err = f.Sync()
		f.Close()
		if err != nil {
			return PlaybackInfo{}, err
		}
		if err = os.Rename(name, path); err != nil {
			return PlaybackInfo{}, err
		}
		if err = syncDir(dir); err != nil {
			return PlaybackInfo{}, err
		}
	}
	result, err := probe(ctx, path)
	if err != nil {
		return PlaybackInfo{}, err
	}
	info := PlaybackInfo{Path: path, Format: "aac"}
	for _, stream := range result.Streams {
		if stream.CodecType == "audio" {
			info.Bitrate, _ = strconv.ParseInt(stream.BitRate, 10, 64)
			info.SampleRate, _ = strconv.Atoi(stream.SampleRate)
			info.Channels = stream.Channels
			break
		}
	}
	if info.Bitrate <= 0 {
		info.Bitrate, _ = strconv.ParseInt(result.Format.BitRate, 10, 64)
	}
	if err = writeJSONFile(meta, info); err != nil {
		return PlaybackInfo{}, err
	}
	return info, nil
}

func (s *Store) playback(ctx context.Context, track Track, fingerprint, original, quality string) (PlaybackInfo, error) {
	if quality == "original" || compatibleOriginalForQuality(track, quality) {
		return PlaybackInfo{Path: original, Format: track.Format, Bitrate: track.Bitrate, SampleRate: track.SampleRate, Channels: track.Channels}, nil
	}
	if quality != "standard" && quality != "compact" {
		return PlaybackInfo{}, ErrInvalid
	}
	if info, ok := playbackCached(s.dir, fingerprint, quality); ok {
		return info, nil
	}
	key := fingerprint + ":" + quality
	s.playbackMu.Lock()
	call, exists := s.playbackCalls[key]
	if !exists {
		call = &playbackCall{done: make(chan struct{})}
		s.playbackCalls[key] = call
		s.mvWorkers.Add(1)
		go func() {
			defer s.mvWorkers.Done()
			defer func() {
				s.playbackMu.Lock()
				delete(s.playbackCalls, key)
				s.playbackMu.Unlock()
				close(call.done)
			}()
			select {
			case s.playbackSem <- struct{}{}:
				defer func() { <-s.playbackSem }()
			case <-s.mvContext.Done():
				call.err = s.mvContext.Err()
				return
			}
			// Detached from individual HTTP range probes so a quick browser probe
			// cancellation does not discard a nearly finished transcode.
			encCtx, cancel := context.WithTimeout(s.mvContext, playbackEncodeTimeout(track.Duration))
			defer cancel()
			call.info, call.err = encodePlaybackDerivative(encCtx, s.dir, track, fingerprint, original, quality, 2)
		}()
	}
	s.playbackMu.Unlock()
	select {
	case <-call.done:
		return call.info, call.err
	case <-ctx.Done():
		return PlaybackInfo{}, ctx.Err()
	}
}

func (s *Store) removePlaybackTemps() error {
	root := filepath.Join(s.dir, "playback")
	entries, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == "mv" {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		files, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if strings.HasPrefix(f.Name(), ".encode-") || strings.HasPrefix(f.Name(), ".lilt-") {
				if info, err := f.Info(); err == nil && time.Since(info.ModTime()) < 30*time.Minute {
					continue
				}
				_ = os.Remove(filepath.Join(dir, f.Name()))
			}
		}
	}
	return nil
}

func (s *Store) queuePlaybackWarmup(trackID string) {
	if s.warmupCh == nil || trackID == "" {
		return
	}
	select {
	case s.warmupCh <- trackID:
	default:
	}
}

// StartPlaybackWarmup runs one gentle background worker to pre-generate
// standard (192k) and compact (96k) AAC derivatives for newly published tracks.
func (s *Store) StartPlaybackWarmup() {
	if s.warmupCh == nil {
		return
	}
	s.mvWorkers.Add(1)
	go func() {
		defer s.mvWorkers.Done()
		for {
			select {
			case <-s.mvContext.Done():
				return
			case id := <-s.warmupCh:
				t, hash, relative, err := s.track(s.mvContext, id)
				if err != nil || t.DeletedAt != "" || t.Duration > maxWarmupDuration {
					continue
				}
				original, err := s.objectPath(relative)
				if err != nil {
					continue
				}
				for _, quality := range []string{"standard", "compact"} {
					if s.mvContext.Err() != nil {
						return
					}
					if compatibleOriginalForQuality(t, quality) {
						continue
					}
					if _, ok := playbackCached(s.dir, hash, quality); ok {
						continue
					}
					if _, err := s.playback(s.mvContext, t, hash, original, quality); err != nil && s.mvContext.Err() == nil {
						log.Printf("playback warmup %s (%s): %v", id, quality, err)
					}
					select {
					case <-time.After(150 * time.Millisecond):
					case <-s.mvContext.Done():
						return
					}
				}
			}
		}
	}()
}

// Pretranscode generates missing AAC playback derivatives for all active tracks
// using a read-only SQLite connection so it can safely run alongside the server.
func Pretranscode(ctx context.Context, dataDir string, workers int, qualities []string) (map[string]any, error) {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	dbPath := filepath.Join(abs, "lilt.sqlite")
	if info, err := os.Lstat(dbPath); err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("existing catalog required at %s", dbPath)
	}
	if workers < 1 {
		workers = 1
	}
	if workers > 8 {
		workers = 8
	}
	validQualities := []string{}
	for _, q := range qualities {
		q = strings.TrimSpace(q)
		if q == "standard" || q == "compact" {
			validQualities = append(validQualities, q)
		}
	}
	if len(validQualities) == 0 {
		validQualities = []string{"standard", "compact"}
	}
	dsn := (&url.URL{Scheme: "file", Path: dbPath}).String() + "?mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(10000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	type job struct {
		track    Track
		hash     string
		original string
		quality  string
	}
	rows, err := db.QueryContext(ctx, "SELECT fingerprint, original_path, document FROM tracks WHERE deleted_at IS NULL")
	if err != nil {
		return nil, err
	}
	var jobs []job
	var skipped int64
	seen := map[string]bool{}
	for rows.Next() {
		var hash, relative, raw string
		if err = rows.Scan(&hash, &relative, &raw); err != nil {
			rows.Close()
			return nil, err
		}
		if !safeRelative(relative) {
			continue
		}
		var t Track
		if err = json.Unmarshal([]byte(raw), &t); err != nil {
			continue
		}
		orig := filepath.Join(abs, relative)
		for _, q := range validQualities {
			key := hash + ":" + q
			if seen[key] {
				continue
			}
			seen[key] = true
			if compatibleOriginalForQuality(t, q) {
				skipped++
				continue
			}
			if _, ok := playbackCached(abs, hash, q); ok {
				skipped++
				continue
			}
			jobs = append(jobs, job{track: t, hash: hash, original: orig, quality: q})
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}

	total := int64(len(jobs))
	var done, failed atomic.Int64
	start := time.Now()
	log.Printf("pretranscode: %d pending, %d already cached, workers=%d, qualities=%v", total, skipped, workers, validQualities)

	ch := make(chan job)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range ch {
				if ctx.Err() != nil {
					return
				}
				if _, err := encodePlaybackDerivative(ctx, abs, j.track, j.hash, j.original, j.quality, 1); err != nil {
					failed.Add(1)
					log.Printf("pretranscode failed %s (%s): %v", j.track.ID, j.quality, err)
				} else {
					n := done.Add(1)
					if n%100 == 0 || n == total {
						elapsed := time.Since(start).Round(time.Second)
						log.Printf("pretranscode progress: %d/%d encoded (%d failed, elapsed %s)", n, total, failed.Load(), elapsed)
					}
				}
			}
		}()
	}
	for _, j := range jobs {
		select {
		case ch <- j:
		case <-ctx.Done():
			break
		}
	}
	close(ch)
	wg.Wait()
	return map[string]any{
		"status":  "ok",
		"encoded": done.Load(),
		"skipped": skipped,
		"failed":  failed.Load(),
		"elapsed": time.Since(start).Round(time.Millisecond).String(),
	}, ctx.Err()
}
