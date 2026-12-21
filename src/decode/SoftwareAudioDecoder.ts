import { WasmBindings } from "../wasm/bindings";
import { AudioTrack } from "../types";
import { Logger } from "../utils/Logger";
import { SwDecodeWorkerClient } from "./SwDecodeWorkerClient";

const TAG = "SoftwareAudioDecoder";

/**
 * Browser-agnostic PCM frame. Avoids the WebCodecs AudioData constructor,
 * which Firefox on Android does not implement.
 */
export interface PCMFrame {
  planes: Float32Array[];
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
  timestamp: number; // micro-seconds, matches AudioData semantics
}

export class SoftwareAudioDecoder {
  private bindings: WasmBindings;
  private onData: ((frame: PCMFrame) => void) | null = null;
  private onError: ((error: Error) => void) | null = null;
  private onBroken: (() => void) | null = null;
  private isConfigured = false;
  private trackIndex = -1;
  // Default: downmix to stereo. AudioDecoder flips this off via
  // setDownmix(false) when the player has confirmed the output
  // device supports the source's full channel count.
  private _downmix = true;

  // Some files trigger a sendPacket failure on every audio packet —
  // typically a codec-mismatch (e.g. Atmos extensions inside EAC3) or a
  // genuine ENOMEM that won't recover. Without a circuit-breaker we
  // flood the console with hundreds of identical warnings per second
  // and, worse, keep poking the FFmpeg allocator until its shared heap
  // corrupts the demuxer. After this many consecutive failures we mute
  // the decoder for the rest of the session; video continues, audio
  // goes silent — a strictly better failure mode than a hard crash.
  private consecutiveFailures = 0;
  private isBroken = false;
  private static readonly MAX_CONSECUTIVE_FAILURES = 50;
  /**
   * The threshold in force, so a caller that already knows recovery is hopeless
   * can lower it to 1.
   *
   * Fifty is right when failures might be a passing corruption worth riding
   * out. It is a trap when the audio cannot decode AT ALL: nothing decodes, so
   * the player stalls, so it stops feeding packets — and the count never climbs
   * to fifty. Failure suppresses the very evidence that would declare it. An
   * encrypted source with no licence lands exactly there, and the visible
   * result is a player that buffers, nudges a seek, and repeats forever.
   */
  private maxConsecutiveFailures: number =
    SoftwareAudioDecoder.MAX_CONSECUTIVE_FAILURES;

  /** Declare broken on the first failure — see maxConsecutiveFailures. */
  setFailFast(on: boolean): void {
    this.maxConsecutiveFailures = on
      ? 1
      : SoftwareAudioDecoder.MAX_CONSECUTIVE_FAILURES;
    this.workerClient?.post({ type: "setFailFast", failFast: on });
  }

  // TrueHD/MLP and DTS decode to tiny frames — one access unit per packet, e.g.
  // 40 samples (~0.83ms) at 48kHz — ~1200 per second. The AudioRenderer
  // schedules one AudioBufferSourceNode per frame, and at that granularity
  // (especially when the AudioContext sample rate differs from the source, so
  // every buffer is resampled in isolation) the buffer boundaries click —
  // audible "pit-pit". AC-3/E-AC-3 avoid it with ~1536-sample (~32ms) frames.
  // Coalesce consecutive small frames into ~30ms buffers so every software
  // codec reaches the renderer at AC-3-like granularity. Dropped on flush/seek
  // (stale post-seek), so at most ~30ms is lost at a seek/EOF.
  private coalesceTarget = 0; // samples; derived from the frame sample rate
  // …and the ceiling in the other direction. See the split in enqueueFrame().
  private splitTarget = 0; // samples; derived from the frame sample rate
  private pending: PCMFrame[] = [];
  private pendingSamples = 0;
  private workerClient: SwDecodeWorkerClient | null = null;
  private generation = 0;
  private configToken = 0;

  constructor(bindings: WasmBindings) {
    this.bindings = bindings;
  }

  setDownmix(downmix: boolean): void {
    this._downmix = downmix;
    if (this.workerClient) {
      this.workerClient.post({ type: "setDownmix", downmix });
      return;
    }
    if (this.isConfigured) {
      this.bindings.enableAudioDownmix(downmix);
    }
  }

  setOnData(callback: (frame: PCMFrame) => void): void {
    this.onData = callback;
  }

  setOnError(callback: (error: Error) => void): void {
    this.onError = callback;
  }

  /**
   * Fires once when the failure circuit-breaker trips. Being broken is not
   * necessarily terminal — the packet stream can be misaligned rather than the
   * decoder being wrong (a mid-playback rendition swap, a demuxer replaced under
   * the pump) — and re-aligning the source recovers it, which is exactly what a
   * manual seek used to do by hand. Without this hook the player had no way to
   * know it had gone silent, so it stayed silent for the rest of the video.
   */
  setOnBroken(callback: () => void): void {
    this.onBroken = callback;
  }

  /** Whether the circuit-breaker has tripped (no packets are being decoded). */
  isDisabled(): boolean {
    return this.isBroken;
  }

  async configure(track: AudioTrack): Promise<boolean> {
    const token = ++this.configToken;
    this.destroyWorker();
    this.trackIndex = track.id;
    this.generation++;
    this.consecutiveFailures = 0;
    this.isBroken = false;
    this.pending = [];
    this.pendingSamples = 0;

    // Prefer a dedicated decode worker so SW audio decode stays off the main
    // thread without requiring COOP/COEP.
    const streamInfo = this.bindings.getStreamInfo(this.trackIndex);
    if (streamInfo && streamInfo.codecId > 0) {
      const client = await SwDecodeWorkerClient.create();
      if (token !== this.configToken) {
        client?.terminate();
        return false;
      }
      if (client) {
        client.onMessage = (msg) => {
          if (msg.type === "audioPCM") {
            if (msg.gen !== this.generation || !this.isConfigured || !this.onData) {
              return;
            }
            const planes = msg.planes.map((b) => new Float32Array(b));
            this.enqueueFrame({
              planes,
              numberOfFrames: msg.numberOfFrames,
              numberOfChannels: msg.numberOfChannels,
              sampleRate: msg.sampleRate,
              timestamp: msg.timestamp,
            });
          } else if (msg.type === "audioBroken") {
            if (msg.gen === this.generation && !this.isBroken) {
              this.isBroken = true;
              Logger.error(
                TAG,
                `Audio worker disabled after consecutive failures (last: ${msg.code}).`,
              );
              this.onBroken?.();
            }
          } else if (msg.type === "error") {
            Logger.warn(TAG, `SW audio worker error: ${msg.message}`);
          }
        };

        const extradata = this.bindings.getExtradata(this.trackIndex);
        const ok = await client.openAudio({
          gen: this.generation,
          codecId: streamInfo.codecId,
          sampleRate: streamInfo.sampleRate || track.sampleRate,
          channels: streamInfo.channels || track.channels,
          extradata,
          downmix: this._downmix,
          failFast: this.maxConsecutiveFailures === 1,
        });
        if (token !== this.configToken) {
          client.terminate();
          return false;
        }
        if (ok) {
          this.workerClient = client;
          this.isConfigured = true;
          Logger.info(
            TAG,
            `Configured off-thread SW audio worker for stream ${this.trackIndex}`,
          );
          return true;
        }
        client.terminate();
      }
    }

    // Enable decoder in WASM (main-thread fallback)
    const ret = this.bindings.enableDecoder(this.trackIndex);
    if (ret < 0) {
      Logger.error(
        TAG,
        `Failed to enable software decoder for stream ${this.trackIndex}: ${ret}`,
      );
      return false;
    }

    // Enable stereo downmixing by default — most users have stereo
    // output and FFmpeg's downmix is higher quality than Web Audio's
    // automatic one. setDownmix() below flips it off when the player
    // detects the device can actually drive >2 discrete channels.
    this.bindings.enableAudioDownmix(this._downmix);

    this.isConfigured = true;
    Logger.info(
      TAG,
      `Configured software decoder for stream ${this.trackIndex}`,
    );
    return true;
  }

  async flush(): Promise<void> {
    // Reset the WASM decoder (avcodec_flush_buffers) so it restarts cleanly on
    // the next major-sync after a seek/replay. Without this, TrueHD/DTS carry
    // stale state across the seek and reject every packet (sendPacket →
    // AVERROR_INVALIDDATA) until the next major-sync arrives — an audible buzz
    // on replay and after every seek. Also clear the failure circuit-breaker so
    // a fresh run isn't muted by pre-seek failures.
    this.generation++;
    if (this.workerClient) {
      this.workerClient.post({ type: "flush", gen: this.generation });
    } else if (this.isConfigured) {
      this.bindings.flushDecoder(this.trackIndex);
    }
    this.consecutiveFailures = 0;
    this.isBroken = false;
    this.pending = [];
    this.pendingSamples = 0;
  }

  reset(): void {
    this.generation++;
    this.consecutiveFailures = 0;
    this.pending = [];
    this.pendingSamples = 0;
  }

  close(): void {
    this.configToken++;
    this.isConfigured = false;
    this.pending = [];
    this.pendingSamples = 0;
    this.destroyWorker();
  }

  private destroyWorker(): void {
    if (this.workerClient) {
      this.workerClient.terminate();
      this.workerClient = null;
    }
  }

  decode(data: Uint8Array, timestamp: number, keyframe: boolean): void {
    if (!this.isConfigured || this.isBroken) return;

    if (this.workerClient) {
      this.decodeBatch([{ data, pts: timestamp }]);
      return;
    }

    const ret = this.bindings.sendPacket(
      this.trackIndex,
      data,
      timestamp,
      timestamp,
      keyframe,
    );

    if (ret < 0) {
      this.consecutiveFailures++;
      if (this.consecutiveFailures === 1) {
        Logger.warn(TAG, `sendPacket failed: ${ret}`);
      }
      if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
        this.isBroken = true;
        Logger.error(
          TAG,
          `Audio decoder disabled after ${this.consecutiveFailures} consecutive sendPacket failures (last: ${ret}). Attempting to re-align the audio source.`,
        );
        this.onBroken?.();
      }
      return;
    }

    this.consecutiveFailures = 0;

    // Receive loop
    while (true) {
      const ret = this.bindings.receiveFrame(this.trackIndex);
      if (ret !== 0) break;

      this.processDecodedFrame(timestamp);
    }
  }

  /**
   * Decode many packets in ONE WASM round-trip.
   *
   * decode() above costs ~8 JS→WASM crossings and a typed-array copy per channel
   * for EVERY packet. TrueHD/MLP emits a 40-sample access unit (~0.8 ms), so a
   * second of audio is ~1200 packets → ~9600 crossings and ~2400 tiny
   * allocations. That per-packet overhead — not the decode math — is what leaves
   * the renderer dry after a seek. Here the whole batch crosses once and the PCM
   * comes back as one contiguous block: one copy per channel, total.
   *
   * Returns the number of packets CONSUMED. If that's less than you passed, the
   * block ended early at a format change or pts discontinuity — the accumulated
   * audio has been enqueued; call again with the remaining packets.
   */
  decodeBatch(packets: { data: Uint8Array; pts: number }[]): number {
    if (!this.isConfigured || this.isBroken || packets.length === 0) return 0;

    if (this.workerClient) {
      let totalBytes = 0;
      for (const p of packets) totalBytes += p.data.byteLength;
      const blob = new Uint8Array(totalBytes);
      const sizes = new Int32Array(packets.length);
      const ptss = new Float64Array(packets.length);
      let off = 0;
      for (let i = 0; i < packets.length; i++) {
        blob.set(packets[i].data, off);
        sizes[i] = packets[i].data.byteLength;
        ptss[i] = packets[i].pts;
        off += packets[i].data.byteLength;
      }
      this.workerClient.post(
        {
          type: "decodeAudioBatch",
          gen: this.generation,
          blob: blob.buffer,
          sizes: sizes.buffer,
          ptss: ptss.buffer,
          count: packets.length,
        },
        [blob.buffer, sizes.buffer, ptss.buffer],
      );
      return packets.length;
    }

    const consumed = this.bindings.decodeAudioBatch(this.trackIndex, packets);

    if (consumed < 0) {
      this.consecutiveFailures++;
      if (this.consecutiveFailures === 1) {
        Logger.warn(TAG, `decodeAudioBatch failed: ${consumed}`);
      }
      if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
        this.isBroken = true;
        Logger.error(
          TAG,
          `Audio decoder disabled after ${this.consecutiveFailures} consecutive batch failures (last: ${consumed}). Attempting to re-align the audio source.`,
        );
        this.onBroken?.();
      }
      return 0;
    }

    this.consecutiveFailures = 0;

    const numberOfFrames = this.bindings.audioBatchSamples();
    if (numberOfFrames <= 0 || !this.onData) return consumed;

    const numberOfChannels = this.bindings.audioBatchChannels();
    const sampleRate = this.bindings.audioBatchSampleRate();
    const pts = this.bindings.audioBatchPts();

    try {
      // Read HEAPU8 only AFTER the decode call — the batch can grow the heap
      // (ALLOW_MEMORY_GROWTH), which detaches any buffer captured before it.
      const heap = (this.bindings as any).module.HEAPU8 as Uint8Array;
      const planes: Float32Array[] = new Array(numberOfChannels);
      for (let i = 0; i < numberOfChannels; i++) {
        const ptr = this.bindings.audioBatchPlanePointer(i);
        if (!ptr) return consumed;
        const view = new Float32Array(heap.buffer, ptr, numberOfFrames);
        planes[i] = new Float32Array(view); // copy out of heap
      }

      this.enqueueFrame({
        planes,
        numberOfFrames,
        numberOfChannels,
        sampleRate,
        timestamp: pts * 1_000_000, // micro-seconds
      });
    } catch (e) {
      Logger.error(TAG, "Batched PCM extraction failed", e);
      if (this.onError) this.onError(e as Error);
    }

    return consumed;
  }

  private processDecodedFrame(timestamp: number) {
    if (!this.onData) return;

    const numberOfFrames = this.bindings.getFrameSamples();
    const numberOfChannels = this.bindings.getFrameChannels();
    const sampleRate = this.bindings.getFrameSampleRate();

    // FFmpeg outputs planar float (AV_SAMPLE_FMT_FLTP) for most decoders.
    // We copy each plane out of the WASM heap into its own Float32Array so the
    // heap can be reused for the next frame.
    try {
      const heap = (this.bindings as any).module.HEAPU8 as Uint8Array;
      const planes: Float32Array[] = new Array(numberOfChannels);
      for (let i = 0; i < numberOfChannels; i++) {
        const ptr = this.bindings.getFrameDataPointer(i);
        const view = new Float32Array(heap.buffer, ptr, numberOfFrames);
        planes[i] = new Float32Array(view); // copy out of heap
      }

      const frame: PCMFrame = {
        planes,
        numberOfFrames,
        numberOfChannels,
        sampleRate,
        timestamp: timestamp * 1_000_000, // micro-seconds
      };

      if (Math.random() < 0.01) {
        Logger.debug(
          TAG,
          `Audio data: ${numberOfChannels}ch, ${numberOfFrames} frames`,
        );
      }

      this.enqueueFrame(frame);
    } catch (e) {
      Logger.error(TAG, "PCM frame extraction failed", e);
      if (this.onError) this.onError(e as Error);
    }
  }

  /**
   * Coalesce tiny decoded frames (TrueHD/DTS emit ~40 samples each) into ~30ms
   * buffers before handing them to the renderer, so its per-frame scheduler
   * doesn't click on every boundary. Frames already at/above the target (AC-3,
   * E-AC-3, AAC in software) pass straight through with no added latency.
   */
  private enqueueFrame(frame: PCMFrame): void {
    if (this.coalesceTarget === 0) {
      this.coalesceTarget = Math.max(1024, Math.round(frame.sampleRate * 0.03));
      this.splitTarget = Math.max(2048, Math.round(frame.sampleRate * 0.15));
    }

    // Blocks that are far too BIG have to come apart, which the coalescer
    // never did — it only ever merges upwards.
    //
    // decodeBatch() decodes a whole demux burst in ONE WASM round-trip and
    // hands the PCM back as one contiguous block, so what reaches the renderer
    // here is not a 20ms Opus packet, it is the burst: measured on the 8K60
    // AV1 file, buffers of 2900ms, ONE live source node covering the entire
    // scheduling lookahead.
    //
    // A speed change is where that is felt. AudioRenderer.setPlaybackRate takes
    // back everything it has not started yet and re-stretches it at the new
    // tempo, but the source already PLAYING is deliberately left to finish at
    // the OLD one — "a chunk, tens of milliseconds", as the bridge across the
    // change rather than a cut to be faded over. At 2.9s a chunk that is not a
    // bridge: it is up to three seconds of the old speed still coming out of
    // the speakers after the picture has already turned, averaging 1.45s in
    // measurement. Reported exactly that way — "video jaldi change ho jaata
    // hai, audio ka effect baad mein padta hai".
    //
    // Splitting costs nothing audible: the pieces carry their own media times
    // and the renderer schedules them back to back on that timeline, the same
    // way consecutive decoded frames already are. The graph stays narrow —
    // 150ms pieces are ~7 nodes inside the renderer's 1s lookahead, against the
    // ~215 that once made a phone's audio thread miss its deadline. Only
    // blocks well past the target are cut, so a codec that naturally emits a
    // 200ms frame is left whole.
    if (this.onData && frame.numberOfFrames > this.splitTarget * 1.5) {
      const emit = this.onData;
      this.flushPending();
      const total = frame.numberOfFrames;
      for (let off = 0; off < total; off += this.splitTarget) {
        const n = Math.min(this.splitTarget, total - off);
        const planes: Float32Array[] = new Array(frame.numberOfChannels);
        for (let c = 0; c < frame.numberOfChannels; c++) {
          planes[c] = frame.planes[c].subarray(off, off + n);
        }
        emit({
          planes,
          numberOfFrames: n,
          numberOfChannels: frame.numberOfChannels,
          sampleRate: frame.sampleRate,
          timestamp: frame.timestamp + (off / frame.sampleRate) * 1_000_000,
        });
      }
      return;
    }

    // Big enough on its own — flush anything buffered, then emit as-is.
    if (
      frame.numberOfFrames >= this.coalesceTarget &&
      this.pendingSamples === 0
    ) {
      if (this.onData) this.onData(frame);
      return;
    }

    // A channel-count / sample-rate change can't be merged into the current
    // run — emit what we have first so the two formats stay separate.
    const head = this.pending[0];
    if (
      head &&
      (head.numberOfChannels !== frame.numberOfChannels ||
        head.sampleRate !== frame.sampleRate)
    ) {
      this.flushPending();
    }

    this.pending.push(frame);
    this.pendingSamples += frame.numberOfFrames;
    if (this.pendingSamples >= this.coalesceTarget) this.flushPending();
  }

  private flushPending(): void {
    if (this.pending.length === 0) return;
    const merged =
      this.pending.length === 1 ? this.pending[0] : this.mergePending();
    this.pending = [];
    this.pendingSamples = 0;
    if (this.onData) this.onData(merged);
  }

  private mergePending(): PCMFrame {
    const first = this.pending[0];
    const channels = first.numberOfChannels;
    const total = this.pendingSamples;
    const planes: Float32Array[] = new Array(channels);
    for (let c = 0; c < channels; c++) {
      const out = new Float32Array(total);
      let offset = 0;
      for (const f of this.pending) {
        out.set(f.planes[c], offset);
        offset += f.numberOfFrames;
      }
      planes[c] = out;
    }
    return {
      planes,
      numberOfFrames: total,
      numberOfChannels: channels,
      sampleRate: first.sampleRate,
      timestamp: first.timestamp, // start of the first accumulated frame
    };
  }

  get configured(): boolean {
    return this.isConfigured;
  }

  get usingWorker(): boolean {
    return this.workerClient !== null;
  }
}
