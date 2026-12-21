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
    /** Local CED-Tiny ONNX URL. Serve ort.wasm.min.mjs and its WASM assets beside ced-tiny.js. */
    cedTinyModelUrl?: string;
    /** Optional module worker replacing ced-tiny.js. Receives {type:"init", modelUrl}
     * then {type:"pcm", peerId, timestampMs, requestId, pcm} (one second at 16 kHz).
     * Return {peerId, timestampMs, requestId, events: ParalinguisticEventScores}. */
    cedTinyWorkerUrl?: string;
  };
}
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

export type LiveAtmosphereConfig = Pick<AtmosphereEngineConfig, "emitIntervalMs" | "calibration" | "smoothing">;

export interface AtmosphereEngine {
  /** Update selected settings without resetting peer histories or subscriptions. */
  configure(config: LiveAtmosphereConfig): void;

  /** WASMバイナリ（および内包 wav2small 重み）の初期化 */
  init(): Promise<void>;

  /** 参加者の登録・解除 */
  registerPeer(options: RegisterPeerOptions): void;
  unregisterPeer(peerId: string): void;

  /** 【高レベル入力】ブラウザの MediaStream (local / WebRTC remote) を接続 */
  attachMediaStream(peerId: string, stream: MediaStream, role?: PeerRole,
    options?: Pick<RegisterPeerOptions, "displayName" | "disableBrowserAudioProcessing">): void;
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
  displayName?: string;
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
