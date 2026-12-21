package main

import (
	"bytes"
	"encoding/binary"
	"math"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/fiber/v3"
)

const (
	audioFormatS16LE  uint8 = 1
	audioFormatF32LE  uint8 = 2
	maxAudioFrameSize       = 65536
	maxRoomAudioRing        = 256
	audioPacketTTL          = 10 * time.Second
	emauHeaderBytes         = 28
)

type audioPacket struct {
	seq         uint32
	peerID      string
	sampleRate  uint32
	timestampMs float64
	channels    uint8
	format      uint8
	payload     []byte
	createdAt   time.Time
}

type audioRoom struct {
	expiry  *time.Timer
	nextSeq uint32
	packets []audioPacket
}

func (r *audioRoom) prune(now time.Time) {
	cutoff := now.Add(-audioPacketTTL)
	keep := 0
	for keep < len(r.packets) && !r.packets[keep].createdAt.After(cutoff) {
		keep++
	}
	if keep > 0 {
		r.packets = append([]audioPacket(nil), r.packets[keep:]...)
	}
}

// Called under the lobby lock. Capture only the room code and timer, so
// deleting a room immediately releases its packets even before expiry.
func (l *lobby) scheduleAudioExpiry(code string) {
	ar := l.audio[code]
	if ar == nil || ar.expiry != nil {
		return
	}
	delay := 45 * time.Second
	if len(ar.packets) > 0 {
		delay = time.Until(ar.packets[0].createdAt.Add(audioPacketTTL))
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		l.Lock()
		defer l.Unlock()
		current := l.audio[code]
		if current == nil || current.expiry != timer {
			return
		}
		current.expiry = nil
		current.prune(time.Now())
		// Keep the sequence cursor through silence while the meeting is occupied.
		l.participants(code)
		l.scheduleAudioExpiry(code)
	})
	ar.expiry = timer
}

func (l *lobby) registerEmotionalVC(app *fiber.App) {
	app.Get("/debug", func(c fiber.Ctx) error {
		return c.Redirect().Status(fiber.StatusFound).To("/emotional-vc/demo/debug.html")
	})
	app.Get("/demo", func(c fiber.Ctx) error {
		return c.Redirect().Status(fiber.StatusFound).To("/emotional-vc/demo/index.html")
	})
	app.Get("/emotional-vc/*", l.serveEmotionalVCAsset)
	app.Post("/api/rooms/:id/audio", l.pushAudio)
	app.Get("/api/rooms/:id/audio", l.pullAudio)
}

func (l *lobby) serveEmotionalVCAsset(c fiber.Ctx) error {
	rel := strings.TrimPrefix(path.Clean("/"+c.Params("*")), "/")
	if rel == "" || (!strings.HasPrefix(rel, "dist/") && !strings.HasPrefix(rel, "demo/")) {
		return fiber.ErrNotFound
	}
	data, err := assets.ReadFile("emotional-vc/" + rel)
	if err != nil {
		return fiber.ErrNotFound
	}
	switch path.Ext(rel) {
	case ".wasm":
		c.Set("Content-Type", "application/wasm")
	case ".js", ".mjs":
		c.Set("Content-Type", "text/javascript; charset=utf-8")
	case ".html":
		c.Set("Content-Type", "text/html; charset=utf-8")
	case ".css":
		c.Set("Content-Type", "text/css; charset=utf-8")
	case ".json":
		c.Set("Content-Type", "application/json; charset=utf-8")
	case ".svg":
		c.Set("Content-Type", "image/svg+xml")
	default:
		c.Set("Content-Type", "application/octet-stream")
	}
	return c.Send(data)
}

// pushAudio accepts raw non-WebRTC per-speaker PCM chunks (PCM16LE or Float32LE)
// authenticated via X-Meet-Peer and X-Meet-Key, storing them in the room's bounded ring buffer.
func (l *lobby) pushAudio(c fiber.Ctx) error {
	peerID := strings.TrimSpace(c.Get("X-Meet-Peer"))
	if peerID == "" {
		peerID = strings.TrimSpace(c.Query("peer"))
	}
	if peerID == "" || len(peerID) > 128 {
		return fiber.ErrBadRequest
	}
	body := c.Body()
	if len(body) == 0 || len(body) > maxAudioFrameSize {
		return fiber.ErrBadRequest
	}

	rate := uint32(16000)
	if rawRate := strings.TrimSpace(c.Get("X-Meet-Rate")); rawRate != "" {
		parsed, err := strconv.ParseUint(rawRate, 10, 32)
		if err != nil || parsed < 2000 || parsed > 192000 {
			return fiber.ErrBadRequest
		}
		rate = uint32(parsed)
	}

	channels := uint8(1)
	if rawCh := strings.TrimSpace(c.Get("X-Meet-Channels")); rawCh != "" {
		parsed, err := strconv.ParseUint(rawCh, 10, 8)
		if err != nil || parsed < 1 || parsed > 8 {
			return fiber.ErrBadRequest
		}
		channels = uint8(parsed)
	}

	format := audioFormatS16LE
	bytesPerSample := 2
	switch strings.ToLower(strings.TrimSpace(c.Get("X-Meet-Format"))) {
	case "", "s16le", "pcm16":
		format = audioFormatS16LE
		bytesPerSample = 2
	case "f32le", "float32":
		format = audioFormatF32LE
		bytesPerSample = 4
	default:
		return fiber.ErrBadRequest
	}

	frameAlign := bytesPerSample * int(channels)
	if len(body)%frameAlign != 0 {
		return fiber.ErrBadRequest
	}

	timestampMs := float64(time.Now().UnixMilli())
	if rawTs := strings.TrimSpace(c.Get("X-Meet-Timestamp")); rawTs != "" {
		parsed, err := strconv.ParseFloat(rawTs, 64)
		if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
			return fiber.ErrBadRequest
		}
		timestampMs = parsed
	}

	l.Lock()
	defer l.Unlock()
	code := strings.Clone(c.Params("id"))
	l.participants(code)
	g, ok := l.members[code][peerID]
	if !ok {
		return fiber.ErrNotFound
	}
	if g.key == "" || g.key != c.Get("X-Meet-Key") {
		return fiber.ErrForbidden
	}
	now := time.Now()
	stablePeerID := strings.Clone(g.ID)
	g.seen = now
	l.members[code][stablePeerID] = g

	ar := l.audio[code]
	if ar == nil {
		ar = &audioRoom{}
		l.audio[code] = ar
	}
	ar.prune(now)
	ar.nextSeq++
	pkt := audioPacket{
		seq:         ar.nextSeq,
		peerID:      stablePeerID,
		sampleRate:  rate,
		timestampMs: timestampMs,
		channels:    channels,
		format:      format,
		payload:     bytes.Clone(body),
		createdAt:   now,
	}
	if len(ar.packets) == maxRoomAudioRing {
		copy(ar.packets, ar.packets[1:])
		ar.packets = ar.packets[:maxRoomAudioRing-1]
	}
	ar.packets = append(ar.packets, pkt)
	if len(ar.packets) == 1 {
		if ar.expiry != nil {
			ar.expiry.Stop()
			ar.expiry = nil
		}
		l.scheduleAudioExpiry(code)
	}

	c.Set("Cache-Control", "no-store")
	return c.Status(fiber.StatusAccepted).JSON(struct {
		Seq uint32 `json:"seq"`
	}{pkt.seq})
}

// pullAudio returns concatenated binary "EMAU" envelopes for all room peers' frames after `after`.
func (l *lobby) pullAudio(c fiber.Ctx) error {
	peerID := strings.TrimSpace(c.Query("peer"))
	if peerID == "" {
		peerID = strings.TrimSpace(c.Get("X-Meet-Peer"))
	}
	if peerID == "" {
		return fiber.ErrBadRequest
	}
	var after uint32
	if rawAfter := strings.TrimSpace(c.Query("after")); rawAfter != "" {
		parsed, err := strconv.ParseUint(rawAfter, 10, 32)
		if err != nil {
			return fiber.ErrBadRequest
		}
		after = uint32(parsed)
	}
	includeSelf := c.Query("includeSelf") == "1"

	now := time.Now()
	l.Lock()
	code := strings.Clone(c.Params("id"))
	l.participants(code)
	g, ok := l.members[code][peerID]
	if !ok {
		l.Unlock()
		return fiber.ErrNotFound
	}
	if g.key == "" || g.key != c.Get("X-Meet-Key") {
		l.Unlock()
		return fiber.ErrForbidden
	}

	var matched []audioPacket
	latestSeq := after
	if ar := l.audio[code]; ar != nil {
		ar.prune(now)
		if ar.nextSeq > latestSeq {
			latestSeq = ar.nextSeq
		}
		for _, pkt := range ar.packets {
			if pkt.seq <= after {
				continue
			}
			if _, present := l.members[code][pkt.peerID]; !present {
				continue
			}
			if !includeSelf && pkt.peerID == peerID {
				continue
			}
			matched = append(matched, pkt)
		}
	}
	l.Unlock()

	totalBytes := 0
	for _, pkt := range matched {
		totalBytes += emauHeaderBytes + len(pkt.peerID) + len(pkt.payload)
	}
	out := make([]byte, 0, totalBytes)
	var hdr [emauHeaderBytes]byte
	hdr[0] = 'E'
	hdr[1] = 'M'
	hdr[2] = 'A'
	hdr[3] = 'U'
	for _, pkt := range matched {
		binary.LittleEndian.PutUint32(hdr[4:8], pkt.seq)
		binary.LittleEndian.PutUint32(hdr[8:12], pkt.sampleRate)
		binary.LittleEndian.PutUint64(hdr[12:20], math.Float64bits(pkt.timestampMs))
		hdr[20] = pkt.channels
		hdr[21] = pkt.format
		binary.LittleEndian.PutUint16(hdr[22:24], uint16(len(pkt.peerID)))
		binary.LittleEndian.PutUint32(hdr[24:28], uint32(len(pkt.payload)))
		out = append(out, hdr[:]...)
		out = append(out, pkt.peerID...)
		out = append(out, pkt.payload...)
	}

	c.Set("Cache-Control", "no-store")
	c.Set("Content-Type", "application/octet-stream")
	c.Set("X-Meet-Audio-Seq", strconv.FormatUint(uint64(latestSeq), 10))
	return c.Send(out)
}
