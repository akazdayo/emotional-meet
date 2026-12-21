# EmotionalVC × Emotional Meet 非WebRTC統合ガイド (`INTEGRATION.md`)

本ドキュメントは、`emotional-meet`（WebRTC を使用しない Go + Fiber 製音声会議アプリケーション）に対して、純 Rust WASM SIMD エッジ音声雰囲気推論エンジン **`EmotionalVC`** (`emotional-vc/`) を統合するアーキテクチャ・音声パイプライン・開発者デバッグ導線・PR #1 マージ後の統合手順をまとめた技術仕様書です。

---

## 1. `emotional-meet` の非 WebRTC アーキテクチャ調査結果

- **バックエンド (`go.mod`, `server.go`, `meeting.go`, `storage.go`)**:
  - **Go 1.27.4 + Fiber v3 (`github.com/gofiber/fiber/v3`) + SQLite3 (`rooms.sqlite3`)** による単一バイナリ構成。
  - フロントエンド資産は `//go:embed` で Go バイナリに直接埋め込まれ、外部バンドラや Node サーバーなしで `go run .` のみで動作します。
  - ルーム在室管理・チャット・挙手・リアクション・**Muse マスコット表情 (`normal` / `happy` / `angry` / `sad`)** は、`32桁16進の参加者ID` とタブ単位のセッション鍵ヘッダー `X-Meet-Key` を用いたステートレス HTTP JSON ポーリング (`POST /api/rooms/:id/session`) で同期されています。
- **音声通信の非 WebRTC 構造**:
  - `RTCPeerConnection`・SDP シグナリング・ICE/STUN/TURN・外部 SFU SDK は一切使用されていません（従来は下部ドックの音声ボタンが `未接続` スタブ状態）。
  - この設計思想（依存を増やさない単一 Go バイナリ + `X-Meet-Key` セッション認証 + COOP/COEP 不要のブラウザ実行）を崩さずにエッジ感情推論を動作させるため、以下の **2層構成の非 WebRTC 音声パイプライン**を実装しました：
    1. **サーバー側・話者別バイナリ PCM リレー (`audio.go`)**：`go.mod` への新規依存追加ゼロで、`POST /api/rooms/:id/audio` / `GET /api/rooms/:id/audio?peer=<id>&after=<seq>` により話者ID付きの生音声チャンクを `"EMAU"` 28バイトバイナリ封筒で中継（サーバー側ではミキシングや推論を一切行わず、計算負荷ゼロのリングバッファ転送のみ）。
    2. **エッジ側・汎用 Non-WebRTC Audio Adapter (`web/audio-adapter.js`)**：HTTP リレーだけでなく、将来の WebSocket / WebTransport / Opus デコーダ出力（`Int16` PCM16LE・`Float32`・モノラル/ステレオ・`AudioBuffer`・`8kHz`〜`48kHz+` 任意サンプルレート）をそのまま受け取り、話者別に `16 kHz` モノラル `Float32Array` へ位相連続リサンプリングして Web Worker 内の `EmotionalVC` WASM エンジンへ投入します。

---

## 2. エッジ音声パイプライン & UI 統合設計

```mermaid
flowchart LR
  Mic["Local Mic (AGC/NS OFF)"] -->|AudioWorklet 16kHz| Adapter["Non-WebRTC Audio Adapter (web/audio-adapter.js)"]
  Adapter -->|PCM16LE POST| Relay["Go Fiber Audio Relay (/api/rooms/:id/audio)"]
  Relay -->|EMAU Binary Frames| RemoteAdapter["各参加者のブラウザ Adapter"]
  RemoteAdapter -->|Int16/Float32 + Stereo->Mono + PeerResampler 16kHz| Worker["WorkerAtmosphereEngine (Web Worker WASM)"]
  RemoteAdapter -->|Jitter Buffer| Speaker["RemoteAudioPlayer (Web Audio)"]
  Adapter -->|pushPcm16k(self)| Worker
  Worker -->|10Hz RoomAtmosphereSnapshot| Bar["<emotional-atmosphere mode='ambient-bar'>"]
  Worker -->|atmosphere-change| HUD["会議サイドバー「空気感」パネル & Muse自動連動"]
```

### 2.1 Off-Main-Thread WASM 実行 (`WorkerAtmosphereEngine`)
- 会議画面上部に `<emotional-atmosphere id="roomAtmosphereBar" execution-mode="worker" mode="ambient-bar" log-kappa="9" calibration-ms="8000">` を配置し、その `element.engine` (`WorkerAtmosphereEngine`) を `createNonWebRTCAudioAdapter` と共有します。
- `20 ms` (320 samples @ 16kHz) ごとの韻律 DSP（約 `0.75 µs`）と `audeering/wav2small` SIMD128 感情推論（約 `0.9 ms`）はすべて専用 Web Worker 内で実行され、**メインスレッド UI ブロッキングは `0 ms`** です。`SharedArrayBuffer` を使わないため **`COOP/COEP` ヘッダーも不要**です。

### 2.2 Non-WebRTC Audio Adapter (`web/audio-adapter.js`)
- **フォーマット正規化 & アライメント安全性 (`pcm16ToFloat32`, `downmixToMono`)**:
  - `Int16Array` / `Uint8Array` (奇数バイトオフセットの部分スライスを含む) / `ArrayBuffer` / `Float32Array` / プラナー配列 / Web Audio `AudioBuffer` を安全に `[-1, 1]` モノラル `Float32Array` へ変換し、`NaN`/`±Infinity` を除去します。
- **話者別・位相連続アンチエイリアス・リサンプラ (`PeerResampler`)**:
  - `> 16000 Hz`（`48 kHz` / `44.1 kHz` / `24 kHz` 等）：整数位相アキュムレータによる面積比例ボックスフィルタ間引きを行い、任意のパケット境界でも `44.1 kHz` クロックドリフトや折り返し雑音が発生しません。
  - `< 16000 Hz`（`8 kHz` 電話帯域等）：チャンク境界を跨ぐ状態保持線形補間で `16 kHz` へアップサンプリングします。
- **参加者ロスター差分同期 (`syncRoster(state.members, selfId)`)**:
  - `POST /api/rooms/:id/session` の 3 秒ポーリングごとに在室メンバーを差分同期します。既存話者は再登録しないため **有声 8 秒の Welford 個人声質キャリブレーションが維持**され、退室・タイムアウトした話者のみ `unregisterPeer` とリサンプラ状態解放が行われます。
- **`"EMAU"` 多重化バイナリパケット仕様（28 bytes ヘッダー + UTF-8 `peerId` + PCM payload）**:
  - `[0..4]` `"EMAU"` magic / `[4..8]` `seq (u32 LE)` / `[8..12]` `sampleRate (u32 LE)` / `[12..20]` `timestampMs (f64 LE)` / `[20]` `channels (u8)` / `[21]` `format (1=s16le, 2=f32le)` / `[22..24]` `peerIdLen (u16 LE)` / `[24..28]` `byteLen (u32 LE)`。

### 2.3 会議画面 UI (`web/atmosphere-ui.js`, `web/app.js`, `web/style.css`)
- **アンビエント・バー**：ステージ上部に `<emotional-atmosphere mode="ambient-bar" execution-mode="worker">` を常設。
- **下部ドック「音声」ボタン (`#voiceToggle`)**：従来の無効スタブを有効化し、ワンクリックで生マイク（`noiseSuppression: false, autoGainControl: false`）取得・非 WebRTC PCM リレー送受信・エッジ感情推論の開始／ミュート切替が可能。
- **サイドバー「空気感」タブ (`data-panel="atmosphere"`)**：
  - Weber-Fechner 対数圧縮 + 非対称 Attack/Release EMA + スルーレート制限（`maxSlewPerSec: 0.18/s`）済みの全 8 指標（`場の澱み Miasma`、`緊張気圧 Tension`、`表面合意・愛想笑い Forced Harmony`、`気まずい沈黙 Awkward Silence`、`温度差 Thermal Gap`、`発言独占度 Dominance Imbalance`、`快・不快 Valence`、`熱量・活性 Arousal`）をリアルタイム表示。
  - `forcedHarmony` / `awkwardSilence` 上昇時の**アビリーン・パラドックス注意バナー**、各参加者の発話リング強調（`.person.speaking`）、および任意の**「自分の声の感情を Muse 表情に自動連動」**トグルを搭載。
  - マイクや複数タブを用意しなくても単一画面で動作確認できる **「非WebRTC模擬会話で空気感を試す」** パケット注入シミュレータ（16kHz / 48kHz 混在 `"EMAU"` ストリーム）を内蔵。

---

## 3. ローカル起動と単体開発者デバッグページ (`/debug`)

```bash
go run .
# デフォルト: http://127.0.0.1:3000
```

開発中に 1 人で自分のマイク音声や手元の音声ファイル（`.wav/.mp3/.m4a/.ogg`）を入力し、`wav2small` の生出力 `[0, 1]`・キャリブレーション進捗・F0/Jitter/Breathiness・平滑化前 `instantLogMetrics` と平滑化後 `atmosphere`・生 JSON を無装飾の等幅テーブルで直接確認できる **単体話者・生パラメータ検証ページ** を以下の URL で公開しています：

- **短縮 URL**: [`http://127.0.0.1:3000/debug`](http://127.0.0.1:3000/debug)
- **直接 URL**: [`http://127.0.0.1:3000/emotional-vc/demo/debug.html`](http://127.0.0.1:3000/emotional-vc/demo/debug.html)
- **フルデモ URL**: [`http://127.0.0.1:3000/demo`](http://127.0.0.1:3000/demo)（`/emotional-vc/demo/index.html`）
- 画面からの導線：ロビー右上ヘッダーの **「音声デバッグ」** ピル、または会議中「空気感」パネル下部の **`生パラメータ検証 (/debug) ↗`** リンクから直接開けます。

---

## 4. テスト・検証コマンドと PR #1 マージ後の統合手順

### 4.1 検証コマンド
```bash
# 1. Go バックエンド単体テスト（既存ルーム/セッション + 非WebRTC音声リレー + 埋め込みアセット配信）& 静的解析
go test -v ./...
go vet ./...

# 2. 非WebRTC Audio Adapter & Worker WASM 統合テスト（PCM16/Float32, 8k〜48kHzリサンプリング, EMAU多重化ルーティング）
node --test tests/non-webrtc-adapter.mjs

# 3. EmotionalVC パッケージ単体テスト（19件）
node --test emotional-vc/tests/*.mjs
```

### 4.2 PR #1 (`feat/emotional-vc-wasm`) マージ後のスタック手順
本ブランチ (`feat/emotional-vc-integration`) は `feat/emotional-vc-wasm` (PR #1) の上にクリーンにスタックされており、`emotional-vc/**` 配下のファイルには一切変更を加えていません（変更はルートの Go ファイル・`web/**`・`tests/non-webrtc-adapter.mjs`・`INTEGRATION.md` のみ）。

PR #1 が `main` にマージされた後は、コンフリクトなしでそのまま `main` へリベースまたはマージできます：

```bash
git fetch origin
git checkout feat/emotional-vc-integration
git rebase origin/main
go test ./... && node --test tests/non-webrtc-adapter.mjs
```
