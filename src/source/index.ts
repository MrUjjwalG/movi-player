export type { SourceAdapter, SourceFactory } from './SourceAdapter.js';
export { HttpSource, createHttpSource } from './HttpSource.js';
export { FileSource, createFileSource } from './FileSource.js';
export { ThumbnailHttpSource, createThumbnailHttpSource } from './ThumbnailHttpSource.js';
export { EncryptedHttpSource } from './EncryptedHttpSource.js';
export type { EncryptedSourceConfig } from './EncryptedHttpSource.js';
export { analyzeDashFallback } from './DashFallback.js';
export type { DashFallbackPlan } from './DashFallback.js';
export { analyzeHlsFallback, buildVttFromSegments, loadHlsVariant } from './HlsFallback.js';
export type {
  HlsFallbackPlan,
  HlsSegment,
  HlsAudioRendition,
  HlsSubtitleRendition,
} from './HlsFallback.js';
export { SegmentStreamSource } from './SegmentStreamSource.js';
export { generateFingerprint } from '../utils/Fingerprint.js';
export {
  registerSourceAdapter,
  unregisterSourceAdapter,
  getRegisteredSchemes,
  getSourceAdapterFactory,
  isOpenableScheme,
} from './adapterRegistry.js';
export type {
  SourceAdapterFactory,
  SourceAdapterFactoryConfig,
} from './adapterRegistry.js';
