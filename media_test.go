package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestLobbyMedia(t *testing.T) {
	l, err := openLobby(filepath.Join(t.TempDir(), "rooms.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	rooms, err := l.publicRooms()
	if err != nil || len(rooms) == 0 {
		t.Fatal("missing sample rooms", err)
	}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "" || !strings.HasPrefix(r.URL.Path, "/rooms/") {
			t.Error("unexpected relay URL")
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer c.CloseNow()
		<-c.CloseRead(r.Context()).Done()
	}))
	defer backend.Close()
	target, _ := url.Parse(backend.URL)
	srv := httptest.NewServer(l.handlerWithRelay(target))
	defer srv.Close()
	const id = "0123456789abcdef0123456789abcdef"
	code := rooms[0].ID
	post := func(action, key string, status int) string {
		t.Helper()
		req, err := http.NewRequest("POST", srv.URL+"/api/rooms/"+code+"/"+action, strings.NewReader(`{"id":"`+id+`","name":"guest","action":"media"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Meet-Key", key)
		req.Header.Set("Content-Type", "application/json")
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status {
			t.Fatalf("%s: got %d want %d", action, res.StatusCode, status)
		}
		if action != "session" || status != 200 {
			return ""
		}
		var out struct{ Ticket string }
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil || out.Ticket == "" {
			t.Fatal("missing ticket", err)
		}
		return out.Ticket
	}
	post("join", "tab", 200)
	post("session", "other", 403)
	token := post("session", "tab", 200)
	post("join", "tab", 200)
	path := "/moq/rooms/" + code + "/" + id + "?ticket=" + token
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	s, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.CloseNow()
	res, err := srv.Client().Get(srv.URL + path)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatalf("reused ticket: %d", res.StatusCode)
	}
	post("leave", "tab", 204)
	select {
	case <-s.CloseRead(ctx).Done():
	case <-ctx.Done():
		t.Fatal("media remained connected after leaving")
	}
}
