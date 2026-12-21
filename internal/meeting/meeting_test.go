package meeting

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/qumo-dev/gomoqt/moqt"
)

func TestConference(t *testing.T) {
	srv := httptest.NewServer(New())
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	join := func(path string, mux *moqt.TrackMux) *moqt.Session {
		s, err := (&moqt.Dialer{}).Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/rooms/"+path, mux)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.CloseWithError(moqt.NoError, "done") })
		return s
	}
	roster := func(want string) {
		for ctx.Err() == nil {
			res, err := http.Get(srv.URL + "/rooms/a")
			if err != nil {
				t.Fatal(err)
			}
			b, _ := io.ReadAll(res.Body)
			res.Body.Close()
			if strings.TrimSpace(string(b)) == want {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("roster never became %s", want)
	}
	mux := moqt.NewTrackMux(0)
	mux.PublishFunc(ctx, "/alice", func(w *moqt.TrackWriter) {
		defer w.Close()
		g, err := w.OpenGroup(ctx)
		if err != nil {
			return
		}
		f := moqt.NewFrame(8)
		f.Write([]byte(w.TrackName))
		g.WriteFrame(f)
		g.Close()
		<-w.Context().Done()
	})
	alice := join("a/alice", mux)
	bob := join("a/bob", moqt.NewTrackMux(0))
	roster(`["alice","bob"]`)
	for _, name := range []moqt.TrackName{"audio", "video"} {
		r, err := bob.Subscribe(ctx, "/alice", name, nil)
		if err != nil {
			t.Fatal(err)
		}
		g, err := r.AcceptGroup(ctx)
		if err != nil {
			t.Fatal(err)
		}
		f := moqt.NewFrame(8)
		if err := g.ReadFrame(f); err != nil || string(f.Body()) != string(name) {
			t.Fatalf("frame %q: %v", f.Body(), err)
		}
		r.Close()
	}
	other := join("b/bob", moqt.NewTrackMux(0))
	if r, err := other.Subscribe(ctx, "/alice", "video", nil); err == nil {
		defer r.Close()
		if _, err := r.AcceptGroup(ctx); err == nil {
			t.Fatal("cross-room media")
		}
	}
	alice.CloseWithError(moqt.NoError, "left")
	roster(`["bob"]`)
}
