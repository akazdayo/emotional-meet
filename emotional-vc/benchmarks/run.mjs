import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, platform, arch, release } from 'node:os';
import { gzipSync } from 'node:zlib';
import { scenarios } from './scenarios.mjs';
import { markdown } from './report.mjs';

const path = 'target/wasm32-unknown-unknown/release/atmosphere_core.wasm';
const bytes = readFileSync(path);
const {source: model, sha256: weightsSha256} = JSON.parse(readFileSync('crates/atmosphere-core/model/manifest.json'));
const weights = readFileSync('crates/atmosphere-core/model/weights.bin');
assert.equal(createHash('sha256').update(weights).digest('hex'), weightsSha256);
assert(bytes.includes(weights), 'Rebuild the WASM to match model/weights.bin');
const measuredSeconds = 100;
const warmupSeconds = 5;

function percentiles(values) {
  assert(values.length && values.every(Number.isFinite));
  values.sort((a, b) => a - b);
  const p = n => values[Math.ceil(values.length * n / 100) - 1];
  return { n: values.length, p50: p(50), p95: p(95), p99: p(99), max: p(100) };
}

async function timing(peers) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const wasm = instance.exports;
  wasm.configure(2500, 8000, 120000, 9, 2500, 8000, .18);
  const signals = Array.from({length: peers}, (_, i) => {
    wasm.register_peer(i);
    return Array.from({length: 50}, (_, f) => Float32Array.from({length: 320}, (_, j) => {
      const theta = (f*320+j) * 2*Math.PI*(110+i*17)/16000;
      return .15*Math.sin(theta) + .045*Math.sin(2*theta);
    }));
  });
  const ptr = wasm.pcm_ptr();
  let pcm = new Float32Array(wasm.memory.buffer, ptr, 320);
  const frames = [], windows = [], ticks = [];
  let start, cpuStart;
  for (let t = 0; t < 50 * (warmupSeconds + measuredSeconds); t++) {
    const timestamp = (t+1) * 20;
    if (t === 50 * warmupSeconds) {
      cpuStart = process.cpuUsage();
      start = performance.now();
    }
    const tickStart = performance.now();
    for (let i = 0; i < peers; i++) {
      if (pcm.buffer !== wasm.memory.buffer) pcm = new Float32Array(wasm.memory.buffer, ptr, 320);
      pcm.set(signals[i][t%50]);
      const before = performance.now();
      const due = wasm.push(i, 320, timestamp);
      const after = performance.now();
      if (start !== undefined) frames.push((after-before)*1000);
      if (due) {
        const begin = performance.now();
        wasm.infer(i);
        const end = performance.now();
        if (start !== undefined) windows.push(end-begin);
      }
    }
    wasm.snapshot(timestamp);
    if (start !== undefined) ticks.push(performance.now()-tickStart);
  }
  const elapsedMs = performance.now()-start;
  const cpu = process.cpuUsage(cpuStart);
  assert.equal(windows.length, peers*measuredSeconds);
  const rtf = elapsedMs / (measuredSeconds*1000);
  return {
    peers, frameUs: percentiles(frames), inferenceMs: percentiles(windows),
    roomTickMs: percentiles(ticks), ticksOver20ms: ticks.filter(x => x>20).length,
    elapsedMs, rtf, realtimeCpuEquivalentPct: rtf * 100,
    processCpuPct: (cpu.user + cpu.system)/(measuredSeconds*10000)
  };
}

const results = {
  environment: { node: process.version, v8: process.versions.v8, os: [platform(),release(),arch()].join(' '), cpu: cpus()[0].model },
  wasm: { path, model, weightsSha256, rawBytes: bytes.length, gzipBytes: gzipSync(bytes,{level:9}).length,
    sha256: createHash('sha256').update(bytes).digest('hex') },
  warmupSeconds, measuredSeconds,
  ...await scenarios(bytes),
  timings: []
};
console.log(results.checks);
for (const count of [1,3,5,8]) {
  const measurements = await timing(count);
  results.timings.push(measurements);
  console.log(count, measurements);
}
writeFileSync('benchmarks/results.json', JSON.stringify(results, null, 2)+'\n');
writeFileSync('BENCHMARK.md', markdown(results));
assert(Object.values(results.checks).every(Boolean), 'Scenario check failed, see BENCHMARK.md');
