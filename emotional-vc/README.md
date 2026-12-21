# EmotionalVC

EmotionalVC は、WebRTC 通話の参加者ごとに音声を解析し、会話全体の緊張感や沈黙、話者間の温度差をブラウザ内で推定する SDK です。最大 32 人分の音声を扱えます。既存の通話画面には `<emotional-atmosphere>` を追加し、各参加者の `MediaStream` を渡します。

**音声の解析にサーバー通信は発生しません。** SDK、WASM、任意のモデルは静的ファイルとして配信できます。読み込み後の推論と集計は端末内で完結し、解析用に PCM を外部へ送信しません。通話アプリ自身の WebRTC 通信やシグナリングは従来どおりです。`SharedArrayBuffer` や COOP/COEP ヘッダーは不要です。

## ローカルで試す

Node.js 24、Rust、Python 3 と、WebAssembly SIMD・AudioWorklet に対応したブラウザを用意します。マイクの利用には HTTPS または localhost とユーザーの許可が必要です。

```sh
export PATH="$HOME/.cargo/bin:$PATH"
rustup target add wasm32-unknown-unknown
npm install
npm run build
npm run demo
```

[ローカルデモ](http://127.0.0.1:8080/demo/) を開くと、合成音声で会話の変化を確認できます。開発用サーバーは作業ディレクトリをループバックで公開します。本番では必要な静的ファイルだけを配信してください。

| コマンド | 内容 |
| --- | --- |
| `npm run build` | Rust のリリース版 WASM と TypeScript SDK を `dist/` に出力 |
| `npm test` | Rust テスト、ビルド、Node.js の `tests/*.mjs` を順に実行 |
| `npm run benchmark` | ビルド後に実際の WASM で処理時間、サイズ、校正、急変抑制、会話シナリオを測定 |
| `npm run demo` | ポート 8080 で静的ファイルを配信。初回と変更後は先にビルド |

計測結果は [BENCHMARK.md](BENCHMARK.md) と [results.json](benchmarks/results.json) に出力されます。ビルド済みの JS と `atmosphere_core.wasm`、`capture.js` などの関連ファイルは相対パスを保って配置してください。

## HTML でマイクを接続する

次の HTML は `dist/` と同じ階層に置きます。開始ボタンからマイクを許可すると、自分の声だけで校正の進み方を試せます。

```html
<emotional-atmosphere
  mode="ambient-bar" execution-mode="worker"
  log-kappa="9" calibration-ms="8000" emit-interval-ms="100">
</emotional-atmosphere>
<button id="start">マイクを接続</button>
<button id="stop" disabled>停止</button>
<output id="status"></output>

<script type="module">
  import { bindWebRTCRoom, microphoneConstraints } from "./dist/index.js";

  const view = document.querySelector("emotional-atmosphere");
  const start = document.querySelector("#start");
  const stop = document.querySelector("#stop");
  const status = document.querySelector("#status");
  let mic, room;

  view.addEventListener("atmosphere-change", ({ detail }) => {
    const p = Math.round(100 * detail.roomCalibration.progress);
    status.value = view.engine.executionMode + " / 校正 " + p + "%";
  });

  function disconnect() {
    room?.dispose();
    mic?.getTracks().forEach(track => track.stop());
    room = mic = undefined;
    stop.disabled = true;
    start.disabled = false;
  }

  start.onclick = async () => {
    start.disabled = true;
    try {
      await view.engine.init();
      mic = await navigator.mediaDevices.getUserMedia(microphoneConstraints());
      room = bindWebRTCRoom(view.engine, { localStream: mic, remoteStreams: {} });
      stop.disabled = false;
    } catch (error) {
      disconnect();
      console.error(error);
    }
  };
  stop.onclick = disconnect;
  window.addEventListener("pagehide", disconnect);
</script>
```

- 既定の `mode="card"` は全指標と WASM の DSP・推論時間を表示します。`mode="ambient-bar"` は通話画面に重ねられる高さ約 64 px の横長表示です。
- `mode`、`log-kappa`、`calibration-ms`、`emit-interval-ms` は接続中に変更できます。登録済みの話者と校正履歴を保持します。実行方式は初回の `engine` 取得・接続より前に指定してください。
- `atmosphere-change` の `detail` は `RoomAtmosphereSnapshot` です。既定の通知間隔は 100 ms です。Canvas は独立した `requestAnimationFrame` ループで色や波形を補間します。要素を DOM から外すと描画が止まり、要素が所有するエンジンも解放されます。

## WebRTC の P2P 通話に組み込む

参加者ごとに安定した ID を割り当て、ミックス前のストリームを渡します。再接続やマイク変更で変わる `MediaStream.id` を参加者 ID に使うと、同じ話者の校正履歴を引き継げなくなります。

```ts
import { bindWebRTCRoom, type EmotionalAtmosphereElement } from "emotional-vc";

export async function connectRoom(
  view: EmotionalAtmosphereElement,
  localStream: MediaStream,
  remoteStreams = new Map<string, MediaStream>(),
) {
  await view.engine.init();
  const room = bindWebRTCRoom(view.engine, { localStream, remoteStreams });
  const refresh = () => room.update({ localStream, remoteStreams });

  return {
    onTrack(peerId: string, event: RTCTrackEvent) {
      if (event.track.kind !== "audio") return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      remoteStreams.set(peerId, stream);
      refresh();
    },
    onLeave(peerId: string) {
      remoteStreams.delete(peerId);
      refresh();
    },
    onMicChange(next: MediaStream) {
      localStream = next;
      refresh();
      // 機材の変更で入力特性が変わった場合に限り、必要に応じて再校正
      // view.engine.resetCalibration("local");
    },
    refresh, // 同じ MediaStream 内で音声トラックを交換した後にも呼ぶ
    members: () => [...room.peerIds],
    dispose: () => room.dispose(),
  };
}
```

各 `RTCPeerConnection` の `track` イベントで `onTrack(peerId, event)` を、退出通知で `onLeave(peerId)` を呼びます。`room.update()` には毎回、現在の参加者全体を渡します。

| 操作 | バインディングの動作 |
| --- | --- |
| 初期接続 | 自分は `self`、相手は `remote` として登録。自分の ID は既定で `"local"`。変更する場合は初期化時と更新時に同じ `localPeerId` を指定 |
| 相手の追加・退出 | `remoteStreams` は `Map<string, MediaStream>` または `Record<string, MediaStream>`。追加・削除分だけを処理 |
| ストリーム・音声トラック交換 | 同じ ID なら登録を維持して再接続。音声トラックのない映像専用ストリームは対象外 |
| 終了 | `room.dispose()` は管理中の接続と登録を解除。複数回呼べます。終了後の `update()` は例外になるため、再入室時は新規にバインド |

通話アプリが所有するトラックは SDK が停止しません。アプリ側でイベントリスナーを解除し、自分で取得したマイクが不要になった時点で `track.stop()` を呼びます。相手の音声再生は既存の `<audio>` などに任せます。解析経路から音は再生されません。

## React

React 18 以降で `emotional-vc/react` を利用できます。次の例では、親がストリームの変更時に新しい `Map` を渡します。初期化中に参加者が増減しても、完了時の最新の一覧を使います。

```tsx
import { useEffect, useRef } from "react";
import { bindWebRTCRoom, type EmotionalAtmosphereElement } from "emotional-vc";
import { EmotionalAtmosphere } from "emotional-vc/react";

type Streams = {
  localStream: MediaStream;
  remoteStreams: Map<string, MediaStream>;
};

export function CallAtmosphere({ localStream, remoteStreams }: Streams) {
  const view = useRef<EmotionalAtmosphereElement>(null);
  const room = useRef<ReturnType<typeof bindWebRTCRoom> | null>(null);
  const latest = useRef({ localStream, remoteStreams });

  useEffect(() => {
    latest.current = { localStream, remoteStreams };
    room.current?.update(latest.current);
  }, [localStream, remoteStreams]);

  useEffect(() => {
    const engine = view.current!.engine;
    let active = true;
    engine.init().then(() => {
      if (active) room.current = bindWebRTCRoom(engine, latest.current);
    }).catch(error => { if (active) console.error(error); });
    return () => {
      active = false;
      room.current?.dispose();
      room.current = null;
    };
  }, []);

  return <EmotionalAtmosphere
    ref={view} mode="ambient-bar" calibrationMs={8000}
    logKappa={9} emitIntervalMs={100}
    onAtmosphereChange={s => console.debug(s.atmosphere.moodLabel)}
  />;
}
```

表示モードや平滑化設定の変更時に React の `key` を変える必要はありません。参加者一覧の更新では同じバインディングを使い続けます。

## メインスレッドから推論を分離する

画面を自作する場合は `createWorkerAtmosphereEngine()` を直接利用できます。Web Component の `execution-mode="worker"` も同じ実行方式を選択します。

```ts
import { createWorkerAtmosphereEngine } from "emotional-vc";

const engine = createWorkerAtmosphereEngine({ emitIntervalMs: 100 });
await engine.init();
console.log(engine.executionMode); // "worker" または "main-thread"
const unsubscribe = engine.subscribe(s => console.log(s.atmosphere.tension));

try {
  engine.registerPeer({ peerId: "a", role: "remote" });
  engine.pushPcm16k("a", new Float32Array(320), 20);
  // 先行するメッセージの処理完了を待って、その時点の状態を取得
  const snapshot = await engine.syncSnapshot(20);
  console.log(snapshot.peers[0].calibration);
} finally {
  unsubscribe();
  engine.dispose();
}
```

Worker との通信は非同期です。連続表示には `subscribe()`、投入直後の厳密な比較には `await syncSnapshot(timestampMs)` が適しています。インラインの Blob URL から Worker を起動でき、Worker が利用できない環境ではメインスレッド実行にフォールバックします。初期化後の `executionMode` で確認してください。CSP を設定する場合は Blob Worker の許可範囲も確認してください。

音声入力の AudioWorklet は推論用 Worker とは別に動きます。16 kHz の AudioContext を作成できない場合も、実際のサンプルレートに合わせて変換します。48 kHz や 44.1 kHz では区間平均を取り、端数を次の処理ブロックに繰り越します。`capture.js` の読み込みに失敗すると、同じプロセッサーを Blob URL から読み込み直します。

## 決定論的な PCM 入力

録音済みのデータや独自のキャプチャー経路には、モノラル 16 kHz、範囲 `[-1, 1]` の `Float32Array` を渡します。時刻は**チャンク末尾のミリ秒**です。全員に同じ単調増加する時計を使い、同時刻の全員分を投入してから読み取ります。

```ts
import { createAtmosphereEngine } from "emotional-vc";

const engine = createAtmosphereEngine({ frameDurationMs: 20 });
await engine.init();
try {
  const voices = [["a", 130], ["b", 220]] as const;
  for (const [peerId] of voices) engine.registerPeer({ peerId, role: "remote" });
  for (let n = 0; n < 500; n++) {
    const endMs = (n + 1) * 20;
    for (const [id, hz] of voices) {
      const pcm = Float32Array.from({ length: 320 }, (_, i) =>
        0.15 * Math.sin(2 * Math.PI * hz * (320 * n + i) / 16000));
      engine.pushPcm16k(id, pcm, endMs);
    }
    if (endMs % 1000 === 0) console.log(engine.getSnapshot(endMs).roomCalibration);
  }
} finally {
  engine.dispose();
}
```

既定の 20 ms は 320 サンプルです。チャンクがフレームの途中で切れても、話者別に次の入力へ持ち越します。未来の時刻を指定したスナップショットは無音時間を進めるので、再現試験では壁時計による購読と混在させないでください。Node.js では `readFileSync("dist/atmosphere_core.wasm")` で読み込んだバイト列を各ファクトリーの第 2 引数に渡します。

## 解析の流れと出力

1. **音声取得** — 各ストリームの先頭の音声トラックをモノラル化します。`self` では既定で `noiseSuppression: false` と `autoGainControl: false` を要求します。既存の通話設定を保ちたい場合は、直接 `registerPeer()` する際に `disableBrowserAudioProcessing: false` を指定します。
2. **話者別の推論と DSP** — Rust/WASM が [audeering/wav2small](https://huggingface.co/audeering/wav2small) の学習済み重みで約 1 秒の音声から Arousal（覚醒度）、Dominance（主導性）、Valence（快・不快）を推定します。並行してフレームごとに RMS、発話確率、基本周波数、抑揚、声の揺れ、息の成分、笑いの後の急減衰などを測ります。
3. **個人差の補正** — 話者ごとの平常値からの変化を計算します。生の A/D/V は `[0, 1]`、補正後の値は `[-1, 1]` です。
4. **部屋の集計** — 発話交替、発話後の沈黙、応答者との抑揚差、発話時間の偏り、笑いと感情値の組み合わせを集計し、平滑化します。

| `snapshot.atmosphere` | 読み方 |
| --- | --- |
| `valence`, `arousal` | 快・不快と活性度。範囲は −1 から +1 |
| `tension`, `forcedHarmony` | 緊張と、笑い声と低い快感情が重なる度合い |
| `awkwardSilence`, `thermalGap` | 発話後の沈黙と話し手・応答者の温度差 |
| `dominanceImbalance`, `miasma` | 発話の偏りと、部屋全体の重苦しさの合成値 |
| `moodLabel`, `confidence` | 状態ラベルと、校正進捗・発話量に基づく信頼度 |

`peers` は話者別の校正・感情・韻律、`instantLogMetrics` は平滑化前の対数値、`telemetry` は直近のフレーム処理と推論の所要時間（µs）です。詳細は [入出力契約](CONTRACT.md) と [WASM ABI](ABI.md) を参照してください。

### 話者別キャリブレーション

発話確率が 0.55 以上のフレームだけを累積します。Welford 法で各特徴量の平均と分散を逐次更新し、標準偏差には下限を設けます。既定では有声時間 2,500 ms から仮の基準を使い、8,000 ms で校正完了です。無音が半分なら、完了までに実時間で約 16 秒かかります。

```text
p = min(1, voicedDurationMs / targetVoicedMs)
w = p²(3 − 2p)
```

校正中の偏差の寄与には smoothstep の重み `w` を掛けます。進捗 25% なら寄与は約 16% です。完了後も `driftTauMs`（既定 120,000 ms）で平常値の緩やかな変化を追います。`resetCalibration(peerId)` で一人、引数なしで全員の校正をやり直せます。

### Weber–Fechner 則に基づく圧縮と平滑化

非負の入力を対数圧縮し、上昇と下降で異なる時定数の指数移動平均（EMA）を計算します。最後に 1 回の更新で許す変化量を制限します。以下の `Δt` と `τ` は秒単位です。

```text
y = min(1, ln(1 + κx) / ln(1 + κ))
τ = y > Sprev のとき τattack、それ以外は τrelease
α = 1 − exp(−Δt / τ)
S = Sprev + clamp(α(y − Sprev), −Rmax Δt, +Rmax Δt)
```

`valence` と `arousal` は絶対値に対数圧縮を適用して符号を戻します。既定値は `logCompressionKappa = 9`、`attackTauMs = 2500`、`releaseTauMs = 8000`、`maxSlewPerSec = 0.18` です。20 ms 当たりの変化量は最大 0.0036 となり、短い咳やマイクへの衝撃が表示に出にくくなります。

## 任意の音響イベント分類

[mispeech/ced-tiny](https://huggingface.co/mispeech/ced-tiny) を使う場合は ONNX モデルと ONNX Runtime Web の `ort.wasm.min.mjs` および対応する WASM ファイルをローカル配信します。ランタイムは `ced-tiny.js` と同じディレクトリに置きます。推論エンジンの実行方式とは独立したオプションです。

```ts
import { createAtmosphereEngine } from "emotional-vc";

const engine = createAtmosphereEngine({
  paralinguistics: {
    enableCedTinyWorker: true,
    cedTinyModelUrl: "/models/ced-tiny.onnx",
    // 独自の Worker を使う場合は cedTinyWorkerUrl も指定可能
  },
});
await engine.init();
engine.registerPeer({ peerId: "a", role: "remote" });
```

Worker を利用できない場合も通常の音声解析を続けます。外部分類器から直接渡す場合は、対応する PCM と同じ時計を使い、対象フレームの前に `engine.pushParalinguisticEvents("a", { laughter: 0.7, snicker: 0.2, sigh: 0, throatClear: 0 }, timestampMs)` を呼びます。各確率の範囲は 0 から 1 です。

## モデルと利用上の注意

WASM には audEERING GmbH の **Wav2Small2.0** の学習済みパラメーターが含まれます。推論に必要なテンソルを選択し、Batch Normalization を係数に統合して Rust 用に並べ替えています。研究用途向けのモデルと変換済み重みには **CC BY-NC-SA 4.0** が適用されます。配布時には [MODEL-NOTICE.md](MODEL-NOTICE.md) を同梱し、[原モデルの利用条件](https://huggingface.co/audeering/wav2small/blob/main/LICENSE) を確認してください。任意で導入するモデルやランタイムには個別の利用条件があります。

合成音声での試験は、制御した入力に対する処理の挙動を確認するものです。実際の会話における感情や合意を判定する精度は確立されていません。参加者に解析目的を説明し、個人の評価、同意の有無、賛否の判断にスコアを使わないでください。
