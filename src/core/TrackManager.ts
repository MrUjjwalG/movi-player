/**
 * TrackManager - Manages multi-track selection and switching
 */

import type { Track, VideoTrack, AudioTrack, SubtitleTrack } from '../types.js';
import { EventEmitter } from '../events/EventEmitter.js';
import { Logger } from '../utils/Logger.js';

const TAG = 'TrackManager';

interface TrackManagerEvents {
  videoTrackChange: VideoTrack | null;
  audioTrackChange: AudioTrack | null;
  subtitleTrackChange: SubtitleTrack | null;
  tracksChange: Track[];
}

export class TrackManager extends EventEmitter<TrackManagerEvents> {
  private tracks: Track[] = [];
  private activeVideoTrack: VideoTrack | null = null;
  private activeAudioTrack: AudioTrack | null = null;
  private activeSubtitleTrack: SubtitleTrack | null = null;
  
  /**
   * Set available tracks
   */
  setTracks(tracks: Track[]): void {
    this.tracks = [...tracks];
    
    // Auto-select first tracks of each type
    const videoTracks = this.getVideoTracks();
    const audioTracks = this.getAudioTracks();
    
    // Re-resolve the active video track against the NEW list. An in-place
    // quality switch replaces the single video track with a fresh object (new
    // resolution) but reuses the same stream id; keying only on "is activeVideo
    // null?" left the stale old-resolution object as active, so getActiveVideo-
    // Track() reported the previous height to anything listening on the
    // tracksChange this emits (e.g. the qualitychange forwarder). Point it at
    // the same-id track in the new list, falling back to the first.
    if (videoTracks.length > 0) {
      const keep = this.activeVideoTrack
        ? videoTracks.find((t) => t.id === this.activeVideoTrack!.id)
        : undefined;
      this.activeVideoTrack = keep || videoTracks[0];
    }

    if (audioTracks.length > 0 && !this.activeAudioTrack) {
      this.activeAudioTrack = audioTracks[0];
    }

    this.emit('tracksChange', this.tracks);
    Logger.info(TAG, `Tracks set: ${tracks.length} total`);
  }
  
  /**
   * Get all tracks
   */
  getTracks(): Track[] {
    return [...this.tracks];
  }
  
  /**
   * Identify cover-art / attached-picture video streams (ID3v2 APIC,
   * FLAC PICTURE, MP4 covr, Matroska attachment) so they're excluded
   * from the playable video list and surfaced separately for artwork.
   *
   * Detection is a pure-JS heuristic: a still-image codec (mjpeg / png /
   * jpeg) reporting frameRate 0 (a single cached picture, not a motion
   * stream). We can't use a WASM-side disposition flag — adding the
   * is_attached_pic field to the StreamInfo struct shifts the WASM
   * memory layout and trips a latent FFmpeg audio overflow into a
   * production OOB (see project memory "Album Art Crashes WASM"), so the
   * whole album-art path stays JS-only. Real video is essentially never
   * mjpeg/png-with-zero-fps, so the heuristic is safe in practice.
   */
  private isLikelyCoverArt(t: VideoTrack): boolean {
    const codec = (t.codec || "").toLowerCase();
    const stillCodec = codec === "mjpeg" || codec === "png" || codec === "jpeg";
    return stillCodec && (!t.frameRate || t.frameRate === 0);
  }

  /**
   * Get video tracks. Excludes embedded cover-art streams (ID3v2 APIC,
   * FLAC PICTURE, etc.) — those are exposed separately via
   * getAttachedPicTracks() so the player doesn't try to feed a one-frame
   * PNG into the video decoder and stall on a never-arriving second frame.
   */
  getVideoTracks(): VideoTrack[] {
    return this.tracks.filter(
      (t): t is VideoTrack => t.type === 'video' && !this.isLikelyCoverArt(t as VideoTrack),
    );
  }

  /**
   * Cover-art / attached-picture tracks (audio file embedded artwork).
   * Empty for the usual video-with-audio case.
   */
  getAttachedPicTracks(): VideoTrack[] {
    return this.tracks.filter(
      (t): t is VideoTrack => t.type === 'video' && this.isLikelyCoverArt(t as VideoTrack),
    );
  }
  
  /**
   * Get audio tracks
   */
  getAudioTracks(): AudioTrack[] {
    return this.tracks.filter((t): t is AudioTrack => t.type === 'audio');
  }
  
  /**
   * Get subtitle tracks
   */
  getSubtitleTracks(): SubtitleTrack[] {
    return this.tracks.filter((t): t is SubtitleTrack => t.type === 'subtitle');
  }
  
  /**
   * Get active video track
   */
  getActiveVideoTrack(): VideoTrack | null {
    return this.activeVideoTrack;
  }
  
  /**
   * Get active audio track
   */
  getActiveAudioTrack(): AudioTrack | null {
    return this.activeAudioTrack;
  }
  
  /**
   * Get active subtitle track
   */
  getActiveSubtitleTrack(): SubtitleTrack | null {
    return this.activeSubtitleTrack;
  }
  
  /**
   * Select video track
   */
  selectVideoTrack(trackId: number): boolean {
    const track = this.getVideoTracks().find(t => t.id === trackId);
    if (!track) {
      Logger.warn(TAG, `Video track ${trackId} not found`);
      return false;
    }
    
    if (this.activeVideoTrack?.id === trackId) {
      return true; // Already selected
    }
    
    this.activeVideoTrack = track;
    this.emit('videoTrackChange', track);
    Logger.info(TAG, `Selected video track: ${trackId}`);
    return true;
  }
  
  /**
   * Select audio track
   */
  selectAudioTrack(trackId: number): boolean {
    const track = this.getAudioTracks().find(t => t.id === trackId);
    if (!track) {
      Logger.warn(TAG, `Audio track ${trackId} not found`);
      return false;
    }
    
    if (this.activeAudioTrack?.id === trackId) {
      return true;
    }
    
    this.activeAudioTrack = track;
    this.emit('audioTrackChange', track);
    Logger.info(TAG, `Selected audio track: ${trackId}`);
    return true;
  }
  
  /**
   * Select subtitle track (null to disable)
   */
  selectSubtitleTrack(trackId: number | null): boolean {
    if (trackId === null) {
      this.activeSubtitleTrack = null;
      this.emit('subtitleTrackChange', null);
      Logger.info(TAG, 'Subtitles disabled');
      return true;
    }
    
    const track = this.getSubtitleTracks().find(t => t.id === trackId);
    if (!track) {
      Logger.warn(TAG, `Subtitle track ${trackId} not found`);
      return false;
    }
    
    if (this.activeSubtitleTrack?.id === trackId) {
      return true;
    }
    
    this.activeSubtitleTrack = track;
    this.emit('subtitleTrackChange', track);
    Logger.info(TAG, `Selected subtitle track: ${trackId}`);
    return true;
  }
  
  /**
   * Check if packet belongs to an active track
   */
  isActiveStream(streamIndex: number): boolean {
    return (
      this.activeVideoTrack?.id === streamIndex ||
      this.activeAudioTrack?.id === streamIndex ||
      this.activeSubtitleTrack?.id === streamIndex
    );
  }
  
  /**
   * Get track by ID
   */
  getTrackById(trackId: number): Track | undefined {
    return this.tracks.find(t => t.id === trackId);
  }
  
  /**
   * Clear all tracks
   */
  clear(): void {
    this.tracks = [];
    this.activeVideoTrack = null;
    this.activeAudioTrack = null;
    this.activeSubtitleTrack = null;
  }
}
