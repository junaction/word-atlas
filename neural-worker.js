/* OrbitLex speech runs entirely in this dedicated worker. Only static assets
   are fetched. Text and token sequences stay on the device. */
'use strict';

const base = new URL('./', self.location.href);
const minimumBytes = 90000000, styleBytes = 522240;
const cacheName = 'orbit-voice-v2-' + base.pathname;
const chunkCount = 5;
let engine, pending, busy = false, latest = 0, downloading = false;

function notify(message) {
  if (latest) self.postMessage({ id:latest, status:message });
}

// Cache each completed shard independently. A failed download should not force
// someone on mobile data to download earlier shards a second time.
async function readAsset(cache, name, expected) {
  const url = new URL(name, base).href;
  const valid = bytes => bytes.byteLength > 0 && (!expected || bytes.byteLength === expected);
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) {
        const bytes = await hit.arrayBuffer();
        if (valid(bytes)) return bytes;
        await cache.delete(url);
      }
    } catch (_) { /* Private browsing may restrict Cache Storage. */ }
  }
  if (!downloading) notify('首次加载英语语音，共约 104 MB，请稍候…');
  downloading = true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 120000);
  try {
    const response = await fetch(url, { signal:abort.signal, credentials:'same-origin' });
    if (!response.ok || /text\/html/i.test(response.headers.get('Content-Type') || '')) {
      throw new Error('asset');
    }
    const bytes = await response.arrayBuffer();
    if (!valid(bytes)) throw new Error('size');
    if (cache) {
      try {
        await cache.put(url, new Response(bytes, {headers:{'Content-Type':'application/octet-stream'}}));
      } catch (_) { /* A full cache must not prevent online playback. */ }
    }
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

async function loadEngine() {
  if (!self.WebAssembly || !self.BigInt64Array) throw new Error('runtime');
  importScripts(new URL('ort.wasm.min.js', base).href);
  ort.env.logLevel = 'error';
  ort.env.wasm.numThreads = 1; // Works without cross-origin isolation on Pages.
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = base.href;
  const cache = await Promise.resolve().then(() => caches.open(cacheName)).catch(() => null);
  const style = new Float32Array(await readAsset(cache, 'en-US.bin', styleBytes));
  // Limit temporary memory on phones to one download plus the assembled model.
  let model;
  let offset = 0;
  for (let i = 0; i < chunkCount; i++) {
    const data = await readAsset(cache, 'orbit.' + i + '.bin');
    if (!model) model = new Uint8Array(Math.max(minimumBytes, data.byteLength * chunkCount));
    if (offset + data.byteLength > model.byteLength) {
      const grown = new Uint8Array(offset + data.byteLength);
      grown.set(model.subarray(0, offset));
      model = grown;
    }
    model.set(new Uint8Array(data), offset);
    offset += data.byteLength;
    if (downloading) notify('正在加载英语语音 ' + (i + 1) + '/' + chunkCount);
  }
  if (offset <= minimumBytes) {
    if (cache) await caches.delete(cacheName).catch(() => {});
    throw new Error('size');
  }
  notify('正在启动本地语音引擎…');
  let session;
  try {
    session = await ort.InferenceSession.create(model.subarray(0, offset), {
      executionProviders:['wasm'], executionMode:'sequential',
      enableMemPattern:false, logSeverityLevel:3
    });
  } catch (e) {
    // A partially replaced deployment can otherwise leave a broken cached model.
    if (cache) await caches.delete(cacheName).catch(() => {});
    throw new Error('runtime');
  }
  return { session, style };
}

function renderSamples(raw, frames, clipIndex) {
  const cut = clipIndex ? Math.max(0, Number(frames[clipIndex]) - 6) * 600 : 0;
  if (!Number.isInteger(cut) || cut < 0 || cut >= raw.length) {
    throw new Error('alignment');
  }
  let peak = 0;
  for (let i = cut; i < raw.length; i++) peak = Math.max(peak, Math.abs(raw[i]));
  if (!Number.isFinite(peak) || peak < 0.0001) throw new Error('silence');
  const threshold = peak * 0.003;
  let start = cut, end = raw.length;
  while (start < end && Math.abs(raw[start]) < threshold) start++;
  while (end > start && Math.abs(raw[end - 1]) < threshold) end--;
  start = Math.max(cut, start - 1300); // leave room for the onset
  end = Math.min(raw.length, end + 2400); // 100 ms
  const audio = new Float32Array(end - start + 1500);
  const gain = 0.8 / peak;
  for (let i = start; i < end; i++) {
    const fade = Math.min(1, (i - start) / 600, (end - i) / 260);
    audio[850 + i - start] = raw[i] * gain * fade;
  }
  return audio;
}

async function synthesize({session, style}, {tokens, clipIndex}) {
  const bytes = atob(tokens);
  const n = bytes.length;
  if (!n || n > 510 || !Number.isInteger(clipIndex) || clipIndex < 0 || clipIndex >= n) {
    throw new Error('tokens');
  }
  // Match Kokoro's unpadded length when selecting the 256-element style.
  const ids = new BigInt64Array(n + 2);
  for (let i = 0; i < n; i++) ids[i + 1] = BigInt(bytes.charCodeAt(i));
  const row = style.subarray(n * 256, (n + 1) * 256);
  const feeds = {
    input_ids:new ort.Tensor('int64', ids, [1, n + 2]),
    style:new ort.Tensor('float32', row, [1, 256]),
    speed:new ort.Tensor('float32', Float32Array.of(.93), [1])
  };
  const result = await session.run(feeds);
  try {
    return renderSamples(result[session.outputNames[0]].data, result.frames.data, clipIndex);
  } finally {
    for (const tensor of Object.values(result)) tensor.dispose();
  }
}

// A burst of taps keeps only the most recent request. Model loading is shared
// and must continue across cancellations so it never starts twice.
async function drain() {
  if (busy) return;
  busy = true;
  try {
    if (!engine) {
      try {
        engine = await loadEngine();
      } catch (e) {
        const message = e.message === 'runtime'
          ? '无法启动内置语音，请检查浏览器版本和可用内存'
          : '未能加载英语语音，请联网后重试';
        self.postMessage({ id:latest, error:message, fatal:true });
        pending = null;
        return;
      }
    }
    while (pending) {
      const task = pending;
      pending = null;
      try {
        const samples = await synthesize(engine, task);
        if (latest === task.id) self.postMessage({id:task.id, samples}, [samples.buffer]);
      } catch (_) {
        if (latest === task.id) self.postMessage({id:task.id, error:'这段文字暂时无法朗读，请重试'});
      }
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  } finally {
    busy = false;
  }
}

self.onmessage = ({data}) => {
  latest = data.id;
  pending = data.stop ? null : data;
  if (pending) void drain();
};
