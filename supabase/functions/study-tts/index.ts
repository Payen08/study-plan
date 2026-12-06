import { MsEdgeTTS, OUTPUT_FORMAT } from "npm:msedge-tts@2.1.1";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://payen08.github.io",
  "http://localhost:8765",
  "http://127.0.0.1:8765",
];

const ALLOWED_VOICES = new Set([
  "zh-CN-XiaoxiaoNeural",
  "zh-CN-YunxiNeural",
  "zh-CN-YunyangNeural",
  "zh-CN-XiaoyiNeural",
  "zh-CN-YunjianNeural",
  "zh-CN-YunxiaNeural",
  "zh-CN-liaoning-XiaobeiNeural",
  "zh-CN-shaanxi-XiaoniNeural",
  "en-US-JennyNeural",
  "en-US-GuyNeural",
]);

function isAllowedOrigin(origin: string) {
  if (!origin) return true;
  if (DEFAULT_ALLOWED_ORIGINS.includes(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(origin: string) {
  return {
    "Access-Control-Allow-Origin": isAllowedOrigin(origin) && origin ? origin : DEFAULT_ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") || "";
  const headers = corsHeaders(origin);

  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...headers, "Content-Type": "application/json" },
    });
  }

  try {
    const body = await req.json();
    const text = String(body?.text || "").trim().slice(0, 1200);
    if (!text) {
      return new Response(JSON.stringify({ error: "Empty text" }), {
        status: 400,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }

    const requestedVoice = String(body?.voice || "zh-CN-XiaoxiaoNeural");
    const voice = ALLOWED_VOICES.has(requestedVoice) ? requestedVoice : "zh-CN-XiaoxiaoNeural";
    const rateNum = Number(body?.rate);
    const clampedRate = Number.isFinite(rateNum) ? Math.min(2, Math.max(0.5, rateNum)) : 1;
    const pct = Math.round((clampedRate - 1) * 100);
    const rateStr = `${pct >= 0 ? "+" : ""}${pct}%`;

    const tts = new MsEdgeTTS();
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const raw = tts.toStream(text, { rate: rateStr });
    const stream = raw && typeof raw === "object" && "audioStream" in raw ? raw.audioStream : raw;

    const chunks: Uint8Array[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)));
      stream.on("end", () => resolve());
      stream.on("error", (err: Error) => reject(err));
    });

    const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    if (!totalLen) throw new Error("Empty audio stream");
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }

    return new Response(merged, {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "audio/mpeg",
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "TTS synthesis failed" }),
      {
        status: 502,
        headers: { ...headers, "Content-Type": "application/json" },
      }
    );
  }
});
