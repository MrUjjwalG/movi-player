// A live channel the way an IPTV panel serves one at /live/<id>.ts, for testing
// endless streams without an account anywhere: each GET starts ffmpeg on a test
// pattern at real time and sends it as one 200 with no Content-Length that never
// ends, CORS open, Range ignored.
//
//   node dev/live-ts-server.mjs [port]      (needs ffmpeg on the PATH)
//
// then, with `npm run dev`, paste into the dev page:
//
//   http://127.0.0.1:8769/mpeg2.ts   MPEG-2 + MP2, as a channel captured off the
//                                    air: no browser decodes either, so this is
//                                    the WASM software decoders end to end
//   http://127.0.0.1:8769/h264.ts    H.264 + AAC, decoded by WebCodecs
import http from "node:http";
import { spawn } from "node:child_process";

const port = Number(process.argv[2] || 8769);
const codecs = {
  "/h264.ts": ["-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-g", "50", "-c:a", "aac"],
  "/mpeg2.ts": ["-c:v", "mpeg2video", "-b:v", "3M", "-g", "15", "-flags", "+ilme+ildct", "-c:a", "mp2"],
};

http
  .createServer((req, res) => {
    const args = codecs[new URL(req.url, "http://localhost").pathname];
    const headers = {
      "Content-Type": "video/mp2t",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...headers, "Access-Control-Allow-Headers": "*" });
      return res.end();
    }
    if (!args) {
      res.writeHead(404, headers);
      return res.end();
    }
    res.writeHead(200, headers); // no Content-Length: chunked, and endless
    if (req.method === "HEAD") return res.end();
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-re",
        "-f", "lavfi", "-i", "testsrc2=size=720x480:rate=30000/1001",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        ...args, "-ac", "2", "-f", "mpegts", "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    ffmpeg.stdout.pipe(res);
    const stop = () => ffmpeg.kill("SIGKILL");
    req.on("close", stop);
    res.on("close", stop);
  })
  .listen(port, "127.0.0.1", () => {
    console.log(`Live channels on http://127.0.0.1:${port}/mpeg2.ts and /h264.ts`);
  });
