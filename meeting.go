package main

import (
	"crypto/rand"
	"encoding/json"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gofiber/fiber/v3"
)

type message struct {
	ID     string `json:"id"`
	Sender string `json:"sender"`
	Name   string `json:"name"`
	Text   string `json:"text"`
	At     int64  `json:"at"`
}

type meeting struct {
	Started  int64     `json:"started"`
	Messages []message `json:"messages"`
}

// Called with the lobby locked. Meeting history lasts only while occupied.
func (l *lobby) participants(code string) []guest {
	result := []guest{}
	for id, g := range l.members[code] {
		if time.Since(g.seen) > 45*time.Second {
			if g.disconnect != nil {
				g.disconnect()
			}
			delete(l.members[code], id)
			continue
		}
		if time.Now().After(g.until) {
			g.Reaction = ""
		}
		result = append(result, g)
	}
	if len(result) == 0 {
		delete(l.sessions, code)
		delete(l.members, code)
		delete(l.audio, code)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}

func (l *lobby) session(c fiber.Ctx) error {
	var in struct {
		ID     string
		Action string
		Text   string
		Raised bool
	}
	if json.Unmarshal(c.Body(), &in) != nil {
		return fiber.ErrBadRequest
	}
	l.Lock()
	defer l.Unlock()
	code := c.Params("id")
	l.participants(code)
	g, ok := l.members[code][in.ID]
	if !ok {
		return fiber.ErrNotFound
	}
	if g.key == "" || g.key != c.Get("X-Meet-Key") {
		return fiber.ErrForbidden
	}
	s := l.sessions[code]
	switch in.Action {
	case "media":
		g.ticket = rand.Text()
		g.expires = time.Now().Add(15 * time.Second)
		l.members[code][g.ID] = g
		return c.JSON(fiber.Map{"ticket": g.ticket})
	case "chat":
		text := strings.TrimSpace(in.Text)
		if text == "" || utf8.RuneCountInString(text) > 500 {
			return fiber.ErrBadRequest
		}
		s.Messages = append(s.Messages, message{rand.Text(), g.ID, g.Name, text, time.Now().UnixMilli()})
		if len(s.Messages) > 100 {
			s.Messages = s.Messages[1:]
		}
	case "hand":
		g.Raised = in.Raised
	case "react":
		switch in.Text {
		case "👍", "👏", "💜", "😂", "🎉", "✨":
		default:
			return fiber.ErrBadRequest
		}
		g.Reaction = in.Text
		g.until = time.Now().Add(6 * time.Second)
	case "mood":
		switch in.Text {
		case "normal", "happy", "angry", "sad":
		default:
			return fiber.ErrBadRequest
		}
		g.Mood = in.Text
	case "":
	default:
		return fiber.ErrBadRequest
	}
	l.members[code][g.ID] = g
	c.Set("Cache-Control", "no-store")
	return c.JSON(struct {
		*meeting
		Members []guest `json:"members"`
	}{s, l.participants(code)})
}
