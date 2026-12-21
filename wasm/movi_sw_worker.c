/*
 * Standalone, demuxer-free software video/audio decode context for dedicated
 * Web Workers. Deliberately omits AVFormatContext and Asyncify so decode
 * workers run synchronously on their own WebAssembly.Memory without touching
 * the main-thread demuxer or requiring COOP/COEP.
 */

#include "movi.h"
#include <libavutil/imgutils.h>
#include <limits.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
  AVCodecContext *dec_ctx;
  AVPacket *pkt;
  AVFrame *frame;
  AVFrame *resampled_frame;
  SwrContext *swr_ctx;
  int swr_in_fmt;
  int swr_in_rate;
  int swr_in_ch;
  int swr_out_ch;
  SwsContext *sws_ctx;

  int downmix_to_stereo;

  /* Last RGBA video output */
  uint8_t *rgb_buffer;
  int rgb_buffer_size;
  AVFrame *rgb_frame;
  int out_width;
  int out_height;
  double out_pts_sec;

  /* Last packed planar YUV video output (YUV420P / YUV420P10LE) */
  uint8_t *yuv_buffer;
  int yuv_buffer_size;
  int yuv_out_size;
  int frame_valid;
  int out_pix_fmt; /* 0 = other/rgba, 1 = yuv420p, 2 = yuv420p10le */
  int out_color_space;
  int out_color_range;
  int out_color_primaries;
  int out_color_trc;

  /* Accumulated FLTP audio batch output */
  float **abatch;
  int abatch_channels;
  int abatch_capacity;
  int abatch_nb_samples;
  int abatch_sample_rate;
  double abatch_pts_sec;
  int abatch_has_pts;
} MoviSwContext;

static void sw_abatch_free(MoviSwContext *ctx) {
  if (!ctx || !ctx->abatch)
    return;
  for (int i = 0; i < ctx->abatch_channels; i++)
    free(ctx->abatch[i]);
  free(ctx->abatch);
  ctx->abatch = NULL;
  ctx->abatch_channels = 0;
  ctx->abatch_capacity = 0;
  ctx->abatch_nb_samples = 0;
  ctx->abatch_has_pts = 0;
  ctx->abatch_pts_sec = 0.0;
}

static int sw_abatch_ensure(MoviSwContext *ctx, int channels, int need) {
  if (channels <= 0 || need <= 0 || need > INT_MAX / (int)sizeof(float))
    return -1;
  if (ctx->abatch && ctx->abatch_channels != channels)
    sw_abatch_free(ctx);
  if (!ctx->abatch) {
    ctx->abatch = calloc((size_t)channels, sizeof(float *));
    if (!ctx->abatch)
      return -1;
    ctx->abatch_channels = channels;
    ctx->abatch_capacity = 0;
  }
  if (need > ctx->abatch_capacity) {
    int cap = ctx->abatch_capacity ? ctx->abatch_capacity : 8192;
    while (cap < need) {
      if (cap > INT_MAX / 2) {
        cap = need;
        break;
      }
      cap *= 2;
    }
    for (int i = 0; i < channels; i++) {
      float *p = realloc(ctx->abatch[i], (size_t)cap * sizeof(float));
      if (!p)
        return -1;
      ctx->abatch[i] = p;
    }
    ctx->abatch_capacity = cap;
  }
  return 0;
}

static void sw_reset_swr(MoviSwContext *ctx) {
  if (ctx->swr_ctx)
    swr_free(&ctx->swr_ctx);
  ctx->swr_in_fmt = -1;
  ctx->swr_in_rate = 0;
  ctx->swr_in_ch = 0;
  ctx->swr_out_ch = 0;
}

static void sw_close_decoder(MoviSwContext *ctx) {
  if (!ctx)
    return;
  if (ctx->dec_ctx)
    avcodec_free_context(&ctx->dec_ctx);
  sw_reset_swr(ctx);
  if (ctx->sws_ctx) {
    sws_freeContext(ctx->sws_ctx);
    ctx->sws_ctx = NULL;
  }
  ctx->frame_valid = 0;
  ctx->yuv_out_size = 0;
  sw_abatch_free(ctx);
}

EMSCRIPTEN_KEEPALIVE
MoviSwContext *movi_sw_create(void) {
  MoviSwContext *ctx = (MoviSwContext *)calloc(1, sizeof(MoviSwContext));
  if (!ctx)
    return NULL;
  ctx->pkt = av_packet_alloc();
  ctx->frame = av_frame_alloc();
  ctx->resampled_frame = av_frame_alloc();
  ctx->downmix_to_stereo = 1;
  ctx->swr_in_fmt = -1;
  if (!ctx->pkt || !ctx->frame || !ctx->resampled_frame) {
    if (ctx->pkt) av_packet_free(&ctx->pkt);
    if (ctx->frame) av_frame_free(&ctx->frame);
    if (ctx->resampled_frame) av_frame_free(&ctx->resampled_frame);
    free(ctx);
    return NULL;
  }
  return ctx;
}

EMSCRIPTEN_KEEPALIVE
void movi_sw_destroy(MoviSwContext *ctx) {
  if (!ctx)
    return;
  sw_close_decoder(ctx);
  if (ctx->pkt) av_packet_free(&ctx->pkt);
  if (ctx->frame) av_frame_free(&ctx->frame);
  if (ctx->resampled_frame) av_frame_free(&ctx->resampled_frame);
  if (ctx->rgb_frame) av_frame_free(&ctx->rgb_frame);
  if (ctx->rgb_buffer) av_free(ctx->rgb_buffer);
  if (ctx->yuv_buffer) av_free(ctx->yuv_buffer);
  free(ctx);
}

static int sw_copy_extradata(AVCodecContext *c, uint8_t *extradata,
                             int extradata_size) {
  if (!extradata || extradata_size <= 0)
    return 0;
  c->extradata = av_malloc((size_t)extradata_size + AV_INPUT_BUFFER_PADDING_SIZE);
  if (!c->extradata)
    return -1;
  memcpy(c->extradata, extradata, (size_t)extradata_size);
  memset(c->extradata + extradata_size, 0, AV_INPUT_BUFFER_PADDING_SIZE);
  c->extradata_size = extradata_size;
  return 0;
}

EMSCRIPTEN_KEEPALIVE
int movi_sw_open_video(MoviSwContext *ctx, int codec_id, int width, int height,
                       uint8_t *extradata, int extradata_size,
                       int thread_count) {
  if (!ctx)
    return -1;
  sw_close_decoder(ctx);
  const AVCodec *codec = avcodec_find_decoder((enum AVCodecID)codec_id);
  if (!codec)
    return -2;
  AVCodecContext *c = avcodec_alloc_context3(codec);
  if (!c)
    return -3;
  c->width = width > 0 ? width : 0;
  c->height = height > 0 ? height : 0;
  c->pkt_timebase = (AVRational){1, 1000000};
  c->thread_count = thread_count > 1 ? thread_count : 1;
  if (sw_copy_extradata(c, extradata, extradata_size) < 0) {
    avcodec_free_context(&c);
    return -4;
  }
  if (avcodec_open2(c, codec, NULL) < 0) {
    avcodec_free_context(&c);
    return -5;
  }
  ctx->dec_ctx = c;
  ctx->out_width = 0;
  ctx->out_height = 0;
  ctx->out_pts_sec = -1.0;
  ctx->frame_valid = 0;
  ctx->yuv_out_size = 0;
  ctx->out_pix_fmt = 0;
  return 0;
}

EMSCRIPTEN_KEEPALIVE
int movi_sw_open_audio(MoviSwContext *ctx, int codec_id, int sample_rate,
                       int channels, uint8_t *extradata, int extradata_size,
                       int downmix) {
  if (!ctx)
    return -1;
  sw_close_decoder(ctx);
  const AVCodec *codec = avcodec_find_decoder((enum AVCodecID)codec_id);
  if (!codec)
    return -2;
  AVCodecContext *c = avcodec_alloc_context3(codec);
  if (!c)
    return -3;
  c->sample_rate = sample_rate > 0 ? sample_rate : 48000;
  int ch = channels > 0 ? channels : 2;
  if (ch == 6) {
    av_channel_layout_from_mask(&c->ch_layout, AV_CH_LAYOUT_5POINT1);
  } else if (ch == 8) {
    av_channel_layout_from_mask(&c->ch_layout, AV_CH_LAYOUT_7POINT1);
  } else {
    av_channel_layout_default(&c->ch_layout, ch);
  }
  c->pkt_timebase = (AVRational){1, 1000000};
  c->thread_count = 1;
  if (sw_copy_extradata(c, extradata, extradata_size) < 0) {
    avcodec_free_context(&c);
    return -4;
  }
  if (avcodec_open2(c, codec, NULL) < 0) {
    avcodec_free_context(&c);
    return -5;
  }
  ctx->dec_ctx = c;
  ctx->downmix_to_stereo = downmix ? 1 : 0;
  return 0;
}

EMSCRIPTEN_KEEPALIVE
void movi_sw_set_downmix(MoviSwContext *ctx, int enable) {
  if (!ctx)
    return;
  int next = enable ? 1 : 0;
  if (ctx->downmix_to_stereo == next)
    return;
  ctx->downmix_to_stereo = next;
  sw_reset_swr(ctx);
}

EMSCRIPTEN_KEEPALIVE
void movi_sw_set_skip_frame(MoviSwContext *ctx, int skip_val) {
  if (!ctx || !ctx->dec_ctx)
    return;
  switch (skip_val) {
  case 1: ctx->dec_ctx->skip_frame = AVDISCARD_NONREF; break;
  case 2: ctx->dec_ctx->skip_frame = AVDISCARD_BIDIR; break;
  case 3: ctx->dec_ctx->skip_frame = AVDISCARD_NONKEY; break;
  case 4: ctx->dec_ctx->skip_frame = AVDISCARD_ALL; break;
  default: ctx->dec_ctx->skip_frame = AVDISCARD_DEFAULT; break;
  }
}

EMSCRIPTEN_KEEPALIVE
void movi_sw_flush(MoviSwContext *ctx) {
  if (!ctx)
    return;
  if (ctx->dec_ctx)
    avcodec_flush_buffers(ctx->dec_ctx);
  sw_reset_swr(ctx);
  ctx->abatch_nb_samples = 0;
  ctx->abatch_has_pts = 0;
  ctx->abatch_pts_sec = 0.0;
  ctx->frame_valid = 0;
  ctx->yuv_out_size = 0;
}

static int sw_send_packet(MoviSwContext *ctx, uint8_t *data, int size,
                          double pts_sec, double dts_sec, int keyframe) {
  if (!ctx || !ctx->dec_ctx || !ctx->pkt)
    return -1;
  if (size <= 0 && !data) {
    return avcodec_send_packet(ctx->dec_ctx, NULL);
  }
  av_packet_unref(ctx->pkt);
  if (size > 0 && data) {
    if (av_new_packet(ctx->pkt, size) < 0)
      return -3;
    memcpy(ctx->pkt->data, data, (size_t)size);
  }
  ctx->pkt->pts = pts_sec >= 0 ? (int64_t)(pts_sec * 1000000.0) : AV_NOPTS_VALUE;
  ctx->pkt->dts = dts_sec >= 0 ? (int64_t)(dts_sec * 1000000.0) : AV_NOPTS_VALUE;
  if (keyframe)
    ctx->pkt->flags |= AV_PKT_FLAG_KEY;
  int ret = avcodec_send_packet(ctx->dec_ctx, ctx->pkt);
  av_packet_unref(ctx->pkt);
  return ret;
}

EMSCRIPTEN_KEEPALIVE
int movi_sw_send_video(MoviSwContext *ctx, uint8_t *data, int size,
                       double pts_sec, double dts_sec, int keyframe) {
  return sw_send_packet(ctx, data, size, pts_sec, dts_sec, keyframe);
}

static int sw_copy_plane(uint8_t *dst, const uint8_t *src, int linesize,
                         int row_bytes, int rows) {
  if (!dst || !src || row_bytes <= 0 || rows <= 0)
    return -1;
  if (linesize > 0) {
    if (linesize < row_bytes)
      return -1;
  } else if (linesize < 0) {
    if (linesize == INT_MIN || -linesize < row_bytes)
      return -1;
  } else {
    return -1;
  }
  if (linesize == row_bytes) {
    memcpy(dst, src, (size_t)row_bytes * (size_t)rows);
    return 0;
  }
  for (int y = 0; y < rows; y++) {
    memcpy(dst + (size_t)y * (size_t)row_bytes,
           src + (ptrdiff_t)y * (ptrdiff_t)linesize, (size_t)row_bytes);
  }
  return 0;
}

/*
 * Receive one decoded video frame WITHOUT running sws_scale.
 * Returns:
 *   0 = decoded frame ready in ctx->frame (call pack_video_yuv or convert_current_rgba)
 *   2 = frame decoded, intentionally skipped (pts < min_pts_sec)
 *   <0 = AVERROR(EAGAIN) / EOF / error
 */
EMSCRIPTEN_KEEPALIVE
int movi_sw_receive_video_frame(MoviSwContext *ctx, double min_pts_sec) {
  if (!ctx || !ctx->dec_ctx || !ctx->frame)
    return -1;
  ctx->frame_valid = 0;
  ctx->yuv_out_size = 0;
  int ret = avcodec_receive_frame(ctx->dec_ctx, ctx->frame);
  if (ret != 0)
    return ret;

  int src_w = ctx->frame->width;
  int src_h = ctx->frame->height;
  if (src_w <= 0 || src_h <= 0)
    return -1;

  int64_t ts = ctx->frame->pts;
  if (ts == AV_NOPTS_VALUE)
    ts = ctx->frame->best_effort_timestamp;
  if (ts == AV_NOPTS_VALUE)
    ts = ctx->frame->pkt_dts;
  double pts_sec = (ts != AV_NOPTS_VALUE && ts >= 0) ? ((double)ts / 1000000.0) : -1.0;
  ctx->out_pts_sec = pts_sec;

  if (min_pts_sec >= 0.0 && pts_sec >= 0.0 && pts_sec < min_pts_sec)
    return 2;

  ctx->out_width = src_w;
  ctx->out_height = src_h;
  ctx->out_color_space = (int)ctx->frame->colorspace;
  ctx->out_color_range = (int)ctx->frame->color_range;
  ctx->out_color_primaries = (int)ctx->frame->color_primaries;
  ctx->out_color_trc = (int)ctx->frame->color_trc;

  switch ((enum AVPixelFormat)ctx->frame->format) {
  case AV_PIX_FMT_YUV420P:
    ctx->out_pix_fmt = 1;
    break;
  case AV_PIX_FMT_YUVJ420P:
    ctx->out_pix_fmt = 1;
    ctx->out_color_range = (int)AVCOL_RANGE_JPEG;
    break;
  case AV_PIX_FMT_YUV420P10LE:
    ctx->out_pix_fmt = 2;
    break;
  default:
    ctx->out_pix_fmt = 0;
    break;
  }

  ctx->frame_valid = 1;
  return 0;
}

/*
 * Pack the current decoded planar YUV frame (YUV420P or YUV420P10LE) tightly
 * into ctx->yuv_buffer as [Y][U][V] for zero-copy transfer to the renderer.
 * Returns total packed byte size, or <= 0 on error/unsupported format.
 */
EMSCRIPTEN_KEEPALIVE
int movi_sw_pack_video_yuv(MoviSwContext *ctx) {
  if (!ctx || !ctx->frame_valid ||
      (ctx->out_pix_fmt != 1 && ctx->out_pix_fmt != 2))
    return -1;

  int64_t bpp = (ctx->out_pix_fmt == 2) ? 2 : 1;
  int w = ctx->frame->width;
  int h = ctx->frame->height;
  if (w <= 0 || h <= 0)
    return -1;
  int uv_w = (w + 1) >> 1;
  int uv_h = (h + 1) >> 1;
  int64_t y_row = (int64_t)w * bpp;
  int64_t uv_row = (int64_t)uv_w * bpp;
  if (y_row > INT_MAX || uv_row > INT_MAX)
    return -1;
  int64_t y_bytes = y_row * (int64_t)h;
  int64_t uv_bytes = uv_row * (int64_t)uv_h;
  int64_t total64 = y_bytes + uv_bytes * 2;
  if (total64 <= 0 || total64 > INT_MAX || (uint64_t)total64 > (uint64_t)SIZE_MAX ||
      !ctx->frame->data[0] || !ctx->frame->data[1] || !ctx->frame->data[2])
    return -1;
  int total = (int)total64;

  if (!ctx->yuv_buffer || ctx->yuv_buffer_size < total) {
    if (ctx->yuv_buffer)
      av_free(ctx->yuv_buffer);
    ctx->yuv_buffer = av_malloc((size_t)total);
    if (!ctx->yuv_buffer) {
      ctx->yuv_buffer_size = 0;
      ctx->yuv_out_size = 0;
      return -1;
    }
    ctx->yuv_buffer_size = total;
  }

  if (sw_copy_plane(ctx->yuv_buffer, ctx->frame->data[0], ctx->frame->linesize[0],
                    (int)y_row, h) < 0 ||
      sw_copy_plane(ctx->yuv_buffer + (size_t)y_bytes, ctx->frame->data[1],
                    ctx->frame->linesize[1], (int)uv_row, uv_h) < 0 ||
      sw_copy_plane(ctx->yuv_buffer + (size_t)y_bytes + (size_t)uv_bytes,
                    ctx->frame->data[2], ctx->frame->linesize[2], (int)uv_row,
                    uv_h) < 0) {
    ctx->yuv_out_size = 0;
    return -1;
  }

  ctx->yuv_out_size = total;
  return total;
}

/*
 * Convert the already-received ctx->frame into RGBA capped at max_width.
 * Used as a fallback for pixel formats other than YUV420P / YUV420P10LE.
 */
EMSCRIPTEN_KEEPALIVE
int movi_sw_convert_current_rgba(MoviSwContext *ctx, int max_width) {
  if (!ctx || !ctx->frame_valid || !ctx->frame)
    return -1;

  int src_w = ctx->frame->width;
  int src_h = ctx->frame->height;
  if (src_w <= 0 || src_h <= 0)
    return -1;

  int cap = max_width > 0 ? max_width : 1920;
  int dst_w = src_w;
  int dst_h = src_h;
  if (dst_w > cap) {
    double scale = (double)cap / (double)dst_w;
    dst_w = cap;
    dst_h = (int)((double)dst_h * scale);
    if (dst_h < 2) dst_h = 2;
  }

  int buffer_size = av_image_get_buffer_size(AV_PIX_FMT_RGBA, dst_w, dst_h, 1);
  if (buffer_size <= 0)
    return -1;
  if (!ctx->rgb_buffer || ctx->rgb_buffer_size < buffer_size) {
    if (ctx->rgb_buffer)
      av_free(ctx->rgb_buffer);
    ctx->rgb_buffer = av_malloc((size_t)buffer_size);
    if (!ctx->rgb_buffer) {
      ctx->rgb_buffer_size = 0;
      return -1;
    }
    ctx->rgb_buffer_size = buffer_size;
  }
  if (!ctx->rgb_frame) {
    ctx->rgb_frame = av_frame_alloc();
    if (!ctx->rgb_frame)
      return -1;
  }

  ctx->sws_ctx = sws_getCachedContext(
      ctx->sws_ctx, src_w, src_h, (enum AVPixelFormat)ctx->frame->format,
      dst_w, dst_h, AV_PIX_FMT_RGBA, SWS_FAST_BILINEAR, NULL, NULL, NULL);
  if (!ctx->sws_ctx)
    return -1;

  int sws_cs;
  switch (ctx->frame->colorspace) {
  case AVCOL_SPC_BT709:
    sws_cs = SWS_CS_ITU709;
    break;
  case AVCOL_SPC_BT2020_NCL:
  case AVCOL_SPC_BT2020_CL:
    sws_cs = SWS_CS_BT2020;
    break;
  case AVCOL_SPC_BT470BG:
  case AVCOL_SPC_SMPTE170M:
    sws_cs = SWS_CS_ITU601;
    break;
  default:
    sws_cs = (src_w >= 1280 || src_h >= 720) ? SWS_CS_ITU709 : SWS_CS_ITU601;
    break;
  }
  int src_range = (ctx->frame->color_range == AVCOL_RANGE_JPEG ||
                   ctx->frame->format == AV_PIX_FMT_YUVJ420P)
                      ? 1
                      : 0;
  sws_setColorspaceDetails(ctx->sws_ctx, sws_getCoefficients(sws_cs), src_range,
                           sws_getCoefficients(SWS_CS_DEFAULT), 1, 0, 1 << 16,
                           1 << 16);

  av_image_fill_arrays(ctx->rgb_frame->data, ctx->rgb_frame->linesize,
                       ctx->rgb_buffer, AV_PIX_FMT_RGBA, dst_w, dst_h, 1);
  sws_scale(ctx->sws_ctx, (const uint8_t *const *)ctx->frame->data,
            ctx->frame->linesize, 0, src_h, ctx->rgb_frame->data,
            ctx->rgb_frame->linesize);

  ctx->out_width = dst_w;
  ctx->out_height = dst_h;
  return 0;
}

/*
 * Receive one decoded video frame and convert it to RGBA capped at max_width.
 * Returns:
 *   0 = RGBA output ready
 *   2 = frame decoded, intentionally skipped before sws_scale (pts < min_pts_sec)
 *   <0 = AVERROR(EAGAIN) / EOF / error
 */
EMSCRIPTEN_KEEPALIVE
int movi_sw_receive_video_rgba(MoviSwContext *ctx, int max_width,
                               double min_pts_sec) {
  int ret = movi_sw_receive_video_frame(ctx, min_pts_sec);
  if (ret != 0)
    return ret;
  return movi_sw_convert_current_rgba(ctx, max_width);
}

EMSCRIPTEN_KEEPALIVE int movi_sw_video_pix_fmt(MoviSwContext *ctx) {
  return ctx ? ctx->out_pix_fmt : 0;
}
EMSCRIPTEN_KEEPALIVE uint8_t *movi_sw_video_yuv_ptr(MoviSwContext *ctx) {
  return ctx ? ctx->yuv_buffer : NULL;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_yuv_size(MoviSwContext *ctx) {
  return ctx ? ctx->yuv_out_size : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_color_space(MoviSwContext *ctx) {
  return ctx ? ctx->out_color_space : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_color_range(MoviSwContext *ctx) {
  return ctx ? ctx->out_color_range : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_color_primaries(MoviSwContext *ctx) {
  return ctx ? ctx->out_color_primaries : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_color_trc(MoviSwContext *ctx) {
  return ctx ? ctx->out_color_trc : 0;
}

EMSCRIPTEN_KEEPALIVE uint8_t *movi_sw_video_rgba_ptr(MoviSwContext *ctx) {
  return ctx ? ctx->rgb_buffer : NULL;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_rgba_size(MoviSwContext *ctx) {
  if (!ctx || ctx->out_width <= 0 || ctx->out_height <= 0)
    return 0;
  return ctx->out_width * ctx->out_height * 4;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_width(MoviSwContext *ctx) {
  return ctx ? ctx->out_width : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_video_height(MoviSwContext *ctx) {
  return ctx ? ctx->out_height : 0;
}
EMSCRIPTEN_KEEPALIVE double movi_sw_video_pts_sec(MoviSwContext *ctx) {
  return ctx ? ctx->out_pts_sec : -1.0;
}

static int sw_receive_audio_fltp(MoviSwContext *ctx) {
  int ret = avcodec_receive_frame(ctx->dec_ctx, ctx->frame);
  if (ret != 0)
    return ret;

  int in_ch = ctx->frame->ch_layout.nb_channels;
  int target_ch = (ctx->downmix_to_stereo && in_ch > 2) ? 2 : in_ch;
  int needs_resample =
      (ctx->frame->format != AV_SAMPLE_FMT_FLTP) || (in_ch != target_ch);

  if (!needs_resample)
    return 0;

  if (ctx->swr_ctx &&
      (ctx->swr_in_fmt != ctx->frame->format ||
       ctx->swr_in_rate != ctx->frame->sample_rate ||
       ctx->swr_in_ch != in_ch || ctx->swr_out_ch != target_ch)) {
    sw_reset_swr(ctx);
  }

  if (!ctx->swr_ctx) {
    AVChannelLayout out_layout;
    memset(&out_layout, 0, sizeof(AVChannelLayout));
    if (target_ch == 2 && in_ch > 2) {
      av_channel_layout_default(&out_layout, 2);
    } else {
      av_channel_layout_copy(&out_layout, &ctx->frame->ch_layout);
    }

    AVChannelLayout in_layout = ctx->frame->ch_layout;
    if (in_layout.nb_channels == 6) {
      av_channel_layout_from_mask(&in_layout, AV_CH_LAYOUT_5POINT1);
    } else if (in_layout.nb_channels == 8) {
      av_channel_layout_from_mask(&in_layout, AV_CH_LAYOUT_7POINT1);
    } else if (in_layout.order == AV_CHANNEL_ORDER_UNSPEC) {
      av_channel_layout_default(&in_layout, in_layout.nb_channels);
    }

    int r = swr_alloc_set_opts2(&ctx->swr_ctx, &out_layout, AV_SAMPLE_FMT_FLTP,
                                ctx->frame->sample_rate, &in_layout,
                                (enum AVSampleFormat)ctx->frame->format,
                                ctx->frame->sample_rate, 0, NULL);
    av_channel_layout_uninit(&out_layout);
    if (r < 0 || !ctx->swr_ctx)
      return -1;
    if (swr_init(ctx->swr_ctx) < 0) {
      sw_reset_swr(ctx);
      return -1;
    }
    ctx->swr_in_fmt = ctx->frame->format;
    ctx->swr_in_rate = ctx->frame->sample_rate;
    ctx->swr_in_ch = in_ch;
    ctx->swr_out_ch = target_ch;
  }

  int max_out = swr_get_out_samples(ctx->swr_ctx, ctx->frame->nb_samples);
  if (max_out <= 0)
    return -1;
  av_frame_unref(ctx->resampled_frame);
  ctx->resampled_frame->nb_samples = max_out;
  ctx->resampled_frame->format = AV_SAMPLE_FMT_FLTP;
  ctx->resampled_frame->sample_rate = ctx->frame->sample_rate;
  if (target_ch == 2 && in_ch > 2) {
    av_channel_layout_default(&ctx->resampled_frame->ch_layout, 2);
  } else {
    av_channel_layout_copy(&ctx->resampled_frame->ch_layout, &ctx->frame->ch_layout);
  }
  if (av_frame_get_buffer(ctx->resampled_frame, 0) < 0)
    return -1;

  int out_samples = swr_convert(ctx->swr_ctx, ctx->resampled_frame->extended_data,
                                max_out,
                                (const uint8_t **)ctx->frame->extended_data,
                                ctx->frame->nb_samples);
  if (out_samples < 0)
    return out_samples;

  ctx->resampled_frame->nb_samples = out_samples;
  ctx->resampled_frame->pts = ctx->frame->pts;
  ctx->resampled_frame->pkt_dts = ctx->frame->pkt_dts;
  AVFrame *tmp = ctx->frame;
  ctx->frame = ctx->resampled_frame;
  ctx->resampled_frame = tmp;
  return 0;
}

static int sw_abatch_append(MoviSwContext *ctx, double fallback_pts_sec) {
  AVFrame *f = ctx->frame;
  if (!f || f->nb_samples <= 0)
    return 1;
  if (f->format != AV_SAMPLE_FMT_FLTP)
    return -1;

  int channels = f->ch_layout.nb_channels;
  double pts_sec =
      (f->pts != AV_NOPTS_VALUE && f->pts >= 0) ? ((double)f->pts / 1000000.0) : fallback_pts_sec;

  if (ctx->abatch_nb_samples > 0 &&
      (channels != ctx->abatch_channels ||
       f->sample_rate != ctx->abatch_sample_rate))
    return -1;

  if (sw_abatch_ensure(ctx, channels, ctx->abatch_nb_samples + f->nb_samples) < 0)
    return -1;

  for (int ch = 0; ch < channels; ch++) {
    memcpy(ctx->abatch[ch] + ctx->abatch_nb_samples, f->extended_data[ch],
           (size_t)f->nb_samples * sizeof(float));
  }
  if (!ctx->abatch_has_pts) {
    ctx->abatch_pts_sec = pts_sec >= 0 ? pts_sec : 0.0;
    ctx->abatch_has_pts = 1;
    ctx->abatch_sample_rate = f->sample_rate;
  }
  ctx->abatch_nb_samples += f->nb_samples;
  return 1;
}

EMSCRIPTEN_KEEPALIVE
int movi_sw_decode_audio_batch(MoviSwContext *ctx, uint8_t *blob, int blob_len,
                               int32_t *sizes, double *ptss_sec, int count) {
  if (!ctx || !ctx->dec_ctx || !blob || blob_len < 0 || !sizes || !ptss_sec ||
      count <= 0)
    return -1;

  ctx->abatch_nb_samples = 0;
  ctx->abatch_has_pts = 0;
  ctx->abatch_pts_sec = 0.0;

  int64_t offset = 0;
  int consumed = 0;

  for (int i = 0; i < count; i++) {
    int size = sizes[i];
    if (size < 0 || offset + (int64_t)size > (int64_t)blob_len)
      return consumed > 0 ? consumed : -1;
    double pts_sec = ptss_sec[i];
    int ret = sw_send_packet(ctx, blob + offset, size, pts_sec, pts_sec, 1);
    if (ret < 0)
      return consumed > 0 ? consumed : ret;
    offset += size;
    consumed++;

    while (sw_receive_audio_fltp(ctx) == 0) {
      if (sw_abatch_append(ctx, pts_sec) < 0) {
        ctx->abatch_nb_samples = 0;
        ctx->abatch_has_pts = 0;
        return -1;
      }
    }
  }
  return consumed;
}

EMSCRIPTEN_KEEPALIVE int movi_sw_audio_samples(MoviSwContext *ctx) {
  return ctx ? ctx->abatch_nb_samples : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_audio_channels(MoviSwContext *ctx) {
  return ctx ? ctx->abatch_channels : 0;
}
EMSCRIPTEN_KEEPALIVE int movi_sw_audio_sample_rate(MoviSwContext *ctx) {
  return ctx ? ctx->abatch_sample_rate : 0;
}
EMSCRIPTEN_KEEPALIVE double movi_sw_audio_pts_sec(MoviSwContext *ctx) {
  return ctx ? ctx->abatch_pts_sec : 0.0;
}
EMSCRIPTEN_KEEPALIVE float *movi_sw_audio_plane(MoviSwContext *ctx, int ch) {
  if (!ctx || !ctx->abatch || ch < 0 || ch >= ctx->abatch_channels)
    return NULL;
  return ctx->abatch[ch];
}
