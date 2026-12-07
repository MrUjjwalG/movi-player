/**
 * Movi Player Module
 *
 * Provides full playback orchestration including demuxing, decoding, and rendering.
 * This module includes everything needed for programmatic video playback control.
 *
 * Usage:
 * ```typescript
 * import { MoviPlayer } from 'movi/player';
 * const player = new MoviPlayer({
 *   source: { type: 'url', url: 'video.mp4' },
 *   renderer: 'canvas',
 *   canvas: document.querySelector('canvas'),
 * });
 * await player.load();
 * await player.play();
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
  PlaybackAssessment,
  PlaybackAssessmentOptions,
  PlaybackQuery,
  DecodeAudioOptions,
  DecodedAudioChunk,
} from './types.js';

// Utilities
export { Logger, LogLevel } from './utils/Logger.js';
export { Time, TIME_BASE } from './utils/Time.js';

// Events
export { EventEmitter } from './events/EventEmitter.js';

// WASM bindings (singleton pattern)
export { WasmBindings, ThumbnailBindings, type DataSource } from './wasm/bindings.js';
export { loadWasmModule, loadWasmModuleNew, getWasmModule, isWasmModuleLoaded } from './wasm/FFmpegLoader.js';
export type { MoviWasmModule, StreamInfo, PacketInfo } from './wasm/types.js';

// Source adapters
export type { SourceAdapter } from './source/SourceAdapter.js';
export { HttpSource, createHttpSource } from './source/HttpSource.js';
export { FileSource, createFileSource } from './source/FileSource.js';
export { ThumbnailHttpSource, createThumbnailHttpSource } from './source/ThumbnailHttpSource.js';

// Cache
export { LRUCache } from './cache/LRUCache.js';

// Demuxer
export { Demuxer } from './demux/Demuxer.js';

// Decoders
export { MoviVideoDecoder } from './decode/VideoDecoder.js';
export { MoviAudioDecoder } from './decode/AudioDecoder.js';
export { SubtitleDecoder } from './decode/SubtitleDecoder.js';

// Renderers
export { CanvasRenderer } from './render/CanvasRenderer.js';
export { AudioRenderer } from './render/AudioRenderer.js';

// Core components
export { TrackManager } from './core/TrackManager.js';
export { Clock } from './core/Clock.js';
export { PlayerStateManager } from './core/PlayerState.js';
export { PlaybackController } from './core/PlaybackController.js';

// Main export: MoviPlayer
export { MoviPlayer } from './core/MoviPlayer.js';
