package meeting

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/qumo-dev/gomoqt/moqt"
)

type room struct {
	tracks  *moqt.TrackMux
	members map[string]bool // false while upgrading
}

type meetings struct {
	mu    sync.Mutex
	rooms map[string]*room
}

var valid = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")

func New() *http.ServeMux {
	m := &meetings{rooms: make(map[string]*room)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /rooms/{room}", m.list)
	mux.HandleFunc("GET /rooms/{room}/{id}", m.join)
	return mux
}

func (m *meetings) list(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("room")
	if !valid.MatchString(name) {
		http.Error(w, "invalid room", 400)
		return
	}
	ids := []string{}
	m.mu.Lock()
	if rm := m.rooms[name]; rm != nil {
		for id, ready := range rm.members {
			if ready {
				ids = append(ids, id)
			}
		}
	}
	m.mu.Unlock()
	slices.Sort(ids)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(ids)
}

func (m *meetings) join(w http.ResponseWriter, r *http.Request) {
	name, id := r.PathValue("room"), r.PathValue("id")
	if !valid.MatchString(name) || !valid.MatchString(id) {
		http.Error(w, "invalid room or id", 400)
		return
	}
	m.mu.Lock()
	rm := m.rooms[name]
	if rm == nil {
		rm = &room{moqt.NewTrackMux(0), make(map[string]bool)}
		m.rooms[name] = rm
	}
	if _, exists := rm.members[id]; exists {
		m.mu.Unlock()
		http.Error(w, "id in use", 409)
		return
	}
	rm.members[id] = false
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		delete(rm.members, id)
		if len(rm.members) == 0 {
			delete(m.rooms, name)
		}
	}()
	h := moqt.WebSocketHandler{
		TrackMux:   rm.tracks,
		QUICConfig: &quic.Config{KeepAlivePeriod: 10 * time.Second},
		Handler: moqt.HandleFunc(func(s *moqt.Session) {
			stop := context.AfterFunc(r.Context(), func() { s.CloseWithError(moqt.NoError, "membership ended") })
			defer stop()
			// Only expose the path reserved by this connection.
			rm.tracks.PublishFunc(s.Context(), moqt.BroadcastPath("/"+id), func(out *moqt.TrackWriter) { relay(s, out) })
			m.mu.Lock()
			rm.members[id] = true
			m.mu.Unlock()
			<-s.Context().Done()
		}),
	}
	h.ServeHTTP(w, r)
}

func relay(source *moqt.Session, out *moqt.TrackWriter) {
	if out.TrackName != "video" && out.TrackName != "audio" {
		out.CloseWithError(moqt.SubscribeErrorCodeNotFound)
		return
	}
	defer out.Close()
	ctx := out.Context()
	in, err := source.Subscribe(ctx, out.BroadcastPath, out.TrackName, nil)
	if err != nil {
		return
	}
	defer in.Close()
	frame := moqt.NewFrame(4096)
	for {
		group, err := in.AcceptGroup(ctx)
		if err != nil {
			return
		}
		dst, err := out.OpenGroup(ctx)
		if err != nil {
			return
		}
		for {
			frame.Reset()
			err = group.ReadFrame(frame)
			if err == io.EOF {
				break
			}
			if err != nil || dst.WriteFrame(frame) != nil {
				dst.CancelWrite(moqt.InternalGroupErrorCode)
				return
			}
		}
		if dst.Close() != nil {
			return
		}
	}
}
