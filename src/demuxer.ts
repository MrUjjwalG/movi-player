/**
 * Movi Demuxer & Decoder Module
 *
 * Provides media file parsing, packet extraction, and decoding functionality.
 * This module can be used independently for metadata extraction, demuxing, and decoding.
 *
 * Usage:
 * ```typescript
 * import { Demuxer, HttpSource, MoviVideoDecoder } from 'movi/demuxer';
 * const source = HttpSource('video.mp4');
 * const demuxer = new Demuxer(source);
 * await demuxer.open();
 *
 * const decoder = new MoviVideoDecoder();
 * await decoder.configure(videoTrack);
 * ```
 */

// Core Types
export type {
  Track,
  TrackType,
  VideoTrack,
  AudioTrack,
  SubtitleTrack,
  SubtitleRenderer,
  SubtitleCue,
  SourceConfig,
  CacheConfig,
  RendererType,
  DecoderType,
  PlayerConfig,
  MediaInfo,
  VideoDecoderConfig,
  AudioDecoderConfig,
  Packet,
  DecodedVideoFrame,
  DecodedAudioFrame,
  PlayerState,
  PlayerEventMap,
} from "./types.js";

// Utilities
export { Logger, LogLevel } from "./utils/Logger.js";
export { Time, TIME_BASE } from "./utils/Time.js";
export {
  ThumbnailRenderer,
  type ThumbnailRenderOptions,
} from "./utils/ThumbnailRenderer.js";

// Events
export { EventEmitter } from "./events/EventEmitter.js";

// WASM bindings (singleton pattern)
export {
  WasmBindings,
  ThumbnailBindings,
  type DataSource,
} from "./wasm/bindings.js";
export {
  loadWasmModule,
  loadWasmModuleNew,
  getWasmModule,
  isWasmModuleLoaded,
} from "./wasm/FFmpegLoader.js";
export type { MoviWasmModule, StreamInfo, PacketInfo } from "./wasm/types.js";

// Source adapters (required for Demuxer)
export type { SourceAdapter } from "./source/SourceAdapter.js";
export { HttpSource, createHttpSource } from "./source/HttpSource.js";
export { FileSource, createFileSource } from "./source/FileSource.js";
export {
  ThumbnailHttpSource,
  createThumbnailHttpSource,
} from "./source/ThumbnailHttpSource.js";

// Decoders
export { MoviVideoDecoder } from "./decode/VideoDecoder.js";
export { MoviAudioDecoder } from "./decode/AudioDecoder.js";
export { SubtitleDecoder } from "./decode/SubtitleDecoder.js";
export { SoftwareVideoDecoder } from "./decode/SoftwareVideoDecoder.js";
export { SoftwareAudioDecoder } from "./decode/SoftwareAudioDecoder.js";
export { CodecParser } from "./decode/CodecParser.js";

// Cache (useful for advanced usage)
export { LRUCache } from "./cache/LRUCache.js";

// Main export: Demuxer
export { Demuxer } from "./demux/Demuxer.js";
