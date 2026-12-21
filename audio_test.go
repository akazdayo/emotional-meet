package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestEmotionalVCAssetsAndDebugRoute(t *testing.T) {
	l, err := openLobby(filepath.Join(t.TempDir(), "rooms.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	app := l.app()

	checkAsset := func(route, wantType string, minLen int) {
		t.Helper()
		res, err := app.Test(httptest.NewRequest("GET", route, nil))
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != 200 {
			t.Fatalf("GET %s: status=%d, want 200", route, res.StatusCode)
		}
		ct := res.Header.Get("Content-Type")
		if !strings.Contains(ct, wantType) {
			t.Fatalf("GET %s: Content-Type=%q, want substring %q", route, ct, wantType)
		}
		if len(data) < minLen {
			t.Fatalf("GET %s: body len=%d, want >= %d", route, len(data), minLen)
		}
	}

	checkAsset("/audio-adapter.js", "javascript", 1000)
	checkAsset("/atmosphere-ui.js", "javascript", 1000)
	checkAsset("/emotional-vc/dist/index.js", "javascript", 100)
	checkAsset("/emotional-vc/dist/atmosphere_core.wasm", "application/wasm", 200000)
	checkAsset("/emotional-vc/demo/index.html", "text/html", 500)
	checkAsset("/emotional-vc/demo/debug.html", "text/html", 500)
	checkAsset("/emotional-vc/demo/debug.js", "javascript", 500)

	for _, redirect := range [][2]string{
		{"/debug", "/emotional-vc/demo/debug.html"},
		{"/demo", "/emotional-vc/demo/index.html"},
	} {
		res, err := app.Test(httptest.NewRequest("GET", redirect[0], nil))
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 302 || res.Header.Get("Location") != redirect[1] {
			t.Fatalf("GET %s: status=%d loc=%q, want 302 -> %q", redirect[0], res.StatusCode, res.Header.Get("Location"), redirect[1])
		}
	}

	for _, forbidden := range []string{
		"/emotional-vc/Cargo.toml",
		"/emotional-vc/crates/atmosphere-core/src/lib.rs",
	} {
		res, err := app.Test(httptest.NewRequest("GET", forbidden, nil))
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 404 {
			t.Fatalf("GET %s: status=%d, want 404", forbidden, res.StatusCode)
		}
	}
}

func TestNonWebRTCAudioRelay(t *testing.T) {
	l, err := openLobby(filepath.Join(t.TempDir(), "rooms.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	rooms, err := l.publicRooms()
	if err != nil {
		t.Fatal(err)
	}
	roomID := rooms[0].ID
	app := l.app()

	const peerA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const peerB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	join := func(peer, name, key string) {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/join",
			strings.NewReader(`{"id":"`+peer+`","name":"`+name+`"}`))
		req.Header.Set("X-Meet-Key", key)
		res, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("join %s: got %d", peer, res.StatusCode)
		}
	}
	join(peerA, "Alice", "key-a")
	join(peerB, "Bob", "key-b")

	// Reject wrong key (403), unknown peer (404), and misaligned PCM16 payload (400).
	badKeyReq := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/audio", bytes.NewReader(make([]byte, 640)))
	badKeyReq.Header.Set("X-Meet-Peer", peerA)
	badKeyReq.Header.Set("X-Meet-Key", "wrong")
	if res, err := app.Test(badKeyReq); err != nil || res.StatusCode != 403 {
		t.Fatalf("expected 403 on bad key, got %v %v", res, err)
	}

	unknownReq := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/audio", bytes.NewReader(make([]byte, 640)))
	unknownReq.Header.Set("X-Meet-Peer", "cccccccccccccccccccccccccccccccc")
	unknownReq.Header.Set("X-Meet-Key", "key-c")
	if res, err := app.Test(unknownReq); err != nil || res.StatusCode != 404 {
		t.Fatalf("expected 404 on unknown peer, got %v %v", res, err)
	}

	oddBytesReq := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/audio", bytes.NewReader(make([]byte, 641)))
	oddBytesReq.Header.Set("X-Meet-Peer", peerA)
	oddBytesReq.Header.Set("X-Meet-Key", "key-a")
	if res, err := app.Test(oddBytesReq); err != nil || res.StatusCode != 400 {
		t.Fatalf("expected 400 on odd PCM16 length, got %v %v", res, err)
	}

	// Peer A pushes 20ms @ 16kHz PCM16LE (320 samples = 640 bytes).
	pcmA := make([]byte, 640)
	for i := 0; i < 320; i++ {
		binary.LittleEndian.PutUint16(pcmA[i*2:], uint16(int16(i*40-6400)))
	}
	pushA := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/audio", bytes.NewReader(pcmA))
	pushA.Header.Set("X-Meet-Peer", peerA)
	pushA.Header.Set("X-Meet-Key", "key-a")
	pushA.Header.Set("X-Meet-Rate", "16000")
	pushA.Header.Set("X-Meet-Format", "s16le")
	pushA.Header.Set("X-Meet-Timestamp", "1250.5")
	resA, err := app.Test(pushA)
	if err != nil {
		t.Fatal(err)
	}
	var ackA struct {
		Seq uint32 `json:"seq"`
	}
	if err := json.NewDecoder(resA.Body).Decode(&ackA); err != nil {
		t.Fatal(err)
	}
	resA.Body.Close()
	if resA.StatusCode != 202 || ackA.Seq != 1 {
		t.Fatalf("pushA: status=%d seq=%d", resA.StatusCode, ackA.Seq)
	}

	// Peer B pushes 20ms @ 48kHz Float32LE (960 samples = 3840 bytes).
	pcmB := make([]byte, 960*4)
	for i := 0; i < 960; i++ {
		binary.LittleEndian.PutUint32(pcmB[i*4:], math.Float32bits(0.25))
	}
	pushB := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/audio", bytes.NewReader(pcmB))
	pushB.Header.Set("X-Meet-Peer", peerB)
	pushB.Header.Set("X-Meet-Key", "key-b")
	pushB.Header.Set("X-Meet-Rate", "48000")
	pushB.Header.Set("X-Meet-Format", "f32le")
	pushB.Header.Set("X-Meet-Timestamp", "1270")
	resB, err := app.Test(pushB)
	if err != nil {
		t.Fatal(err)
	}
	resB.Body.Close()
	if resB.StatusCode != 202 {
		t.Fatalf("pushB: status=%d", resB.StatusCode)
	}

	// Peer B pulls after=0 -> receives ONLY Peer A's EMAU frame, with X-Meet-Audio-Seq: 2.
	pullB := httptest.NewRequest("GET", "/api/rooms/"+roomID+"/audio?peer="+peerB+"&after=0", nil)
	pullB.Header.Set("X-Meet-Key", "key-b")
	resPullB, err := app.Test(pullB)
	if err != nil {
		t.Fatal(err)
	}
	rawB, err := io.ReadAll(resPullB.Body)
	resPullB.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resPullB.StatusCode != 200 || resPullB.Header.Get("X-Meet-Audio-Seq") != "2" {
		t.Fatalf("pullB: status=%d seq=%q", resPullB.StatusCode, resPullB.Header.Get("X-Meet-Audio-Seq"))
	}
	wantLenA := emauHeaderBytes + len(peerA) + len(pcmA)
	if len(rawB) != wantLenA || string(rawB[:4]) != "EMAU" {
		t.Fatalf("pullB packet len=%d (want %d), magic=%q", len(rawB), wantLenA, rawB[:4])
	}
	if gotSeq := binary.LittleEndian.Uint32(rawB[4:8]); gotSeq != 1 {
		t.Fatalf("got seq %d, want 1", gotSeq)
	}
	if gotRate := binary.LittleEndian.Uint32(rawB[8:12]); gotRate != 16000 {
		t.Fatalf("got rate %d, want 16000", gotRate)
	}
	if gotTs := math.Float64frombits(binary.LittleEndian.Uint64(rawB[12:20])); gotTs != 1250.5 {
		t.Fatalf("got timestamp %v, want 1250.5", gotTs)
	}
	if rawB[20] != 1 || rawB[21] != audioFormatS16LE {
		t.Fatalf("got ch=%d fmt=%d", rawB[20], rawB[21])
	}
	if string(rawB[emauHeaderBytes:emauHeaderBytes+len(peerA)]) != peerA {
		t.Fatalf("wrong peerID in EMAU packet")
	}
	if !bytes.Equal(rawB[emauHeaderBytes+len(peerA):], pcmA) {
		t.Fatalf("PCM payload mismatch")
	}

	// Incremental pull after=2 returns empty body.
	pullEmpty := httptest.NewRequest("GET", "/api/rooms/"+roomID+"/audio?peer="+peerB+"&after=2", nil)
	pullEmpty.Header.Set("X-Meet-Key", "key-b")
	resEmpty, err := app.Test(pullEmpty)
	if err != nil {
		t.Fatal(err)
	}
	emptyBody, _ := io.ReadAll(resEmpty.Body)
	resEmpty.Body.Close()
	if resEmpty.StatusCode != 200 || len(emptyBody) != 0 {
		t.Fatalf("expected empty incremental pull, got status=%d len=%d", resEmpty.StatusCode, len(emptyBody))
	}

	// Leaving evicts room audio buffer once empty.
	for _, item := range [][2]string{{peerA, "key-a"}, {peerB, "key-b"}} {
		req := httptest.NewRequest("POST", "/api/rooms/"+roomID+"/leave",
			strings.NewReader(`{"id":"`+item[0]+`"}`))
		req.Header.Set("X-Meet-Key", item[1])
		res, err := app.Test(req)
		if err != nil || res.StatusCode != 204 {
			t.Fatalf("leave %s: %v %v", item[0], res, err)
		}
		res.Body.Close()
	}
	if _, exists := l.audio[roomID]; exists {
		t.Fatalf("expected room audio buffer to be evicted when last member leaves")
	}
}

func TestAudioExpiryWithoutRequests(t *testing.T) {
	const code = "idle"
	l := &lobby{
		audio:   map[string]*audioRoom{code: {nextSeq: 42, packets: []audioPacket{{createdAt: time.Now().Add(-audioPacketTTL + 15*time.Millisecond), payload: []byte{1}}}}},
		members: map[string]map[string]guest{code: {"peer": {seen: time.Now()}}},
	}
	l.Lock()
	l.scheduleAudioExpiry(code)
	l.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
		l.Lock()
		ar := l.audio[code]
		if ar != nil && ar.packets == nil {
			seq := ar.nextSeq
			ar.expiry.Stop()
			l.Unlock()
			if seq != 42 {
				t.Fatal("silence reset the cursor")
			}
			return
		}
		l.Unlock()
	}
	t.Fatal("idle room retained its audio past expiry")
}
