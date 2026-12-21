# emotional-meet

[gomoqt v0.31.0](https://github.com/qumo-dev/gomoqt/tree/v0.31.0) を使った小規模な Web 会議の試作。MOQ Lite draft-06 を QMux over WebSocket で運ぶ。ローカル開発用の構成で、UDP/QUIC や WebTransport の待受はない。

## バックエンド

Go 1.27.4 を使用する。Nix 環境では先に `nix develop` を実行する。

```sh
go run ./cmd/moq
```

既定の待受は `127.0.0.1:3001`。変更する場合は `-addr` を指定する。
会議処理は `internal/meeting` にある。

- `GET /rooms/{room}` は参加者 ID の JSON 配列を返す。空室は `[]`。
- `ws://127.0.0.1:3001/rooms/{room}/{id}` に MOQ Lite で接続すると入室する。部屋名と ID は英数字、ハイフン、アンダースコアの 1〜64 文字。同室の ID 重複は HTTP 409。
- クライアントは自身の `/{id}` で `video` と `audio` の購読に応答する。他の参加者の `/{id}` を同じ接続で購読できる。サーバーは購読ごとに送信元からグループとフレームを取得して中継する。参加者が増えると送信元の上り帯域も増える。
- 切断で退室し、最後の接続が閉じると部屋を破棄する。状態はメモリ内のみ。認証や入室制限はなく、部屋名を知る人は参加できる。公開運用は想定していない。

## テスト

```sh
go test -race ./...
```

ローカルの WebSocket 接続を使い、音声・映像トラックの中継、別室からの購読拒否、退室後の参加者一覧を検証する。
