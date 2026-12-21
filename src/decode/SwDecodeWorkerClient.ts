/*
 * Main-thread client wrapping the inline dedicated SW decode Web Worker.
 * Each SoftwareVideoDecoder / SoftwareAudioDecoder owns its own instance so
 * video decode, audio decode, and main-thread demux/WebGL2/UI run in parallel
 * across CPU cores with zero COOP/COEP headers.
 */

// @ts-ignore - Vite inline worker import
import SwDecodeWorker from "./sw-decode.worker.ts?worker&inline";
import {
  getResolvedWasmUrl,
  getSharedCompiledWasmModule,
} from "../wasm/FFmpegLoader";
import { Logger } from "../utils/Logger";

const TAG = "SwDecodeWorkerClient";

import type { PlanarYuvFormat } from "./PlanarYuvFrame";

export type SwWorkerMessage =
  | { type: "inited"; id: number; ok: boolean }
  | { type: "opened"; id: number; ok: boolean; code: number }
  | { type: "drained"; id: number }
  | { type: "videoFrame"; gen: number; frame: VideoFrame }
  | {
      type: "videoYUV";
      gen: number;
      format: PlanarYuvFormat;
      buffer: ArrayBuffer;
      width: number;
      height: number;
      timestamp: number;
      colorSpace: number;
      colorRange: number;
      colorPrimaries: number;
      colorTransfer: number;
    }
  | {
      type: "videoRGBA";
      gen: number;
      buffer: ArrayBuffer;
      width: number;
      height: number;
      timestamp: number;
    }
  | { type: "videoDone"; gen: number }
  | {
      type: "audioPCM";
      gen: number;
      planes: ArrayBuffer[];
      numberOfFrames: number;
      numberOfChannels: number;
      sampleRate: number;
      timestamp: number;
    }
  | { type: "audioBroken"; gen: number; code: number }
  | { type: "error"; message: string };

export class SwDecodeWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, (msg: SwWorkerMessage) => void>();
  private terminated = false;
  onMessage: ((msg: SwWorkerMessage) => void) | null = null;

  private constructor(worker: Worker) {
    this.worker = worker;
    this.worker.onmessage = (ev: MessageEvent<SwWorkerMessage>) => {
      const msg = ev.data;
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "inited" || msg.type === "opened" || msg.type === "drained") {
        const resolver = this.pending.get(msg.id);
        if (resolver) {
          this.pending.delete(msg.id);
          resolver(msg);
          return;
        }
      }
      this.onMessage?.(msg);
    };
    this.worker.onerror = (ev) => {
      const message = ev.message || "worker error";
      Logger.warn(TAG, `Worker error: ${message}`);
      const errMsg: SwWorkerMessage = { type: "error", message };
      for (const [, resolve] of this.pending) {
        resolve(errMsg);
      }
      this.pending.clear();
      this.onMessage?.(errMsg);
    };
  }

  static async create(): Promise<SwDecodeWorkerClient | null> {
    if (typeof Worker === "undefined") return null;

    const wasmModule = await getSharedCompiledWasmModule();
    const wasmUrl = getResolvedWasmUrl();
    if (!wasmModule && !wasmUrl) {
      return null;
    }

    let worker: Worker;
    try {
      worker = new SwDecodeWorker() as Worker;
    } catch (e) {
      Logger.warn(TAG, `Failed to spawn inline SW decode worker: ${e}`);
      return null;
    }

    const client = new SwDecodeWorkerClient(worker);
    const id = client.nextId++;
    const initResp = await new Promise<SwWorkerMessage | null>((resolve) => {
      const timer = setTimeout(() => {
        client.pending.delete(id);
        resolve(null);
      }, 10_000);
      client.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      try {
        // WebAssembly.Module is structured-cloneable (must NOT be in transfer list).
        client.worker.postMessage({ type: "init", id, wasmModule, wasmUrl });
      } catch (e) {
        clearTimeout(timer);
        client.pending.delete(id);
        Logger.warn(TAG, `Worker init postMessage failed: ${e}`);
        resolve(null);
      }
    });

    if (!initResp || initResp.type !== "inited" || !initResp.ok) {
      client.terminate();
      return null;
    }
    return client;
  }

  async openVideo(opts: {
    gen: number;
    codecId: number;
    width: number;
    height: number;
    extradata?: Uint8Array | null;
    targetFps: number;
    threadCount?: number;
    preferYuv?: boolean;
  }): Promise<boolean> {
    if (this.terminated) return false;
    const id = this.nextId++;
    const extraCopy = opts.extradata ? opts.extradata.slice().buffer : null;
    const transfer: Transferable[] = extraCopy ? [extraCopy] : [];
    const resp = await this.sendRequest(
      {
        type: "openVideo",
        id,
        gen: opts.gen,
        codecId: opts.codecId,
        width: opts.width,
        height: opts.height,
        extradata: extraCopy,
        targetFps: opts.targetFps,
        threadCount: opts.threadCount ?? 1,
        preferYuv: opts.preferYuv ?? true,
      },
      id,
      transfer,
    );
    return !!(resp && resp.type === "opened" && resp.ok);
  }

  async openAudio(opts: {
    gen: number;
    codecId: number;
    sampleRate: number;
    channels: number;
    extradata?: Uint8Array | null;
    downmix: boolean;
    failFast: boolean;
  }): Promise<boolean> {
    if (this.terminated) return false;
    const id = this.nextId++;
    const extraCopy = opts.extradata ? opts.extradata.slice().buffer : null;
    const transfer: Transferable[] = extraCopy ? [extraCopy] : [];
    const resp = await this.sendRequest(
      {
        type: "openAudio",
        id,
        gen: opts.gen,
        codecId: opts.codecId,
        sampleRate: opts.sampleRate,
        channels: opts.channels,
        extradata: extraCopy,
        downmix: opts.downmix,
        failFast: opts.failFast,
      },
      id,
      transfer,
    );
    return !!(resp && resp.type === "opened" && resp.ok);
  }

  private sendRequest(
    payload: unknown,
    id: number,
    transfer: Transferable[],
  ): Promise<SwWorkerMessage | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, 10_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      try {
        this.worker.postMessage(payload, transfer);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(null);
      }
    });
  }

  async drain(gen: number): Promise<void> {
    if (this.terminated) return;
    const id = this.nextId++;
    await this.sendRequest({ type: "drain", id, gen }, id, []);
  }

  post(msg: unknown, transfer?: Transferable[]): void {
    if (this.terminated) return;
    if (transfer && transfer.length > 0) {
      this.worker.postMessage(msg, transfer);
    } else {
      this.worker.postMessage(msg);
    }
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    for (const [, resolve] of this.pending) {
      resolve({ type: "error", message: "terminated" });
    }
    this.pending.clear();
    this.worker.terminate();
  }
}
