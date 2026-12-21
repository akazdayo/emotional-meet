import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolveObjectURL} from 'node:buffer';
import {runInNewContext} from 'node:vm';
import {createAtmosphereEngine, microphoneConstraints} from '../dist/index.js';
import {installCapture} from '../dist/capture.js';

// Restore even globals that are absent in Node, including on assertion failure.
function globals(t, mocks) {
  for (const [name, value] of Object.entries(mocks)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, writable:true, configurable:true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
}

const wasm = readFileSync(new URL('../dist/atmosphere_core.wasm',import.meta.url));
const tone = Float32Array.from({length:16000},(_,i)=>.2*Math.sin(i*Math.PI/50));
async function setup(config) {
  const e = createAtmosphereEngine(config,wasm);
  await Promise.all([e.init(),e.init()]);
  e.registerPeer({peerId:'a',role:'self'});
  return e;
}

test('WASM is self-contained, independent and input chunking is transparent',async()=>{
  assert.deepEqual(WebAssembly.Module.imports(await WebAssembly.compile(wasm)),[]);
  const a=await setup(), b=await setup();
  a.pushPcm16k('a',tone,1000);
  assert.equal(b.getSnapshot().activeSpeakerCount,0);
  for(let i=0;i<tone.length;i+=127){
    const end=Math.min(tone.length,i+127);
    b.pushPcm16k('a',tone.subarray(i,end),end/16);
  }
  const s=a.getSnapshot();
  assert.deepEqual(s.peers,b.getSnapshot().peers);
  assert.deepEqual(s.atmosphere,b.getSnapshot().atmosphere);
  assert.ok(s.telemetry.wasmInferenceTimeUs>0);
  assert.ok(Math.abs(s.peers[0].prosody.pitchHz-160)<1);
  assert.equal(a.getSnapshot(1200).activeSpeakerCount,0);
  a.dispose(); b.dispose();
  assert.throws(()=>a.getSnapshot(),/disposed/);
});

test('simultaneous turns, reset, slot recycling and stale events',async()=>{
  const e=await setup({calibration:{targetVoicedMs:200}});
  e.registerPeer({peerId:'b',role:'remote'});
  for(let i=0;i<25;i++){
    for(const id of ['a','b'])e.pushPcm16k(id,tone.subarray(i*320,i*320+320),20*(i+1));
  }
  const s=e.getSnapshot();
  assert.equal(s.activeSpeakerCount,2);
  assert.ok(s.roomCalibration.allCalibrated);
  assert.deepEqual(e.getSnapshot(),s);
  e.resetCalibration('a');
  assert.equal(e.getSnapshot().roomCalibration.progress,.5);
  e.unregisterPeer('a');
  e.registerPeer({peerId:'c',role:'remote'});
  assert.equal(e.getSnapshot().peers[1].calibration.voicedDurationMs,0);
  const events={snicker:1,laughter:1,sigh:0,throatClear:0};
  e.pushParalinguisticEvents('b',events,100);
  e.pushPcm16k('b',tone.subarray(0,320),520);
  assert.equal(e.getSnapshot().peers[0].prosody.forcedLaughScore,0);
  e.pushParalinguisticEvents('b',events,540);
  e.pushPcm16k('b',tone.subarray(320,640),540);
  assert.ok(e.getSnapshot().peers[0].prosody.forcedLaughScore>.9);
  e.resetCalibration();
  assert.equal(e.getSnapshot().roomCalibration.progress,0);
  e.dispose();
});

test('non-divisor frame sizes preserve inference windows',async()=>{
  const {instance:{exports:w}}=await WebAssembly.instantiate(wasm);
  w.register_peer(0);
  let runs=0;
  for(let i=1;i<=200;i++){
    new Float32Array(w.memory.buffer,w.pcm_ptr(),560).set(tone.subarray(0,560));
    if(w.push(0,560,i*35)){w.infer(0);runs++;}
  }
  assert.equal(runs,7);
});

test('idle time advances from a zero timestamp and empty rooms are uncalibrated', async t=>{
  const e=await setup();
  t.after(()=>e.dispose());
  let now=1000, tick, snapshot;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'setInterval',callback=>{ tick=callback; return 1; });
  t.mock.method(globalThis,'clearInterval',()=>{});
  e.pushPcm16k('a',tone.subarray(0,320),0);
  e.subscribe(s=>{ snapshot=s; });
  now+=300;
  tick();
  assert.equal(snapshot.timestampMs,300);
  e.unregisterPeer('a');
  assert.equal(e.getSnapshot().roomCalibration.allCalibrated,false);
});

function captureFrames(t, rate, signal) {
  let Capture;
  globals(t,{
    AudioWorkletProcessor:class {},
    registerProcessor:(_,c)=>{Capture=c},
    sampleRate:rate, currentFrame:0,
  });
  installCapture();
  const node=new Capture(), frames=[];
  node.port={postMessage:frame=>frames.push(frame)};
  for(let i=0;i<signal.length;i+=128){
    globalThis.currentFrame=i;
    node.process([[signal.subarray(i,i+128)]]);
  }
  return frames;
}

test('capture worklet carries partial render quanta across frame boundaries',t=>{
  const signal=Float32Array.from({length:1280},(_,i)=>i);
  const frames=captureFrames(t,16000,signal);
  assert.deepEqual(frames.map(x=>x.time),[20,40,60,80]);
  assert.deepEqual(frames.flatMap(x=>Array.from(x.pcm)),Array.from(signal));
});

test('48 kHz worklet averages across quanta and emits 320-sample frames',t=>{
  // Each triplet has a different mean. Direct decimation would alias the carrier.
  const signal=Float32Array.from({length:3840},(_,i)=>Math.floor(i/3)/2560+[.25,0,-.25][i%3]);
  const frames=captureFrames(t,48000,signal);
  assert.deepEqual(frames.map(x=>x.time),[20,40,60,80]);
  frames.forEach(({pcm},j)=>{
    assert.equal(pcm.length,320);
    pcm.forEach((v,i)=>assert.ok(Math.abs(v-(320*j+i)/2560)<1e-6));
  });
});

test('fractional 44.1 kHz resampling keeps phase over one second',t=>{
  const frames=captureFrames(t,44100,new Float32Array(44100).fill(.25));
  assert.equal(frames.length,50);
  frames.forEach(({pcm,time},i)=>{
    assert.equal(pcm.length,320);
    assert.ok(pcm.every(v=>Math.abs(v-.25)<1e-6));
    assert.ok(Math.abs(time-20*(i+1))<.001);
  });
});

test('self capture requests raw audio by default and retries a missing worklet from a Blob',async t=>{
  const raw={noiseSuppression:false,autoGainControl:false};
  assert.deepEqual(microphoneConstraints().audio,{channelCount:1,...raw});
  const urls=[], connected=[], revoked=[];
  let processorName;
  class Stream {
    constructor(tracks){ this.tracks=tracks; }
    getAudioTracks(){ return this.tracks; }
  }
  class Context {
    constructor(options){
      if(options?.sampleRate) throw new DOMException('unsupported','NotSupportedError');
    }
    sampleRate=48000;
    currentTime=0;
    audioWorklet={addModule:async url=>{
      urls.push(String(url));
      if(urls.length===1) throw new Error('missing bundled capture module');
      runInNewContext(await resolveObjectURL(url).text(),{
        AudioWorkletProcessor:class {},
        registerProcessor(name){ processorName=name; },
      });
    }};
    createMediaStreamSource(){
      return {connect(node){ connected.push(node); return node; },disconnect(){}};
    }
    async resume(){}
    async close(){}
  }
  globals(t,{
    MediaStream:Stream, AudioContext:Context,
    AudioWorkletNode:class { port={close(){}}; connect(){} disconnect(){} },
  });
  const revoke=URL.revokeObjectURL;
  t.mock.method(URL,'revokeObjectURL',url=>{ revoked.push(url); revoke(url); });
  const e=await setup();
  t.after(()=>e.dispose());
  const calls=[];
  function attach(id,role){
    const track=new EventTarget();
    track.applyConstraints=async constraints=>{ calls.push([id,constraints]); };
    e.attachMediaStream(id,new Stream([track]),role);
  }
  e.registerPeer({peerId:'processed',role:'self',disableBrowserAudioProcessing:false});
  attach('a');
  attach('auto','self');
  attach('remote','remote');
  attach('processed');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[['a',raw],['auto',raw]]);
  assert.equal(urls.length,2);
  assert.match(urls[0],/capture\.js$/);
  assert.match(urls[1],/^blob:/);
  assert.equal(processorName,'emotional-vc-capture');
  assert.deepEqual(revoked,[urls[1]]);
  assert.equal(connected.length,4);
});

test('ambient-bar and live configuration preserve peers, calibration and the animation loop',async t=>{
  const pending=new Map();
  let nextId=0, period, tick;
  const paths=[];
  const ctx={
    setTransform(){}, clearRect(){ paths.push([]); }, fillRect(){},
    createRadialGradient(){ return {addColorStop(){}}; },
    createLinearGradient(){ return {addColorStop(){}}; },
    beginPath(){}, lineTo(x,y){ paths.at(-1).push(y); }, stroke(){},
  };
  const canvas={clientWidth:240,clientHeight:62,getContext:()=>ctx};
  const telemetry={}, rows=[];
  const root={
    querySelector(selector){ return ({canvas,'.telemetry':telemetry})[selector]??{}; },
    querySelectorAll(selector){ return selector==='article'?rows:[]; },
  };
  class Element extends EventTarget {
    attributes=new Map();
    attachShadow(){ return root; }
    getAttribute(name){ return this.attributes.get(name)??null; }
    setAttribute(name,value){
      const old=this.getAttribute(name);
      this.attributes.set(name,value);
      if(this.constructor.observedAttributes.includes(name)) this.attributeChangedCallback(name,old,value);
    }
  }
  globals(t,{
    HTMLElement:Element, fetch:async()=>new Response(wasm),
    requestAnimationFrame(fn){ pending.set(++nextId,fn); return nextId; },
    cancelAnimationFrame(id){ pending.delete(id); },
    matchMedia:()=>({matches:false}), devicePixelRatio:1,
    setInterval(fn,ms){ tick=fn; period=ms; return 1; }, clearInterval(){},
  });
  // Re-evaluate the element with the browser base class defined.
  const {EmotionalAtmosphereElement}=await import('../dist/element.js?dom');
  const el=new EmotionalAtmosphereElement();
  assert.deepEqual(EmotionalAtmosphereElement.observedAttributes,
    ['mode','log-kappa','calibration-ms','emit-interval-ms']);
  assert.match(root.innerHTML,/:host\(\[mode="ambient-bar"\]\)/);
  for(const [,key] of root.innerHTML.matchAll(/data-metric="(\w+)"/g)){
    const value={}, fill={style:{}};
    rows.push({key,value,querySelector(selector){ return selector==='b'?value:fill; }});
  }
  for(const key of ['tension','forcedHarmony','awkwardSilence','thermalGap',
    'dominanceImbalance','miasma','valence','arousal']){
    assert.ok(rows.some(row=>row.key===key),key);
  }
  el.connectedCallback();
  const engine=el.engine;
  await engine.init();
  engine.registerPeer({peerId:'a',role:'self'});
  for(let i=1;i<=3;i++) engine.pushPcm16k('a',tone,1000*i);
  const before=engine.getSnapshot().peers[0].calibration;
  assert.ok(before.baselinePitchHz>0);
  el.setAttribute('mode','ambient-bar');
  el.setAttribute('log-kappa','4');
  el.setAttribute('calibration-ms','5000');
  el.setAttribute('emit-interval-ms','75');
  assert.equal(el.engine,engine);
  assert.equal(period,75);
  let detail;
  el.addEventListener('atmosphere-change',event=>{ detail=event.detail; });
  tick();
  for(const {key,value} of rows) assert.equal(value.textContent,detail.atmosphere[key].toFixed(2));
  assert.match(telemetry.textContent,/DSP \d+ µs\s+Inference \d+ µs/);
  const after=detail.peers[0].calibration;
  assert.equal(after.voicedDurationMs,before.voicedDurationMs);
  assert.equal(after.baselinePitchHz,before.baselinePitchHz);
  assert.ok(Math.abs(after.progress-before.voicedDurationMs/5000)<1e-6);
  el.setAttribute('mode','card');
  assert.equal(el.engine,engine);
  for(const time of [0,16.67,33.33]){
    assert.equal(pending.size,1);
    const [[id,callback]]=pending;
    pending.delete(id);
    callback(time);
  }
  el.disconnectedCallback();
  assert.equal(pending.size,0);
  assert.ok(paths.length>=2);
  assert.notDeepEqual(paths.at(-1),paths.at(-2));
});

test('release WASM matches original checkpoint PyTorch outputs', async t=>{
  const info=JSON.parse(readFileSync(new URL('../crates/atmosphere-core/model/manifest.json',import.meta.url)));
  if(info.source!=='audeering/wav2small')return t.skip('Requires pretrained checkpoint');
  const engine=await setup();
  // Generated by model/reference.py directly from model.safetensors.
  const cases=[
    [32,[0.98780835,0.8448178,0.70790577]],
    [73,[0.10392463,0.25707692,0.19607115]],
    [144,[0.12204939,0.19610685,0.2952667]],
  ];
  let ms=0;
  for(const [period,expected] of cases){
    engine.pushPcm16k('a',Float32Array.from({length:16000},(_,i)=>(i%period)/256),ms+=1000);
    const {rawArousal01,rawDominance01,rawValence01}=engine.getSnapshot().peers[0].emotion;
    [rawArousal01,rawDominance01,rawValence01].forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<1e-5));
  }
  engine.dispose();
});

test('CED bridge sends independent windows, routes scores and rejects stale replies',async t=>{
  let worker;
  const messages=[];
  globals(t,{Worker:class {
    constructor(url){ worker=this; this.url=url; }
    postMessage(data){ messages.push(structuredClone(data)); }
    terminate(){ this.closed=true; }
  }});
  const e=await setup({calibration:{targetVoicedMs:200},paralinguistics:{enableCedTinyWorker:true,cedTinyModelUrl:'./ced.onnx'}});
  t.after(()=>e.dispose());
  assert.match(String(worker.url),/ced-tiny\.js$/);
  assert.equal(messages[0].type,'init');
  assert.match(messages[0].modelUrl,/ced\.onnx$/);
  e.pushPcm16k('a',tone,1000);
  const first=messages[1];
  assert.deepEqual(first.pcm,tone);
  assert.equal(first.timestampMs,1000);
  assert.equal(first.peerId,'a');
  const events={snicker:1,laughter:1,sigh:0,throatClear:0};
  worker.onmessage({data:{...first,events}});
  e.pushPcm16k('a',tone.subarray(0,320),1020);
  assert.ok(e.getSnapshot().peers[0].prosody.forcedLaughScore>.9);
  e.pushPcm16k('a',tone.subarray(320),2000);
  e.pushPcm16k('a',tone,3000);
  assert.equal(messages.length,3);
  e.unregisterPeer('a');
  e.registerPeer({peerId:'a',role:'remote'});
  // Reuse the same peer ID and stream clock. Only the request ID distinguishes
  // the previous registration's response from the new one.
  e.pushPcm16k('a',tone,2000);
  assert.notEqual(messages[3].requestId,messages[2].requestId);
  worker.onmessage({data:{...messages[2],events}});
  e.pushPcm16k('a',tone.subarray(0,320),2020);
  assert.equal(e.getSnapshot().peers[0].prosody.forcedLaughScore,0);
  e.dispose();
  assert.ok(worker.closed);
});

test('a blocked custom CED worker leaves WASM audio processing available',async t=>{
  let requested;
  globals(t,{Worker:class {
    constructor(url){ requested=url; throw new Error('blocked'); }
  }});
  const e=await setup({paralinguistics:{enableCedTinyWorker:true,cedTinyWorkerUrl:'custom.js'}});
  t.after(()=>e.dispose());
  assert.equal(requested,'custom.js');
  e.pushPcm16k('a',tone,1000);
  assert.ok(e.getSnapshot().peers[0].calibration.voicedDurationMs>0);
});

test('silent registered peers do not block room calibration or reset mood',async()=>{
  const e=await setup({calibration:{targetVoicedMs:400}});
  e.registerPeer({peerId:'lurker1',role:'remote'});
  e.registerPeer({peerId:'lurker2',role:'remote'});
  e.registerPeer({peerId:'lurker3',role:'remote'});
  const silence=new Float32Array(320);
  for(let i=0;i<5;i++) e.pushPcm16k('lurker1',silence,20*(i+1));
  assert.equal(e.getSnapshot().roomCalibration.status,'uncalibrated');
  assert.equal(e.getSnapshot().roomCalibration.allCalibrated,false);

  // 'a' speaks 25 x 20ms = 500ms (>= 400ms target) while 3 other registered peers stay silent.
  for(let i=0;i<25;i++) e.pushPcm16k('a',tone.subarray(i*320,(i+1)*320),100+20*(i+1));
  const calibrated=e.getSnapshot(600);
  assert.equal(calibrated.roomCalibration.progress,1);
  assert.equal(calibrated.roomCalibration.status,'calibrated');
  assert.equal(calibrated.roomCalibration.allCalibrated,true);
  assert.notEqual(calibrated.atmosphere.moodLabel,'calibrating');

  // When lurker1 starts speaking briefly (5 x 20ms = 100ms), room mood must not reset to calibrating.
  for(let i=0;i<5;i++) e.pushPcm16k('lurker1',tone.subarray(i*320,(i+1)*320),600+20*(i+1));
  const joined=e.getSnapshot(700);
  assert.notEqual(joined.atmosphere.moodLabel,'calibrating');
  assert.equal(joined.roomCalibration.allCalibrated,false);
  assert.ok(joined.roomCalibration.progress>0.5 && joined.roomCalibration.progress<1);
  e.dispose();
});
