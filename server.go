package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gofiber/fiber/v3"
)

//go:embed web/* emotional-vc/dist/* emotional-vc/demo/*
var assets embed.FS

type room struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Icon        string `json:"icon"`
}

type guest struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Raised     bool   `json:"raised"`
	Reaction   string `json:"reaction"`
	Mood       string `json:"mood"`
	key        string
	until      time.Time
	seen       time.Time
	media      context.Context
	disconnect context.CancelFunc
	ticket     string
	expires    time.Time
}

type lobby struct {
	sync.Mutex
	db       *sql.DB
	members  map[string]map[string]guest
	sessions map[string]*meeting
	audio    map[string]*audioRoom
}

func (l *lobby) list(c fiber.Ctx) error {
	l.Lock()
	defer l.Unlock()
	type view struct {
		room
		Members []guest `json:"members"`
	}
	rooms, err := l.publicRooms()
	if err != nil {
		return err
	}
	result := make([]view, 0, len(rooms))
	for _, r := range rooms {
		result = append(result, view{r, l.participants(r.ID)})
	}
	c.Set("Cache-Control", "no-store")
	return c.JSON(result)
}

func (l *lobby) create(c fiber.Ctx) error {
	var r room
	if json.Unmarshal(c.Body(), &r) != nil {
		return fiber.ErrBadRequest
	}
	r.Name = strings.TrimSpace(r.Name)
	r.Description = strings.TrimSpace(r.Description)
	if r.Name == "" || utf8.RuneCountInString(r.Name) > 32 || utf8.RuneCountInString(r.Description) > 80 {
		return fiber.ErrBadRequest
	}
	switch r.Icon {
	case "coffee", "laptop", "game", "music", "moon", "heart":
	default:
		r.Icon = "coffee"
	}
	l.Lock()
	defer l.Unlock()
	r.ID = rand.Text()[:12]
	owner := rand.Text()
	digest := sha256.Sum256([]byte(owner))
	if _, err := l.db.Exec("INSERT INTO rooms(id,name,description,icon,owner_hash) VALUES (?,?,?,?,?)", r.ID, r.Name, r.Description, r.Icon, digest[:]); err != nil {
		return err
	}
	return c.Status(201).JSON(struct {
		room
		Owner string `json:"owner"`
	}{r, owner})
}

func (l *lobby) change(c fiber.Ctx) error {
	l.Lock()
	defer l.Unlock()
	id := c.Params("id")
	var r room
	var public bool
	var ownerHash []byte
	err := l.db.QueryRow("SELECT id,name,description,icon,public,owner_hash FROM rooms WHERE id=?", id).Scan(&r.ID, &r.Name, &r.Description, &r.Icon, &public, &ownerHash)
	if err == sql.ErrNoRows {
		return fiber.ErrNotFound
	}
	if err != nil {
		return err
	}
	if c.Method() == "DELETE" {
		digest := sha256.Sum256([]byte(c.Get("X-Meet-Owner")))
		if !public && subtle.ConstantTimeCompare(ownerHash, digest[:]) != 1 {
			return fiber.ErrForbidden
		}
		res, err := l.db.Exec("DELETE FROM rooms WHERE id = ?", id)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return fiber.ErrNotFound
		}
		for _, g := range l.members[id] {
			if g.disconnect != nil {
				g.disconnect()
			}
		}
		delete(l.members, id)
		delete(l.sessions, id)
		delete(l.audio, id)
		return c.SendStatus(204)
	}
	roomID := r.ID
	var g guest
	if json.Unmarshal(c.Body(), &g) != nil || len(g.ID) != 32 {
		return fiber.ErrBadRequest
	}
	if _, err := hex.DecodeString(g.ID); err != nil {
		return fiber.ErrBadRequest
	}
	g.Name = strings.TrimSpace(g.Name)
	l.participants(roomID)
	prev := l.members[roomID][g.ID]
	if prev.ID != "" && prev.key != c.Get("X-Meet-Key") {
		return fiber.ErrForbidden
	}
	if c.Params("action") == "leave" {
		if prev.disconnect != nil {
			prev.disconnect()
		}
		delete(l.members[roomID], g.ID)
		l.participants(roomID)
	} else if c.Params("action") == "join" && g.Name != "" && utf8.RuneCountInString(g.Name) <= 20 {
		if l.members[roomID] == nil {
			l.members[roomID] = map[string]guest{}
			l.sessions[roomID] = &meeting{Started: time.Now().UnixMilli(), Messages: []message{}}
		}
		g.Raised, g.Reaction, g.until = prev.Raised, prev.Reaction, prev.until
		g.Mood = prev.Mood
		if g.Mood == "" {
			g.Mood = "normal"
		}
		g.key = strings.Clone(c.Get("X-Meet-Key"))
		g.media, g.disconnect, g.ticket, g.expires = prev.media, prev.disconnect, prev.ticket, prev.expires
		if g.media == nil {
			g.media, g.disconnect = context.WithCancel(context.Background())
		}
		g.seen = time.Now()
		l.members[roomID][g.ID] = g
		return c.JSON(r)
	} else {
		return fiber.ErrBadRequest
	}
	return c.SendStatus(204)
}

func (l *lobby) app() *fiber.App {
	app := fiber.New()
	for route, file := range map[string]string{
		"/":                 "index.html",
		"/media.js":         "media.js",
		"/moq.js":           "moq.js",
		"/mic.js":           "mic.js",
		"/app.js":           "app.js",
		"/style.css":        "style.css",
		"/sky.svg":          "sky.svg",
		"/icons.svg":        "icons.svg",
		"/muse-normal.svg":  "muse-normal.svg",
		"/muse-happy.svg":   "muse-happy.svg",
		"/muse-angry.svg":   "muse-angry.svg",
		"/muse-sad.svg":     "muse-sad.svg",
		"/audio-adapter.js": "audio-adapter.js",
		"/atmosphere-ui.js": "atmosphere-ui.js",
		// UI/UX 案の比較用。既存の画面（/）と API には手を入れていない。
		"/proposals":        "proposals.html",
		"/proposal-core.js": "proposal-core.js",
		"/a/":               "a/index.html",
		"/a/style.css":      "a/style.css",
		"/a/app.js":         "a/app.js",
		"/b/":               "b/index.html",
		"/b/style.css":      "b/style.css",
		"/b/app.js":         "b/app.js",
		"/c/":               "c/index.html",
		"/c/style.css":      "c/style.css",
		"/c/app.js":         "c/app.js",
	} {
		data, err := assets.ReadFile("web/" + file)
		if err != nil {
			panic(err)
		}
		app.Get(route, func(c fiber.Ctx) error {
			c.Type(strings.Split(file, ".")[1])
			return c.Send(data)
		})
	}
	app.Use("/api", func(c fiber.Ctx) error {
		c.Set("Cache-Control", "no-store")
		return c.Next()
	})
	app.Get("/api/rooms", l.list)
	app.Post("/api/rooms", l.create)
	app.Delete("/api/rooms/:id", l.change)
	app.Post("/api/rooms/:id/session", l.session)
	l.registerEmotionalVC(app)
	app.Post("/api/rooms/:id/:action", l.change)
	return app
}

func main() {
	l, err := openLobby("rooms.sqlite3")
	if err != nil {
		log.Fatal(err)
	}
	defer l.db.Close()
	addr := os.Getenv("MEET_ADDR")
	if addr == "" {
		addr = "127.0.0.1:3000"
	}
	server := http.Server{Addr: addr, Handler: l.handler(), ReadHeaderTimeout: 5 * time.Second}
	log.Printf("listening on %s", addr)
	if err := server.ListenAndServe(); err != nil {
		l.db.Close()
		log.Fatal(err)
	}
}
