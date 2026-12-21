package main

import (
	"net/http"
	"time"

	relay "github.com/akazdayo/emotional-meet/internal/meeting"
	"github.com/gofiber/fiber/v3/middleware/adaptor"
)

// Keep WebSocket upgrades on net/http and serve the Fiber lobby on the same origin.
func (l *lobby) handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/", adaptor.FiberApp(l.app()))
	media := http.StripPrefix("/moq", relay.New())
	mux.HandleFunc("GET /moq/rooms/{room}/{id}", func(w http.ResponseWriter, r *http.Request) {
		code, id := r.PathValue("room"), r.PathValue("id")
		l.Lock()
		g := l.members[code][id]
		if g.ticket == "" || g.ticket != r.URL.Query().Get("ticket") || time.Now().After(g.expires) || time.Since(g.seen) > 45*time.Second {
			l.Unlock()
			http.Error(w, "invalid media ticket", http.StatusForbidden)
			return
		}
		g.ticket = ""
		l.members[code][id] = g
		l.Unlock()

		// Expire disconnected tabs even when nobody is polling the roster.
		done := make(chan struct{})
		defer close(done)
		go func() {
			ticker := time.NewTicker(5 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-done:
					return
				case <-g.media.Done():
					return
				case <-ticker.C:
					l.Lock()
					l.participants(code)
					l.Unlock()
				}
			}
		}()
		media.ServeHTTP(w, r.WithContext(g.media))
	})
	return mux
}
