/*
 * Dedicated Web Worker for demuxer-free software video/audio decode.
 *
 * Imports the external-WASM Emscripten glue (dist/wasm/external/movi.js) so
 * Vite never double-embeds the 10MB WASM blob into the JS bundle. The main
 * thread transfers the compiled WebAssembly.Module (or falls back to wasmUrl)
 * so startup requires zero extra network fetches and zero COOP/COEP headers.
 */

// @ts-ignore - Emscripten-generated module has no .d.ts
import createMoviModule from "../../dist/wasm/external/movi.js";

type SwWasmModule = {
  HEAPU8: Uint8Array;
  _malloc: (size: number) => number;
  _free: (ptr: number) => void;
  _movi_sw_create: () => number;
  _movi_sw_destroy: (ctx: number) => void;
  _movi_sw_open_video: (
    ctx: number,
    codecId: number,
    width: number,
    height: number,
    extradata: number,
    extradataSize: number,
    threadCount: number,
  ) => number;
  _movi_sw_open_audio: (
    ctx: number,
    codecId: number,
    sampleRate: number,
    channels: number,
    extradata: number,
    extradataSize: number,
    downmix: number,
  ) => number;
  _movi_sw_set_downmix: (ctx: number, enable: number) => void;
  _movi_sw_set_skip_frame: (ctx: number, skipVal: number) => void;
  _movi_sw_flush: (ctx: number) => void;
  _movi_sw_send_video: (
    ctx: number,
    data: number,
    size: number,
    ptsSec: number,
    dtsSec: number,
    keyframe: number,
  ) => number;
  _movi_sw_receive_video_rgba: (
    ctx: number,
    maxWidth: number,
    minPtsSec: number,
  ) => number;
  _movi_sw_receive_video_frame?: (ctx: number, minPtsSec: number) => number;
  _movi_sw_pack_video_yuv?: (ctx: number) => number;
  _movi_sw_convert_current_rgba?: (ctx: number, maxWidth: number) => number;
  _movi_sw_video_pix_fmt?: (ctx: number) => number;
  _movi_sw_video_yuv_ptr?: (ctx: number) => number;
  _movi_sw_video_yuv_size?: (ctx: number) => number;
  _movi_sw_video_color_space?: (ctx: number) => number;
  _movi_sw_video_color_range?: (ctx: number) => number;
  _movi_sw_video_color_primaries?: (ctx: number) => number;
  _movi_sw_video_color_trc?: (ctx: number) => number;
  _movi_sw_video_rgba_ptr: (ctx: number) => number;
  _movi_sw_video_rgba_size: (ctx: number) => number;
  _movi_sw_video_width: (ctx: number) => number;
  _movi_sw_video_height: (ctx: number) => number;
  _movi_sw_video_pts_sec: (ctx: number) => number;
  _movi_sw_decode_audio_batch: (
    ctx: number,
    blob: number,
    blobLen: number,
    sizes: number,
    ptss: number,
    count: number,
  ) => number;
  _movi_sw_audio_samples: (ctx: number) => number;
  _movi_sw_audio_channels: (ctx: number) => number;
  _movi_sw_audio_sample_rate: (ctx: number) => number;
  _movi_sw_audio_pts_sec: (ctx: number) => number;
  _movi_sw_audio_plane: (ctx: number, ch: number) => number;
};

const ctxWorker = self as unknown as {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
};

let mod: SwWasmModule | null = null;
let swCtx = 0;
let currentGen = 0;
let targetFps = 0;
let lastVideoPtsUs = -1;
let preferYuv = true;
let audioFailures = 0;
let audioFailFast = false;
let audioBroken = false;
const MAX_AUDIO_FAILURES = 50;

// Reusable scratch allocations to avoid per-packet malloc/free churn.
let scratchBuf = 0;
let scratchCap = 0;

function ensureScratch(size: number): number {
  if (!mod || size <= 0) return 0;
  if (scratchBuf && scratchCap >= size) return scratchBuf;
  if (scratchBuf) mod._free(scratchBuf);
  const next = Math.max(size, 256 * 1024);
  scratchBuf = mod._malloc(next);
  scratchCap = scratchBuf ? next : 0;
  return scratchBuf;
}

function writeExtradata(data?: ArrayBuffer | null): { ptr: number; len: number } {
  if (!mod || !data || data.byteLength === 0) return { ptr: 0, len: 0 };
  const ptr = mod._malloc(data.byteLength);
  if (!ptr) return { ptr: 0, len: 0 };
  mod.HEAPU8.set(new Uint8Array(data), ptr);
  return { ptr, len: data.byteLength };
}

function post(msg: unknown, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    ctxWorker.postMessage(msg, transfer);
  } else {
    ctxWorker.postMessage(msg);
  }
}

async function initModule(wasmModule?: WebAssembly.Module | null, wasmUrl?: string | null): Promise<boolean> {
  if (mod && swCtx) return true;
  const opts: Record<string, unknown> = {
    print: () => {},
    printErr: () => {},
  };
  let loaded: SwWasmModule;
  if (wasmModule) {
    let rejectInst: ((err: unknown) => void) | null = null;
    const instFailed = new Promise<never>((_resolve, reject) => {
      rejectInst = reject;
    });
    opts.instantiateWasm = (
      imports: WebAssembly.Imports,
      success: (inst: WebAssembly.Instance) => void,
    ) => {
      WebAssembly.instantiate(wasmModule, imports).then(
        (instance) => success(instance),
        (err) => {
          post({ type: "error", message: `Worker instantiateWasm failed: ${err}` });
          rejectInst?.(err);
        },
      );
    };
    try {
      loaded = (await Promise.race([
        createMoviModule(opts),
        instFailed,
      ])) as SwWasmModule;
    } catch {
      return false;
    }
  } else if (wasmUrl) {
    opts.locateFile = (path: string) => (path.endsWith(".wasm") ? wasmUrl : path);
    loaded = (await createMoviModule(opts)) as SwWasmModule;
  } else {
    return false;
  }
  if (typeof loaded._movi_sw_create !== "function") {
    return false;
  }
  const handle = loaded._movi_sw_create();
  if (!handle) return false;
  mod = loaded;
  swCtx = handle;
  return true;
}

function emitCurrentRgbaFrame(
  gen: number,
  ptsUs: number,
  canUseVideoFrame: boolean,
): void {
  if (!mod || !swCtx) return;
  const w = mod._movi_sw_video_width(swCtx);
  const h = mod._movi_sw_video_height(swCtx);
  const rgbaPtr = mod._movi_sw_video_rgba_ptr(swCtx);
  const rgbaSize = mod._movi_sw_video_rgba_size(swCtx);
  if (!rgbaPtr || rgbaSize <= 0 || w <= 0 || h <= 0) return;

  const rgbaView = mod.HEAPU8.subarray(rgbaPtr, rgbaPtr + rgbaSize);
  if (canUseVideoFrame) {
    try {
      const frame = new VideoFrame(rgbaView, {
        format: "RGBA",
        codedWidth: w,
        codedHeight: h,
        timestamp: ptsUs,
      });
      post({ type: "videoFrame", gen, frame }, [frame]);
      return;
    } catch {
      // Fall through to transferable RGBA copy if worker VideoFrame fails.
    }
  }
  const copy = rgbaView.slice();
  post(
    {
      type: "videoRGBA",
      gen,
      buffer: copy.buffer,
      width: w,
      height: h,
      timestamp: ptsUs,
    },
    [copy.buffer],
  );
}

function drainReceivedVideoFrames(
  gen: number,
  fallbackPtsSec: number,
  maxWidth: number,
): void {
  if (!mod || !swCtx) return;
  const canUseVideoFrame = typeof VideoFrame !== "undefined";
  const cap = maxWidth > 0 ? maxWidth : 1920;
  const useYuvApi =
    preferYuv &&
    typeof mod._movi_sw_receive_video_frame === "function" &&
    typeof mod._movi_sw_pack_video_yuv === "function" &&
    typeof mod._movi_sw_convert_current_rgba === "function" &&
    typeof mod._movi_sw_video_pix_fmt === "function" &&
    typeof mod._movi_sw_video_yuv_ptr === "function";

  while (gen === currentGen) {
    let minPtsSec = -1;
    if (fallbackPtsSec >= 0 && targetFps > 0 && lastVideoPtsUs >= 0) {
      const intervalUs = 1_000_000 / targetFps;
      minPtsSec = (lastVideoPtsUs + intervalUs * 0.9) / 1_000_000;
    }

    if (useYuvApi) {
      const ret = mod._movi_sw_receive_video_frame!(swCtx, minPtsSec);
      if (ret === 2) {
        // Decoded but intentionally skipped before YUV pack / sws_scale.
        continue;
      }
      if (ret !== 0) break;

      const ptsSec = mod._movi_sw_video_pts_sec(swCtx);
      const ptsUs =
        ptsSec >= 0
          ? ptsSec * 1_000_000
          : fallbackPtsSec >= 0
            ? fallbackPtsSec * 1_000_000
            : 0;
      lastVideoPtsUs = ptsUs;

      const pixFmt = mod._movi_sw_video_pix_fmt!(swCtx);
      if (pixFmt === 1 || pixFmt === 2) {
        const totalBytes = mod._movi_sw_pack_video_yuv!(swCtx);
        if (totalBytes > 0) {
          const yuvPtr = mod._movi_sw_video_yuv_ptr!(swCtx);
          const w = mod._movi_sw_video_width(swCtx);
          const h = mod._movi_sw_video_height(swCtx);
          if (yuvPtr && w > 0 && h > 0) {
            const colorSpace = mod._movi_sw_video_color_space?.(swCtx) ?? 0;
            const colorRange = mod._movi_sw_video_color_range?.(swCtx) ?? 0;
            const colorPrimaries = mod._movi_sw_video_color_primaries?.(swCtx) ?? 0;
            const colorTransfer = mod._movi_sw_video_color_trc?.(swCtx) ?? 0;
            // Re-read HEAPU8 after pack in case ALLOW_MEMORY_GROWTH moved memory.
            const copy = mod.HEAPU8.slice(yuvPtr, yuvPtr + totalBytes);
            post(
              {
                type: "videoYUV",
                gen,
                format: pixFmt === 2 ? "yuv420p10le" : "yuv420p",
                buffer: copy.buffer,
                width: w,
                height: h,
                timestamp: ptsUs,
                colorSpace,
                colorRange,
                colorPrimaries,
                colorTransfer,
              },
              [copy.buffer],
            );
            continue;
          }
        }
      }

      const convRet = mod._movi_sw_convert_current_rgba!(swCtx, cap);
      if (convRet === 0) {
        emitCurrentRgbaFrame(gen, ptsUs, canUseVideoFrame);
      }
      continue;
    }

    const ret = mod._movi_sw_receive_video_rgba(swCtx, cap, minPtsSec);
    if (ret === 2) {
      // Decoded but intentionally skipped before sws_scale for targetFps.
      continue;
    }
    if (ret !== 0) break;

    const ptsSec = mod._movi_sw_video_pts_sec(swCtx);
    const ptsUs =
      ptsSec >= 0
        ? ptsSec * 1_000_000
        : fallbackPtsSec >= 0
          ? fallbackPtsSec * 1_000_000
          : 0;
    lastVideoPtsUs = ptsUs;
    emitCurrentRgbaFrame(gen, ptsUs, canUseVideoFrame);
  }
}

function handleDecodeVideo(msg: {
  gen: number;
  data: ArrayBuffer;
  pts: number;
  dts: number;
  keyframe: boolean;
  maxWidth: number;
}): void {
  if (!mod || !swCtx || msg.gen !== currentGen) {
    post({ type: "videoDone", gen: msg.gen });
    return;
  }
  const bytes = new Uint8Array(msg.data);
  const ptr = ensureScratch(bytes.byteLength);
  if (!ptr) {
    post({ type: "videoDone", gen: msg.gen });
    return;
  }
  mod.HEAPU8.set(bytes, ptr);

  const sendRet = mod._movi_sw_send_video(
    swCtx,
    ptr,
    bytes.byteLength,
    msg.pts,
    msg.dts,
    msg.keyframe ? 1 : 0,
  );
  if (sendRet < 0) {
    post({ type: "videoDone", gen: msg.gen });
    return;
  }

  drainReceivedVideoFrames(msg.gen, msg.pts, msg.maxWidth);
  post({ type: "videoDone", gen: msg.gen });
}

function handleDecodeAudioBatch(msg: {
  gen: number;
  blob: ArrayBuffer;
  sizes: ArrayBuffer;
  ptss: ArrayBuffer;
  count: number;
}): void {
  if (!mod || !swCtx || audioBroken || msg.gen !== currentGen || msg.count <= 0) {
    return;
  }
  const blobLen = msg.blob.byteLength;
  const sizesLen = msg.sizes.byteLength;
  const ptssLen = msg.ptss.byteLength;

  const blobPtr = mod._malloc(blobLen);
  const sizesPtr = mod._malloc(sizesLen);
  const ptssPtr = mod._malloc(ptssLen);
  if (!blobPtr || !sizesPtr || !ptssPtr) {
    if (blobPtr) mod._free(blobPtr);
    if (sizesPtr) mod._free(sizesPtr);
    if (ptssPtr) mod._free(ptssPtr);
    return;
  }

  try {
    mod.HEAPU8.set(new Uint8Array(msg.blob), blobPtr);
    mod.HEAPU8.set(new Uint8Array(msg.sizes), sizesPtr);
    mod.HEAPU8.set(new Uint8Array(msg.ptss), ptssPtr);

    const consumed = mod._movi_sw_decode_audio_batch(
      swCtx,
      blobPtr,
      blobLen,
      sizesPtr,
      ptssPtr,
      msg.count,
    );
    if (consumed < 0) {
      audioFailures++;
      const limit = audioFailFast ? 1 : MAX_AUDIO_FAILURES;
      if (audioFailures >= limit) {
        audioBroken = true;
        post({ type: "audioBroken", gen: msg.gen, code: consumed });
      }
      return;
    }
    audioFailures = 0;

    const samples = mod._movi_sw_audio_samples(swCtx);
    if (samples <= 0) return;

    const channels = mod._movi_sw_audio_channels(swCtx);
    const sampleRate = mod._movi_sw_audio_sample_rate(swCtx);
    const ptsSec = mod._movi_sw_audio_pts_sec(swCtx);
    // Read HEAPU8 after decode in case ALLOW_MEMORY_GROWTH replaced the buffer.
    const heap = mod.HEAPU8;
    const buffers: ArrayBuffer[] = new Array(channels);
    for (let ch = 0; ch < channels; ch++) {
      const ptr = mod._movi_sw_audio_plane(swCtx, ch);
      if (!ptr) return;
      const view = new Float32Array(heap.buffer, ptr, samples);
      const copy = new Float32Array(view);
      buffers[ch] = copy.buffer;
    }
    post(
      {
        type: "audioPCM",
        gen: msg.gen,
        planes: buffers,
        numberOfFrames: samples,
        numberOfChannels: channels,
        sampleRate,
        timestamp: ptsSec * 1_000_000,
      },
      buffers,
    );
  } finally {
    mod._free(blobPtr);
    mod._free(sizesPtr);
    mod._free(ptssPtr);
  }
}

ctxWorker.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg.type !== "string") return;

  try {
    switch (msg.type) {
      case "init": {
        const ok = await initModule(msg.wasmModule, msg.wasmUrl);
        post({ type: "inited", id: msg.id, ok });
        break;
      }
      case "openVideo": {
        if (!mod || !swCtx) {
          post({ type: "opened", id: msg.id, ok: false, code: -1 });
          return;
        }
        currentGen = msg.gen ?? 0;
        targetFps = msg.targetFps ?? 0;
        lastVideoPtsUs = -1;
        preferYuv = msg.preferYuv !== false;
        const extra = writeExtradata(msg.extradata);
        try {
          const ret = mod._movi_sw_open_video(
            swCtx,
            msg.codecId,
            msg.width,
            msg.height,
            extra.ptr,
            extra.len,
            msg.threadCount ?? 1,
          );
          post({ type: "opened", id: msg.id, ok: ret >= 0, code: ret });
        } finally {
          if (extra.ptr) mod._free(extra.ptr);
        }
        break;
      }
      case "openAudio": {
        if (!mod || !swCtx) {
          post({ type: "opened", id: msg.id, ok: false, code: -1 });
          return;
        }
        currentGen = msg.gen ?? 0;
        audioFailures = 0;
        audioBroken = false;
        audioFailFast = !!msg.failFast;
        const extra = writeExtradata(msg.extradata);
        try {
          const ret = mod._movi_sw_open_audio(
            swCtx,
            msg.codecId,
            msg.sampleRate,
            msg.channels,
            extra.ptr,
            extra.len,
            msg.downmix ? 1 : 0,
          );
          post({ type: "opened", id: msg.id, ok: ret >= 0, code: ret });
        } finally {
          if (extra.ptr) mod._free(extra.ptr);
        }
        break;
      }
      case "decodeVideo": {
        handleDecodeVideo(msg);
        break;
      }
      case "decodeAudioBatch": {
        handleDecodeAudioBatch(msg);
        break;
      }
      case "setDownmix": {
        if (mod && swCtx) mod._movi_sw_set_downmix(swCtx, msg.downmix ? 1 : 0);
        break;
      }
      case "setFailFast": {
        audioFailFast = !!msg.failFast;
        break;
      }
      case "setSkipFrame": {
        if (mod && swCtx) mod._movi_sw_set_skip_frame(swCtx, msg.skipVal | 0);
        break;
      }
      case "setPreferYuv": {
        preferYuv = !!msg.preferYuv;
        break;
      }
      case "drain": {
        if (mod && swCtx && msg.gen === currentGen) {
          mod._movi_sw_send_video(swCtx, 0, 0, -1, -1, 0);
          drainReceivedVideoFrames(msg.gen, -1, 1920);
          mod._movi_sw_flush(swCtx);
          lastVideoPtsUs = -1;
        }
        post({ type: "drained", id: msg.id });
        break;
      }
      case "flush": {
        currentGen = msg.gen ?? currentGen + 1;
        lastVideoPtsUs = -1;
        audioFailures = 0;
        audioBroken = false;
        if (mod && swCtx) mod._movi_sw_flush(swCtx);
        break;
      }
      case "close": {
        if (mod) {
          if (scratchBuf) {
            mod._free(scratchBuf);
            scratchBuf = 0;
            scratchCap = 0;
          }
          if (swCtx) {
            mod._movi_sw_destroy(swCtx);
            swCtx = 0;
          }
        }
        mod = null;
        break;
      }
    }
  } catch (err) {
    post({ type: "error", message: String(err) });
  }
};
