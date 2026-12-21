package main

import (
	"flag"
	"log"
	"net/http"
	"time"

	"github.com/akazdayo/emotional-meet/internal/meeting"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:3001", "HTTP listen address")
	flag.Parse()
	mux := meeting.New()
	server := &http.Server{Addr: *addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Printf("listening on %s", *addr)
	log.Fatal(server.ListenAndServe())
}
