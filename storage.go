package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	_ "github.com/mattn/go-sqlite3"
)

const insertRoom = "INSERT INTO rooms (id, name, description, icon) VALUES (?, ?, ?, ?)"

func openLobby(path string) (*lobby, error) {
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := initialize(db, filepath.Join(filepath.Dir(path), "rooms.json")); err != nil {
		db.Close()
		return nil, err
	}
	return &lobby{
		db:       db,
		sessions: make(map[string]*meeting),
		members:  make(map[string]map[string]guest),
		audio:    make(map[string]*audioRoom),
	}, nil
}

func initialize(db *sql.DB, legacyPath string) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// An empty lobby is valid. Never seed it again after the first migration.
	var version int
	if err := tx.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version == 2 {
		return nil
	}
	if version != 0 && version != 1 {
		return fmt.Errorf("unsupported database version %d", version)
	}
	if version == 0 {
		if err := createRooms(tx, legacyPath); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`ALTER TABLE rooms ADD COLUMN public INTEGER NOT NULL DEFAULT 0;
 ALTER TABLE rooms ADD COLUMN owner_hash BLOB;`); err != nil {
		return err
	}
	// Only the three original seed rows can remain public.
	for i, r := range sampleRooms() {
		if _, err := tx.Exec("UPDATE rooms SET public=1 WHERE position=? AND name=? AND description=? AND icon=?", 3-i, r.Name, r.Description, r.Icon); err != nil {
			return err
		}
	}
	if _, err := tx.Exec("PRAGMA user_version = 2"); err != nil {
		return err
	}
	return tx.Commit()
}

func sampleRooms() []room {
	return []room{
		{rand.Text()[:8], "雑談ラウンジ", "ひと息つきたいときに、気軽におしゃべり。", "coffee"},
		{rand.Text()[:8], "もくもく作業室", "それぞれの作業に集中する部屋です。", "laptop"},
		{rand.Text()[:8], "ゲーム部屋", "みんなで遊ぼう！初参加も大歓迎。", "game"},
	}
}

func createRooms(tx *sql.Tx, legacyPath string) error {
	if _, err := tx.Exec(`CREATE TABLE rooms (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  icon TEXT NOT NULL
 )`); err != nil {
		return err
	}

	var rooms []room
	data, err := os.ReadFile(legacyPath)
	switch {
	case errors.Is(err, os.ErrNotExist):
		rooms = sampleRooms()
	case err != nil:
		return err
	default:
		if err := json.Unmarshal(data, &rooms); err != nil {
			return fmt.Errorf("import %s: %w", legacyPath, err)
		}
	}
	for i := len(rooms) - 1; i >= 0; i-- {
		r := rooms[i]
		if _, err := tx.Exec(insertRoom, r.ID, r.Name, r.Description, r.Icon); err != nil {
			return err
		}
	}
	return nil
}

func (l *lobby) publicRooms() ([]room, error) {
	rows, err := l.db.Query("SELECT id, name, description, icon FROM rooms WHERE public = 1 ORDER BY position DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []room
	for rows.Next() {
		var r room
		if err := rows.Scan(&r.ID, &r.Name, &r.Description, &r.Icon); err != nil {
			return nil, err
		}
		result = append(result, r)
	}
	return result, rows.Err()
}
