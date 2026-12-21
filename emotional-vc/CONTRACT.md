# EmotionalVC — Web Component & WASM I/O Contract

## 1. 概要（責務とスコープ）

本モジュールは、P2P音声通話（WebRTC等）において**各エッジ（ブラウザ）上で全参加者の音声ストリームを受け取り、100% WASM内で各話者のトーン・イントネーション・感情（`audeering/wav2small` 蒸留 A/D/V 推論＋韻律DSP＋任意で `mispeech/ced-tiny` 音響イベント）を抽出・個人キャリブレーションし、対数スケール平滑化を経て「場全体の雰囲気（Room Atmosphere）」を出力する**フロントエンド・コンポーネントである。

- **サーバー通信ゼロ**：全推論・全集約がブラウザ内（WASM / Web Worker / AudioWorklet）で完結する。
- **COOP/COEP ヘッダ不要**：`SharedArrayBuffer` 必須のマルチスレッド制約に依存せず、任意のWebフロントエンドにそのまま組み込める。
- **急激な変化の抑制**：Weber-Fechner則に基づく対数圧縮（`log1p`）＋非対称時定数EMA（Attack/Release）＋スルーレート制限（Slew-Rate Limiter）により、突発ノイズや一瞬の咳払いで場の空気が暴れない。

---

## 2. TypeScript 公開インターフェース契約（Input / Output Contract）

### 2.1 設定パラメータ（Input Config）

```ts
export interface AtmosphereEngineConfig {
  /** 内部推論サンプルレート（固定推奨: 16000 Hz） */
  sampleRateHz?: 16000;

  /** フレーム処理間隔（デフォルト: 20 ms = 320 samples @ 16kHz） */
  frameDurationMs?: number;

  /** 雰囲気スナップショットの出力間隔（デフォルト: 100 ms = 10 Hz） */
  emitIntervalMs?: number;

  /** キャリブレーション設定（話者ごとの声質・マイクゲイン基準化） */
  calibration?: {
    /** 仮基準が有効になり始める最小発話時間（デフォルト: 2500 ms ※無音区間は除外） */
    provisionalVoicedMs?: number;
    /** キャリブレーション完了とみなす累計有声発話時間（デフォルト: 8000 ms） */
    targetVoicedMs?: number;
    /** 完了後の超低速ドリフト追従時定数（デフォルト: 120_000 ms） */
    driftTauMs?: number;
  };

  /** 対数スケール圧縮 & 時間平滑化設定（急激な変化の抑制） */
  smoothing?: {
    /**
     * 対数圧縮ゲイン κ (デフォルト: 9.0 -> log10相当: ln(1 + 9x) / ln(10))
     * 大きいほど微小な不穏さを拾いつつ大振幅スパイクを強く頭打ちにする
     */
    logCompressionKappa?: number;
    /** 悪化・上昇時の時定数 τ_attack（デフォルト: 2500 ms） */
    attackTauMs?: number;
    /** 回復・減衰時の時定数 τ_release（デフォルト: 8000 ms — 気まずい空気はゆっくり晴れる） */
    releaseTauMs?: number;
    /** 1秒あたりの最大変化量上限（デフォルト: 0.18 / sec — 突発スパイク耐性） */
    maxSlewPerSec?: number;
  };

  /** 任意の拡張イベントモデル設定（ced-tiny ONNX Worker 併用時） */
  paralinguistics?: {
    enableCedTinyWorker?: boolean;
    cedTinyModelUrl?: string;
  };
}
```

### 2.2 音声入力契約（Input Streams / Raw PCM）

WebRTCの `MediaStream` を直接渡す高レベルAPIと、テスト・ベンチマークや独自 `AudioWorklet` から生PCMを渡す低レベルAPIの双方を提供する。

```ts
export type PeerRole = "self" | "remote";

export interface RegisterPeerOptions {
  peerId: string;
  role: PeerRole;
  displayName?: string;
  /** self の場合は noiseSuppression: false, autoGainControl: false 推奨 */
  disableBrowserAudioProcessing?: boolean;
}

export interface ParalinguisticEventScores {
  /** 笑い声確率 [0, 1] (CED-Tiny Laughter/Giggle/Chuckle または DSP推定) */
  laughter: number;
  /** 鼻笑い・引きつり笑い確率 [0, 1] (CED-Tiny Snicker) */
  snicker: number;
  /** ため息確率 [0, 1] (CED-Tiny Sigh または ブレス傾き推定) */
  sigh: number;
  /** 咳払い・喉詰まり確率 [0, 1] */
  throatClear: number;
}

export interface AtmosphereEngine {
  /** WASMバイナリ（および内包 wav2small 重み）の初期化 */
  init(): Promise<void>;

  /** 参加者の登録・解除 */
  registerPeer(options: RegisterPeerOptions): void;
  unregisterPeer(peerId: string): void;

  /** 【高レベル入力】ブラウザの MediaStream (local / WebRTC remote) を接続 */
  attachMediaStream(peerId: string, stream: MediaStream, role?: PeerRole): void;
  detachMediaStream(peerId: string): void;

  /**
   * 【低レベル・決定論入力】16kHz モノラル Float32 PCM [-1, 1] を直接投入
   * AudioWorklet・ベンチマーク・単体テストからゼロオーバーヘッドで呼び出し可能
   */
  pushPcm16k(peerId: string, pcm16k: Float32Array, timestampMs: number): void;

  /** 【任意入力】外部Worker (mispeech/ced-tiny 等) からの音響イベント確率注入 */
  pushParalinguisticEvents(
    peerId: string,
    events: ParalinguisticEventScores,
    timestampMs: number
  ): void;

  /** キャリブレーションの再実行（マイク変更時など） */
  resetCalibration(peerId?: string): void;

  /** 現在の場の雰囲気スナップショットを取得 */
  getSnapshot(timestampMs?: number): RoomAtmosphereSnapshot;

  /** 定期スナップショット購読 */
  subscribe(listener: (snapshot: RoomAtmosphereSnapshot) => void): () => void;

  /** リソース解放 */
  dispose(): void;
}
```

### 2.3 出力契約（Output Snapshot）

```ts
export type CalibrationStatus = "uncalibrated" | "calibrating" | "calibrated";

export type AtmosphereMoodLabel =
  | "calibrating"      // 基準計測中
  | "warm_flow"        // 活発・好意的
  | "calm_neutral"     // 穏やか・平常
  | "tense_focus"      // 張り詰めた緊張
  | "awkward_freeze"   // 凍りついた沈黙・気まずさ
  | "forced_harmony"   // 愛想笑い・表面合意（アビリーン状態）
  | "heavy_miasma";    // 澱んだ空気・萎縮と支配

/** 各話者のエッジ内推定状態（UI表示またはデバッグ用。必要に応じて非表示可） */
export interface PeerVoiceSnapshot {
  peerId: string;
  role: PeerRole;
  isSpeaking: boolean;
  vadProbability: number;             // [0, 1]

  calibration: {
    status: CalibrationStatus;
    progress: number;                 // [0, 1] (targetVoicedMs に対する進捗)
    voicedDurationMs: number;
    baselinePitchHz: number | null;
  };

  /** wav2small による連続感情推定値（本人ベースライン補正後） */
  emotion: {
    valence: number;                  // [-1, 1] 不快 ⇔ 快
    arousal: number;                  // [-1, 1] 沈静 ⇔ 覚醒・興奮
    dominance: number;                // [-1, 1] 萎縮 ⇔ 威圧・主導
    rawValence01: number;             // [0, 1] wav2small 生出力
    rawArousal01: number;             // [0, 1]
    rawDominance01: number;           // [0, 1]
  };

  /** 韻律・声質ストレス特徴（本人ベースラインからの正規化スコア） */
  prosody: {
    pitchHz: number | null;
    intonationFlatness: number;       // [0, 1] 棒読み・抑揚の死に具合
    vocalJitter: number;              // [0, 1] 声の微細震え・緊張
    sighBreathiness: number;          // [0, 1] ため息・無声ブレス感
    forcedLaughScore: number;         // [0, 1] 笑い波形×低Valence/急減衰
  };
}

/** 場全体の統合雰囲気出力（Webコンポの主出力） */
export interface RoomAtmosphereSnapshot {
  timestampMs: number;
  peerCount: number;
  activeSpeakerCount: number;

  /** 部屋全体のキャリブレーション進行状況 */
  roomCalibration: {
    status: CalibrationStatus;
    progress: number;                 // [0, 1] 全参加者の平均進捗
    allCalibrated: boolean;
  };

  /**
   * 【主出力】対数スケール圧縮＋非対称EMA＋スルーレート制限済みの場の空気指標
   * UIの背景色・シェーダ・アンビエント音にそのまま直結できる滑らかな連続値
   */
  atmosphere: {
    valence: number;                  // [-1, 1] 場の快・不快（対数圧縮済）
    arousal: number;                  // [-1, 1] 場の熱量・活性度（対数圧縮済）
    tension: number;                  // [0, 1]  張り詰め・緊張気圧
    forcedHarmony: number;            // [0, 1]  愛想笑い・表面合意警報（Abilene度）
    awkwardSilence: number;           // [0, 1]  発話後の凍りついた沈黙度
    thermalGap: number;               // [0, 1]  話し手と周囲の温度差（白け度）
    dominanceImbalance: number;       // [0, 1]  特定話者の独占・他者の萎縮度
    miasma: number;                   // [0, 1]  総合的な「場の澱み・呪詛気圧」
    moodLabel: AtmosphereMoodLabel;
    confidence: number;               // [0, 1]  キャリブレーション進捗・発話量に基づく信頼度
  };

  /** 平滑化前の瞬時対数スコア（ベンチマーク検証・デバッグ比較用） */
  instantLogMetrics: {
    tension: number;
    forcedHarmony: number;
    awkwardSilence: number;
    miasma: number;
  };

  /** 参加者別スナップショット */
  peers: PeerVoiceSnapshot[];

  /** リアルタイム処理テレメトリ */
  telemetry: {
    wasmFrameProcessTimeUs: number;   // 直近フレームのWASM処理時間 (μs)
    wasmInferenceTimeUs: number;      // 直近の wav2small 推論時間 (μs)
  };
}
```

### 2.4 Custom Element（Web Component）契約

どのフレームワーク（React / Vue / Svelte / Vanilla）からもタグ1つで配置できる Custom Element `<emotional-atmosphere>` と React ラッパーの双方を提供する。

```html
<emotional-atmosphere
  mode="ambient-bar"
  log-kappa="9.0"
  calibration-ms="8000"
></emotional-atmosphere>
```

- DOM プロパティ / メソッド：`element.engine` から上記 `AtmosphereEngine` API に直接アクセス可能。
- CustomEvent：`"atmosphere-change"` (`CustomEvent<RoomAtmosphereSnapshot>`) を `emitIntervalMs` 周期で発火。

---

## 3. 数理仕様：キャリブレーション区間と対数スケール平滑化

### 3.1 話者別キャリブレーション区間
1. `vadProbability >= 0.55` の有声フレームのみを積算し、累計時間 $T_{\text{voiced}}$ を計測する。
2. $T_{\text{voiced}} < T_{\text{target}}$（デフォルト `8000 ms`）の間は `status = "calibrating"`、進捗 $p = \min(1, T_{\text{voiced}} / T_{\text{target}})$。
3. Welfordのオンラインアルゴリズムで各話者の基準平均 $\mu_i$ と標準偏差 $\sigma_i$（下限フロア付き）を更新する。
4. キャリブレーション未完了話者の偏差寄与にはスムーズステップ重み $w(p) = p^2 (3 - 2p)$ を掛け、**入室直後の数秒間に誤警報が出ない**ことを保証する。

### 3.2 対数スケール圧縮＋非対称時定数＋スルーレート制限
1. **対数スケール圧縮（Weber-Fechner変換）**：
   非負の空気ストレス原信号 $x \in [0, \infty)$ に対し：
   $$y_{\log}(x) = \min\left(1,\ \frac{\ln(1 + \kappa x)}{\ln(1 + \kappa)}\right), \quad (\kappa = 9.0)$$
   双極指標 $u \in [-1, 1]$（`valence`, `arousal`）に対し：
   $$\text{slog}_{\kappa}(u) = \operatorname{sign}(u)\frac{\ln(1 + \kappa |u|)}{\ln(1 + \kappa)}$$
2. **非対称 Attack / Release フィルタ**：
   $$\tau = \begin{cases} \tau_{\text{attack}} & (y_{\log} > S_{t-1}) \\ \tau_{\text{release}} & (y_{\log} \le S_{t-1}) \end{cases}, \qquad \tilde{S}_t = S_{t-1} + \left(1 - e^{-\Delta t / \tau}\right)(y_{\log} - S_{t-1})$$
3. **スルーレート制限（急変防止ハードキャップ）**：
   $$S_t = S_{t-1} + \operatorname{clamp}\left(\tilde{S}_t - S_{t-1},\ -R_{\max}\Delta t,\ +R_{\max}\Delta t\right)$$

---

## 4. WASM C-ABI / バウンダリ契約とベンチマーク要件

Rust (`wasm32-unknown-unknown`) コアは以下のベンチマーク指標を計測・レポート（`BENCHMARK.md` および `benchmarks/results.json`）すること：

1. **バイナリサイズ**：
   - `.wasm` 単体サイズ（`wav2small` 重み内包状態での raw byte サイズおよび gzip サイズ）
2. **レイテンシ & マルチストリーム・スループット（WASM実測）**：
   - 同時話者数 **1 / 3 / 5 / 8 ストリーム** における：
     - `20 ms` DSPフレーム処理時間（p50 / p95 / p99, μs）
     - `wav2small` A/D/V 推論時間（1ウィンドウあたり p50 / p95 / p99, ms）
     - リアルタイム倍率（RTF: Real-Time Factor = 処理時間 / 音声実時間、および 1秒の音声処理に占めるCPU使用率換算 %）
3. **動的応答・急変抑制ベンチマーク（シナリオ検証）**：
   - **Calibration Convergence**：異なる声高（110Hz男性相当 / 230Hz女性相当）・異なる音量の平常発話がキャリブレーション後に同じ中立域に収束すること。
   - **Spike Rejection（ログスケール急変耐性）**：200ms の突発大音量スパイク投入時、`atmosphere.miasma` / `atmosphere.tension` の最大変位が `< 0.035` に抑えられること（線形フィルタとの比較数値付き）。
   - **Abilene Scenario Detection**：①提案後の1.8秒沈黙（`awkwardSilence` 上昇）、②棒読み低Valence＋笑いバースト（`forcedHarmony` 上昇）、③持続的緊張声＋ため息（`miasma` の滑らかな対数上昇と緩やかな減衰）。
