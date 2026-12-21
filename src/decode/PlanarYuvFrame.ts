/**
 * Planar YUV video frame transferred from the off-thread software decode worker
 * directly to CanvasRenderer's WebGL2 YUV shader without CPU sws_scale conversion.
 */

export type PlanarYuvFormat = "yuv420p" | "yuv420p10le";

export interface PlanarYuvFrameInit {
  format: PlanarYuvFormat;
  codedWidth: number;
  codedHeight: number;
  uvWidth: number;
  uvHeight: number;
  timestamp: number;
  colorSpace: number;
  colorRange: number;
  colorPrimaries: number;
  colorTransfer: number;
  yPlane: Uint8Array | Uint16Array;
  uPlane: Uint8Array | Uint16Array;
  vPlane: Uint8Array | Uint16Array;
}

export class PlanarYuvFrame {
  readonly kind = "planar-yuv" as const;
  readonly format: PlanarYuvFormat;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly uvWidth: number;
  readonly uvHeight: number;
  readonly timestamp: number;
  readonly colorSpace: number;
  readonly colorRange: number;
  readonly colorPrimaries: number;
  readonly colorTransfer: number;
  yPlane: Uint8Array | Uint16Array | null;
  uPlane: Uint8Array | Uint16Array | null;
  vPlane: Uint8Array | Uint16Array | null;
  private _closed = false;

  constructor(init: PlanarYuvFrameInit) {
    this.format = init.format;
    this.codedWidth = init.codedWidth;
    this.codedHeight = init.codedHeight;
    this.uvWidth = init.uvWidth;
    this.uvHeight = init.uvHeight;
    this.timestamp = init.timestamp;
    this.colorSpace = init.colorSpace;
    this.colorRange = init.colorRange;
    this.colorPrimaries = init.colorPrimaries;
    this.colorTransfer = init.colorTransfer;
    this.yPlane = init.yPlane;
    this.uPlane = init.uPlane;
    this.vPlane = init.vPlane;
  }

  get displayWidth(): number {
    return this._closed ? 0 : this.codedWidth;
  }

  get displayHeight(): number {
    return this._closed ? 0 : this.codedHeight;
  }

  get closed(): boolean {
    return this._closed;
  }

  clone(): PlanarYuvFrame {
    if (this._closed || !this.yPlane || !this.uPlane || !this.vPlane) {
      throw new DOMException(
        "Cannot clone a closed PlanarYuvFrame",
        "InvalidStateError",
      );
    }
    // Plane buffers are immutable after transfer from the decode worker, so
    // clones safely share the same typed-array views without copying pixels.
    return new PlanarYuvFrame({
      format: this.format,
      codedWidth: this.codedWidth,
      codedHeight: this.codedHeight,
      uvWidth: this.uvWidth,
      uvHeight: this.uvHeight,
      timestamp: this.timestamp,
      colorSpace: this.colorSpace,
      colorRange: this.colorRange,
      colorPrimaries: this.colorPrimaries,
      colorTransfer: this.colorTransfer,
      yPlane: this.yPlane,
      uPlane: this.uPlane,
      vPlane: this.vPlane,
    });
  }

  close(): void {
    this._closed = true;
    this.yPlane = null;
    this.uPlane = null;
    this.vPlane = null;
  }
}

export type DecodedVideoFrame = VideoFrame | PlanarYuvFrame;

export function isPlanarYuvFrame(frame: unknown): frame is PlanarYuvFrame {
  return (
    !!frame &&
    typeof frame === "object" &&
    (frame as { kind?: unknown }).kind === "planar-yuv"
  );
}
