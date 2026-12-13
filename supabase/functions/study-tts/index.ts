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
  "en-US-AvaMultilingualNeural",
  "en-US-AndrewMultilingualNeural",
  "en-US-EmmaMultilingualNeural",
  "en-US-BrianMultilingualNeural",
  "en-US-AriaNeural",
  "en-US-JennyNeural",
  "en-US-GuyNeural",
  "en-GB-SoniaNeural",
  "en-GB-RyanNeural",
]);

const MALE_VOICES = new Set([
  "zh-CN-YunxiNeural",
  "zh-CN-YunyangNeural",
  "zh-CN-YunjianNeural",
  "zh-CN-YunxiaNeural",
  "en-US-AndrewMultilingualNeural",
  "en-US-BrianMultilingualNeural",
  "en-US-GuyNeural",
  "en-GB-RyanNeural",
]);

function pickEnglishVoice(baseVoice: string): string {
  if (/^en-/i.test(baseVoice)) return baseVoice;
  return MALE_VOICES.has(baseVoice)
    ? "en-US-AndrewMultilingualNeural"
    : "en-US-AvaMultilingualNeural";
}

function hasSpokenContent(text: string): boolean {
  return /[\u4e00-\u9fffA-Za-z0-9]/.test(text);
}

interface SpeechSpan {
  text: string;
  voice: string;
}

function splitMixedLanguageSpans(text: string, baseVoice: string): SpeechSpan[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  if (/^en-/i.test(baseVoice)) {
    return [{ text: cleaned, voice: baseVoice }];
  }
  const enVoice = pickEnglishVoice(baseVoice);
  const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinCount = (cleaned.match(/[A-Za-z]/g) || []).length;

  // 1. 纯英文 / 英文为主：直接整段切换为母语级美音（女声 Ava，男声 Andrew）
  if (latinCount >= 3 && (cjkCount === 0 || (cjkCount <= 2 && latinCount >= 16))) {
    return [{ text: cleaned, voice: enVoice }];
  }
  // 2. 纯中文或仅含极短单字母标号（如 A. / B.）：直接单段合成
  if (latinCount < 3) {
    return [{ text: cleaned, voice: baseVoice }];
  }

  // 3. 中英混排：自动拆成中文段 + 英文短语
  const enPhraseRe = /[A-Za-z][A-Za-z0-9'’\-/.+&#]*(?:[\s,;:!?&/\-+()]*[A-Za-z0-9][A-Za-z0-9'’\-/.+&#]*)*/g;
  const rawSpans: Array<{ text: string; lang: "zh" | "en" }> = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = enPhraseRe.exec(cleaned)) !== null) {
    const start = match.index;
    const phrase = match[0];
    const phraseLatin = (phrase.match(/[A-Za-z]/g) || []).length;
    if (phraseLatin < 3) continue;
    if (start > cursor) {
      rawSpans.push({ text: cleaned.slice(cursor, start), lang: "zh" });
    }
    rawSpans.push({ text: phrase, lang: "en" });
    cursor = start + phrase.length;
  }
  if (cursor < cleaned.length) {
    rawSpans.push({ text: cleaned.slice(cursor), lang: "zh" });
  }
  if (!rawSpans.length) {
    return [{ text: cleaned, voice: baseVoice }];
  }

  // 合并纯标点/空白片段到相邻有效语音段，避免空音频报错
  const merged: Array<{ text: string; lang: "zh" | "en" }> = [];
  for (const span of rawSpans) {
    if (!hasSpokenContent(span.text)) {
      if (merged.length) {
        merged[merged.length - 1].text += span.text;
      } else {
        merged.push({ text: span.text, lang: span.lang });
      }
      continue;
    }
    if (merged.length && (!hasSpokenContent(merged[merged.length - 1].text) || merged[merged.length - 1].lang === span.lang)) {
      merged[merged.length - 1].text += span.text;
      merged[merged.length - 1].lang = span.lang;
    } else {
      merged.push({ text: span.text, lang: span.lang });
    }
  }

  const finalSpans = merged
    .map((s) => ({ text: s.text.trim(), voice: s.lang === "en" ? enVoice : baseVoice }))
    .filter((s) => hasSpokenContent(s.text));

  if (!finalSpans.length) return [{ text: cleaned, voice: baseVoice }];
  return finalSpans;
}

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG_SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000, 0], // MPEG 1
  2: [22050, 24000, 16000, 0], // MPEG 2
  0: [11025, 12000, 8000, 0],  // MPEG 2.5
};

interface Mp3Frame {
  start: number;
  end: number;
  durMs: number;
}

function parseMp3Frames(bytes: Uint8Array): Mp3Frame[] {
  const frames: Mp3Frame[] = [];
  let i = 0;
  // Skip optional ID3v2 header
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const id3Size =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    i = 10 + id3Size;
  }
  while (i + 4 <= bytes.length) {
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) {
      const version = (bytes[i + 1] >> 3) & 0x03;
      const layer = (bytes[i + 1] >> 1) & 0x03;
      const bitrateIdx = (bytes[i + 2] >> 4) & 0x0f;
      const sampleRateIdx = (bytes[i + 2] >> 2) & 0x03;
      const padding = (bytes[i + 2] >> 1) & 0x01;
      const srTable = MPEG_SAMPLE_RATES[version];
      if (layer === 1 && srTable && bitrateIdx > 0 && bitrateIdx < 15 && sampleRateIdx < 3) {
        const sampleRate = srTable[sampleRateIdx];
        const kbps = version === 3 ? MPEG1_L3_BITRATES[bitrateIdx] : MPEG2_L3_BITRATES[bitrateIdx];
        const samplesPerFrame = version === 3 ? 1152 : 576;
        const coeff = version === 3 ? 144 : 72;
        const frameLen = Math.floor((coeff * kbps * 1000) / sampleRate) + padding;
        if (frameLen >= 24 && i + frameLen <= bytes.length) {
          frames.push({
            start: i,
            end: i + frameLen,
            durMs: (samplesPerFrame * 1000) / sampleRate,
          });
          i += frameLen;
          continue;
        }
      }
    }
    i++;
  }
  return frames;
}

function spliceMp3Clips(
  clips: Array<{ audio: Uint8Array; boundaries: WordBoundary[] }>
): { audio: Uint8Array; boundaries: WordBoundary[] } {
  const segments: Uint8Array[] = [];
  const mergedBoundaries: WordBoundary[] = [];
  let cumulativeMs = 0;

  for (let idx = 0; idx < clips.length; idx++) {
    const clip = clips[idx];
    const isFirst = idx === 0;
    const isLast = idx === clips.length - 1;
    const frames = parseMp3Frames(clip.audio);

    let firstWordMs = 0;
    let lastWordEndMs = 0;
    if (clip.boundaries.length) {
      firstWordMs = Math.max(0, clip.boundaries[0].t || 0);
      for (const b of clip.boundaries) {
        const end = (b.t || 0) + (b.d || 0);
        if (end > lastWordEndMs) lastWordEndMs = end;
      }
    }

    if (!frames.length) {
      segments.push(clip.audio);
      for (const b of clip.boundaries) {
        mergedBoundaries.push({
          t: Math.round(cumulativeMs + b.t),
          d: b.d,
          text: b.text,
        });
      }
      cumulativeMs += lastWordEndMs > 0 ? lastWordEndMs + 80 : 300;
      continue;
    }

    // 裁剪首尾静音帧，实现中英切换无缝衔接
    const trimStartTargetMs = !isFirst && firstWordMs > 36 ? Math.max(0, firstWordMs - 24) : 0;
    const tailPadMs = isLast ? 140 : 48;
    const trimEndTargetMs = lastWordEndMs > 0 ? lastWordEndMs + tailPadMs : Infinity;

    let accMs = 0;
    let startFrame = 0;
    let endFrame = frames.length;
    let trimmedLeadMs = 0;

    for (let f = 0; f < frames.length; f++) {
      if (accMs + frames[f].durMs <= trimStartTargetMs) {
        accMs += frames[f].durMs;
        startFrame = f + 1;
        trimmedLeadMs = accMs;
      } else {
        break;
      }
    }

    accMs = 0;
    for (let f = 0; f < frames.length; f++) {
      accMs += frames[f].durMs;
      if (accMs >= trimEndTargetMs) {
        endFrame = Math.max(startFrame + 1, f + 1);
        break;
      }
    }

    if (startFrame >= endFrame) {
      startFrame = 0;
      endFrame = frames.length;
      trimmedLeadMs = 0;
    }

    const sliceStart = frames[startFrame].start;
    const sliceEnd = frames[endFrame - 1].end;
    segments.push(clip.audio.subarray(sliceStart, sliceEnd));

    let keptDurMs = 0;
    for (let f = startFrame; f < endFrame; f++) keptDurMs += frames[f].durMs;

    for (const b of clip.boundaries) {
      mergedBoundaries.push({
        t: Math.max(0, Math.round(cumulativeMs + b.t - trimmedLeadMs)),
        d: b.d,
        text: b.text,
      });
    }
    cumulativeMs += keptDurMs;
  }

  const totalBytes = segments.reduce((s, seg) => s + seg.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const seg of segments) {
    out.set(seg, pos);
    pos += seg.byteLength;
  }
  return { audio: out, boundaries: mergedBoundaries };
}

async function synthesizeSmart(
  text: string,
  voice: string,
  rate: number,
  withTimings = false
): Promise<{ audio: Uint8Array; boundaries: WordBoundary[] }> {
  const spans = splitMixedLanguageSpans(text, voice);
  if (spans.length <= 1) {
    const target = spans[0] || { text, voice };
    return await synthesizeEdgeTls(target.text, target.voice, rate, withTimings);
  }

  // 并行合成中英片段（并发上限 4，避免瞬时打满 Edge WebSocket）
  const results: Array<{ audio: Uint8Array; boundaries: WordBoundary[] }> = new Array(spans.length);
  const concurrency = Math.min(4, spans.length);
  let nextIdx = 0;

  try {
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          const current = nextIdx++;
          if (current >= spans.length) break;
          const span = spans[current];
          // 始终开启 wordBoundary 以便按时间戳精准裁剪中英拼接静音
          results[current] = await synthesizeEdgeTls(span.text, span.voice, rate, true);
        }
      })
    );
    return spliceMp3Clips(results);
  } catch (_) {
    // 任一子片段失败时降级回单段合成，确保朗读不中断
    return await synthesizeEdgeTls(text, voice, rate, withTimings);
  }
}

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_HOST = "speech.platform.bing.com";
const EDGE_PATH = "/consumer/speech/synthesize/readaloud/edge/v1";
const EDGE_COPYRIGHT = "Copyright (C) Microsoft Corporation. All rights reserved.";
const SWAP_FIRST_WORD = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
const SWAP_SECOND_WORD = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
const MIX_FIRST_WORD = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND_WORD = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

function swapHalves(value: number) {
  return ((value << 16) | (value >>> 16)) >>> 0;
}
function swapTerm(word: number, key: number, m: typeof SWAP_FIRST_WORD) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord);
  const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
  return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
}
function swapAndMultiply(value: number, multipliers: number[]) {
  for (const m of multipliers) value = Math.imul(swapHalves(value), m) >>> 0;
  return value;
}
function cs64(message: Uint8Array, digest: Uint8Array) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
  const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0, lastSwap = 0, mix = 0, mixSum = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true);
    const secondWord = words.getUint32(offset + 4, true);
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST_WORD);
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND_WORD);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST_WORD);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND_WORD);
    mixSum = (mixSum + mix) >>> 0;
  }
  const checksum = new Uint8Array(8);
  const cv = new DataView(checksum.buffer);
  cv.setUint32(0, lastSwap ^ mix, true);
  cv.setUint32(4, swapSum ^ mixSum, true);
  return checksum;
}
function toUpperHex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
async function generateSecMsGec() {
  const ticks = Math.floor(Date.now() / 1000) + 11644473600;
  const rounded = ticks - (ticks % 300);
  const windowsTicks = rounded * 10000000;
  const message = new TextEncoder().encode(EDGE_COPYRIGHT + `${windowsTicks}${TRUSTED_CLIENT_TOKEN}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", message));
  return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
}
function randomHex(bytes: number) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}
function escapeXml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function findBytes(haystack: Uint8Array, needle: Uint8Array) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
function encodeWsTextFrame(text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  const mask = new Uint8Array(4);
  crypto.getRandomValues(mask);
  let headerLen = 6;
  if (payload.length >= 126 && payload.length < 65536) headerLen = 8;
  else if (payload.length >= 65536) headerLen = 14;
  const frame = new Uint8Array(headerLen + payload.length);
  frame[0] = 0x81; // FIN + text frame
  let offset = 2;
  if (payload.length < 126) {
    frame[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    frame[1] = 0x80 | 126;
    frame[2] = (payload.length >> 8) & 0xff;
    frame[3] = payload.length & 0xff;
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    const view = new DataView(frame.buffer);
    view.setBigUint64(2, BigInt(payload.length), false);
    offset = 10;
  }
  frame.set(mask, offset);
  offset += 4;
  for (let i = 0; i < payload.length; i++) frame[offset + i] = payload[i] ^ mask[i & 3];
  return frame;
}

async function writeAll(conn: Deno.TlsConn, data: Uint8Array) {
  let written = 0;
  while (written < data.length) {
    written += await conn.write(data.subarray(written));
  }
}

interface WordBoundary {
  t: number;
  d: number;
  text: string;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function synthesizeEdgeTls(
  text: string,
  voice: string,
  rate: number,
  withTimings = false
): Promise<{ audio: Uint8Array; boundaries: WordBoundary[] }> {
  const secMsGec = await generateSecMsGec();
  const connId = randomHex(16);
  const reqId = randomHex(16);
  const query = `?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=2-143.0.3650.96&ConnectionId=${connId}`;

  const wsKeyBytes = new Uint8Array(16);
  crypto.getRandomValues(wsKeyBytes);
  const wsKey = btoa(String.fromCharCode(...wsKeyBytes));

  const conn = await Deno.connectTls({ hostname: EDGE_HOST, port: 443 });
  try {
    const handshake = [
      `GET ${EDGE_PATH}${query} HTTP/1.1`,
      `Host: ${EDGE_HOST}`,
      `Upgrade: websocket`,
      `Connection: Upgrade`,
      `Sec-WebSocket-Key: ${wsKey}`,
      `Sec-WebSocket-Version: 13`,
      `Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold`,
      `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`,
      `\r\n`,
    ].join("\r\n");
    await writeAll(conn, new TextEncoder().encode(handshake));

    const headerDelim = new TextEncoder().encode("\r\n\r\n");
    const audioDelim = new TextEncoder().encode("Path:audio\r\n");
    let buf = new Uint8Array(0);
    const tmp = new Uint8Array(16384);

    const readMore = async () => {
      const n = await conn.read(tmp);
      if (n === null) return false;
      const next = new Uint8Array(buf.length + n);
      next.set(buf);
      next.set(tmp.subarray(0, n), buf.length);
      buf = next;
      return true;
    };

    // Wait for HTTP 101 response
    let headerEnd = -1;
    while ((headerEnd = findBytes(buf, headerDelim)) === -1) {
      if (!(await readMore())) throw new Error("Closed during WS handshake");
    }
    const respHead = new TextDecoder().decode(buf.subarray(0, headerEnd));
    if (!respHead.startsWith("HTTP/1.1 101")) {
      throw new Error(`WS upgrade failed: ${respHead.split("\r\n")[0]}`);
    }
    buf = buf.subarray(headerEnd + 4);

    // Send speech.config and ssml
    const pct = Math.round((Math.min(2, Math.max(0.5, rate)) - 1) * 100);
    const rateStr = `${pct >= 0 ? "+" : ""}${pct}%`;
    const langMatch = voice.match(/^[a-z]{2}-[A-Z]{2}/);
    const lang = langMatch ? langMatch[0] : (/^en-/i.test(voice) ? "en-US" : "zh-CN");
    const normalizedText = /^en-/i.test(voice)
      ? text
          .replace(/[，、]/g, ", ")
          .replace(/：/g, ": ")
          .replace(/；/g, "; ")
          .replace(/。/g, ". ")
          .replace(/！/g, "! ")
          .replace(/？/g, "? ")
          .replace(/\s{2,}/g, " ")
          .trim()
      : text;
    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}"><prosody rate="${rateStr}" pitch="+0Hz" volume="+0%">${escapeXml(normalizedText)}</prosody></voice></speak>`;

    await writeAll(
      conn,
      encodeWsTextFrame(
        `Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"${withTimings ? "true" : "false"}"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`
      )
    );
    await writeAll(
      conn,
      encodeWsTextFrame(`X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`)
    );

    // Read WebSocket frames until Path:turn.end
    const audioChunks: Uint8Array[] = [];
    const boundaries: WordBoundary[] = [];
    const decoder = new TextDecoder();
    while (true) {
      while (buf.length < 2) {
        if (!(await readMore())) break;
      }
      if (buf.length < 2) break;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let payloadLen = buf[1] & 0x7f;
      let off = 2;
      if (payloadLen === 126) {
        while (buf.length < 4) if (!(await readMore())) break;
        payloadLen = (buf[2] << 8) | buf[3];
        off = 4;
      } else if (payloadLen === 127) {
        while (buf.length < 10) if (!(await readMore())) break;
        const dv = new DataView(buf.buffer, buf.byteOffset + 2, 8);
        payloadLen = Number(dv.getBigUint64(0, false));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      const frameLen = off + maskLen + payloadLen;
      while (buf.length < frameLen) {
        if (!(await readMore())) break;
      }
      if (buf.length < frameLen) break;
      const payload = buf.slice(off + maskLen, frameLen);
      buf = buf.subarray(frameLen);

      if (opcode === 0x8) break; // close
      if (opcode === 0x1) {
        const msg = decoder.decode(payload);
        if (withTimings && msg.includes("Path:audio.metadata")) {
          const jsonStart = msg.indexOf("\r\n\r\n");
          if (jsonStart !== -1) {
            try {
              const meta = JSON.parse(msg.slice(jsonStart + 4));
              for (const item of meta?.Metadata || []) {
                if (item?.Type === "WordBoundary" && item?.Data?.text?.Text) {
                  boundaries.push({
                    t: Math.round(Number(item.Data.Offset || 0) / 10000),
                    d: Math.round(Number(item.Data.Duration || 0) / 10000),
                    text: String(item.Data.text.Text),
                  });
                }
              }
            } catch (_) {}
          }
        }
        if (msg.includes("Path:turn.end")) break;
      } else if (opcode === 0x2) {
        const idx = findBytes(payload, audioDelim);
        if (idx !== -1) {
          const audio = payload.subarray(idx + audioDelim.length);
          if (audio.byteLength > 0) audioChunks.push(audio);
        }
      }
    }

    const total = audioChunks.reduce((s, c) => s + c.byteLength, 0);
    if (!total) throw new Error("Empty audio stream");
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of audioChunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return { audio: out, boundaries };
  } finally {
    try { conn.close(); } catch (_) {}
  }
}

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

  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers });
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
    const rate = Number.isFinite(rateNum) ? Math.min(2, Math.max(0.5, rateNum)) : 1;

    const withTimings = Boolean(body?.withTimings);
    const { audio, boundaries } = await synthesizeSmart(text, voice, rate, withTimings);
    if (withTimings) {
      return new Response(
        JSON.stringify({ audioBase64: uint8ToBase64(audio), boundaries }),
        {
          status: 200,
          headers: {
            ...headers,
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=3600",
          },
        }
      );
    }
    return new Response(audio, {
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
