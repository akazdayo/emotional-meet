package main

import (
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRoomLifecycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rooms.sqlite3")
	l, err := openLobby(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	app := l.app()
	var owner string
	request := func(method, path, body string, status int, target any) {
		t.Helper()
		req := httptest.NewRequest(method, "/api/rooms"+path, strings.NewReader(body))
		req.Header.Set("X-Meet-Owner", owner)
		res, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status {
			t.Fatalf("%s %s: got %d, want %d", method, path, res.StatusCode, status)
		}
		if target != nil {
			if err := json.NewDecoder(res.Body).Decode(target); err != nil {
				t.Fatal(err)
			}
		}
	}
	request("POST", "", "{\"name\":\"   \"}", 400, nil)
	var created struct {
		room
		Owner string `json:"owner"`
	}
	request("POST", "", `{"name":" テスト ","icon":"heart","public":true}`, 201, &created)
	r := created.room
	if r.Name != "テスト" || len(r.ID) != 12 || created.Owner == "" {
		t.Fatal(r)
	}
	rooms := readRooms(t, path)
	if len(rooms) != 4 || rooms[0] != r {
		t.Fatal("room was not saved")
	}
	const id = "12345678901234567890123456789012"
	const body = `{"id":"` + id + `","name":"ゲスト"}`
	route := "/" + r.ID
	checkCount := func(want int) {
		t.Helper()
		var public []room
		request("GET", "", "", 200, &public)
		if len(public) != 3 {
			t.Fatal(public)
		}
		for _, p := range public {
			if p.ID == r.ID || p.Name == r.Name {
				t.Fatal("private room leaked")
			}
		}
		if got := len(l.participants(r.ID)); got != want {
			t.Fatalf("got %d members, want %d", got, want)
		}
	}
	request("POST", route+"/join", body, 200, nil)
	request("POST", route+"/join", body, 200, nil)
	checkCount(1)
	request("POST", route+"/leave", body, 204, nil)
	checkCount(0)
	request("POST", route+"/join", body, 200, nil)
	l.members[r.ID][id] = guest{ID: id, seen: time.Now().Add(-time.Minute)}
	checkCount(0)
	request("POST", "/AAAAAAAAAAAA/join", body, 404, nil)
	request("DELETE", route, "", 403, nil)
	owner = created.Owner
	request("DELETE", route, "", 204, nil)
	request("POST", route+"/join", body, 404, nil)
	if len(readRooms(t, path)) != 3 {
		t.Fatal("deletion was not saved")
	}
}

func readRooms(t *testing.T, path string) []room {
	t.Helper()
	l, err := openLobby(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	rows, err := l.db.Query("SELECT id,name,description,icon FROM rooms ORDER BY position DESC")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var rooms []room
	for rows.Next() {
		var r room
		if err := rows.Scan(&r.ID, &r.Name, &r.Description, &r.Icon); err != nil {
			t.Fatal(err)
		}
		rooms = append(rooms, r)
	}
	err = rows.Err()
	if err != nil {
		t.Fatal(err)
	}
	return rooms
}

func TestImportOnce(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rooms.sqlite3")
	legacy := filepath.Join(dir, "rooms.json")
	write := func(data string) {
		if err := os.WriteFile(legacy, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`[{"id":"AAAAAAAA"},{"id":"AAAAAAAA"}]`)
	if l, err := openLobby(path); err == nil {
		l.db.Close()
		t.Fatal("duplicate IDs accepted")
	}
	write(`[{"id":"AAAAAAAA","name":"部屋","icon":"moon","description":"説明"},{"id":"BBBBBBBB","name":"次"}]`)
	rooms := readRooms(t, path)
	if len(rooms) != 2 || rooms[0] != (room{"AAAAAAAA", "部屋", "説明", "moon"}) || rooms[1].ID != "BBBBBBBB" {
		t.Fatal(rooms)
	}
	l, err := openLobby(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = l.db.Exec("DELETE FROM rooms"); err != nil {
		t.Fatal(err)
	}
	l.db.Close()
	if len(readRooms(t, path)) != 0 {
		t.Fatal("deleted rooms restored on restart")
	}
}

func TestMeetingSession(t *testing.T) {
	l, err := openLobby(filepath.Join(t.TempDir(), "rooms.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	rooms, err := l.publicRooms()
	if err != nil {
		t.Fatal(err)
	}
	app := l.app()
	post := func(action, key, extra string, status int) string {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/rooms/"+rooms[0].ID+"/"+action, strings.NewReader(`{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","name":"花子"`+extra+`}`))
		req.Header.Set("X-Meet-Key", key)
		res, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status {
			t.Fatalf("%s: got %d want %d", action, res.StatusCode, status)
		}
		data, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	post("join", "first", "", 200)
	if result := post("session", "first", "", 200); !strings.Contains(result, `"mood":"normal"`) {
		t.Fatal(result)
	}
	post("session", "other", "", 403)
	post("session", "first", `,"action":"chat","text":"こんにちは"`, 200)
	post("session", "first", `,"action":"hand","raised":true`, 200)
	post("session", "first", `,"action":"react","text":"👏"`, 200)
	post("session", "first", `,"action":"mood","text":"happy"`, 200)
	post("session", "first", `,"action":"mood","text":"invalid"`, 400)
	post("join", "first", "", 200)
	result := post("session", "first", "", 200)
	for _, part := range []string{"こんにちは", "👏", `"raised":true`, `"mood":"happy"`} {
		if !strings.Contains(result, part) {
			t.Fatal(result)
		}
	}
	post("leave", "first", "", 204)
	post("join", "second", "", 200)
	if result := post("session", "second", "", 200); !strings.Contains(result, `"messages":[]`) || strings.Contains(result, "👏") || !strings.Contains(result, `"mood":"normal"`) {
		t.Fatal(result)
	}
	for _, route := range []string{"/muse-normal.svg", "/muse-happy.svg", "/muse-angry.svg", "/muse-sad.svg"} {
		res, err := app.Test(httptest.NewRequest("GET", route, nil))
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || res.StatusCode != 200 || !strings.Contains(res.Header.Get("Content-Type"), "svg") || len(data) == 0 {
			t.Fatalf("%s: status=%d type=%s len=%d err=%v", route, res.StatusCode, res.Header.Get("Content-Type"), len(data), err)
		}
	}
}

func TestProposalPages(t *testing.T) {
	l, err := openLobby(filepath.Join(t.TempDir(), "rooms.sqlite3"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.db.Close()
	app := l.app()
	for path, kind := range map[string]string{
		"/":                 "text/html",
		"/proposals":        "text/html",
		"/proposal-core.js": "text/javascript",
		"/a/":               "text/html",
		"/a/style.css":      "text/css",
		"/b/":               "text/html",
		"/b/app.js":         "text/javascript",
		"/c/":               "text/html",
	} {
		res, err := app.Test(httptest.NewRequest("GET", path, nil))
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if got := res.Header.Get("Content-Type"); res.StatusCode != 200 || !strings.HasPrefix(got, kind) {
			t.Fatalf("GET %s: got %d %q, want 200 %s", path, res.StatusCode, got, kind)
		}
	}
}
