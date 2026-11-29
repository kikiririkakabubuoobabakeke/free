/**
 * 動画ファイルから、LLM に読ませる材料を取り出す（画面側＝WebView の中で行う）。
 *
 * - 撮影日時: MP4 / MOV の moov → mvhd にある作成時刻（1904年1月1日からの秒、UTC）
 * - 場面: <video> を少しずつ進めて canvas に写し、JPEG にする
 * - 音声: WebAudio で読み、16kHz・モノラルにして、30秒以内に区切った WAV にする
 *   （Gemma 4 の E2B / E4B が一度に読める音声は30秒まで）
 */

/** 音声の1区切りの長さの上限（秒） */
export const AUDIO_CHUNK_MAX = 30;
/** 区切りを探し始める位置（秒）。ここから上限までの間で、いちばん静かなところで区切る。 */
const AUDIO_CHUNK_SEARCH = 24;
export const AUDIO_RATE = 16_000;
/** これより静かな区切り（RMS）は、話していないとみなして読ませない */
const SILENCE_RMS = 0.004;
/** 音声を読む動画の大きさの上限（丸ごと読み込むため） */
const AUDIO_FILE_LIMIT = 1_500_000_000;

export interface VideoFrame {
  /** 動画の先頭からの秒 */
  time: number;
  width: number;
  height: number;
  /** JPEG の base64（data: の頭は付けない） */
  data: string;
}

export interface AudioChunk {
  start: number;
  end: number;
  /** 16kHz・モノラル・16bit の WAV の base64 */
  data: string;
}

// ---------------------------------------------------------------- 撮影日時

const EPOCH_1904 = Date.UTC(1904, 0, 1);

/** MP4 / MOV の箱（box / atom）を順に読む */
function* boxes(view: DataView, start: number, end: number): Generator<{ type: string; start: number; body: number; end: number }> {
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5), view.getUint8(pos + 6), view.getUint8(pos + 7));
    let body = pos + 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = Number(view.getBigUint64(pos + 8));
      body = pos + 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < 8 || pos + size > end) return;
    yield { type, start: pos, body, end: pos + size };
    pos += size;
  }
}

/** moov の中身（mvhd を含む部分）から、作成時刻を読む。読めなければ null。 */
export function creationTimeFromMoov(moov: DataView): Date | null {
  for (const box of boxes(moov, 0, moov.byteLength)) {
    if (box.type !== "mvhd") continue;
    const version = moov.getUint8(box.body);
    const seconds = version === 1 ? Number(moov.getBigUint64(box.body + 4)) : moov.getUint32(box.body + 4);
    if (!seconds) return null;
    const date = new Date(EPOCH_1904 + seconds * 1000);
    // 時計の合っていない機器の値（2000年より前・未来）は信用しない
    if (date.getUTCFullYear() < 2000 || date.getTime() > Date.now() + 86_400_000) return null;
    return date;
  }
  return null;
}

/** 動画の撮影日時。MP4 / MOV でなかったり、書かれていなければ null。 */
export async function readCreationTime(file: Blob): Promise<Date | null> {
  try {
    let pos = 0;
    // 先頭の階層の箱を、頭（16バイト）だけ読んで飛ばしながら moov を探す
    for (let i = 0; i < 64 && pos + 8 <= file.size; i++) {
      const head = new DataView(await file.slice(pos, pos + 16).arrayBuffer());
      let size = head.getUint32(0);
      const type = String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7));
      let body = pos + 8;
      if (size === 1 && head.byteLength >= 16) {
        size = Number(head.getBigUint64(8));
        body = pos + 16;
      } else if (size === 0) {
        size = file.size - pos;
      }
      if (size < 8) return null;
      if (type === "moov") {
        const length = Math.min(pos + size, file.size) - body;
        if (length > 64_000_000) return null;
        return creationTimeFromMoov(new DataView(await file.slice(body, body + length).arrayBuffer()));
      }
      pos += size;
    }
  } catch {
    // 読めない形式
  }
  return null;
}

/** 端末の暦での日付（YYYY-MM-DD） */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------- 場面

function waitFor(target: EventTarget, event: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("動画の読み込みが時間内に終わりませんでした"));
    }, timeoutMs);
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("この動画は再生できない形式です"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      target.removeEventListener(event, onEvent);
      target.removeEventListener("error", onError);
    };
    target.addEventListener(event, onEvent, { once: true });
    target.addEventListener("error", onError, { once: true });
  });
}

/** 場面を取り出す時刻。動画全体から、間をそろえて count 枚。 */
export function frameTimes(duration: number, count: number): number[] {
  if (!(duration > 0)) return [0];
  const n = Math.max(1, Math.min(count, Math.ceil(duration)));
  return Array.from({ length: n }, (_, i) => Math.min(duration - 0.05, ((i + 0.5) / n) * duration));
}

/** 動画の長さ（秒）と、間をそろえて取り出した場面 */
export async function extractFrames(
  file: Blob,
  opts: { count: number; maxSide: number; quality?: number; signal?: AbortSignal },
): Promise<{ duration: number; frames: VideoFrame[] }> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;
  try {
    await waitFor(video, "loadeddata", 60_000);
    let duration = video.duration;
    if (!Number.isFinite(duration)) {
      // 長さが書かれていない動画（一部の WebM）は、末尾まで飛ばして長さを知る
      video.currentTime = 1e9;
      await waitFor(video, "seeked", 60_000);
      duration = video.duration;
    }
    const scale = Math.min(1, opts.maxSide / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("動画を処理できませんでした");
    const frames: VideoFrame[] = [];
    for (const time of frameTimes(duration, opts.count)) {
      if (opts.signal?.aborted) throw new DOMException("やめました", "AbortError");
      video.currentTime = time;
      await waitFor(video, "seeked", 30_000);
      ctx.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", opts.quality ?? 0.8);
      frames.push({ time, width, height, data: dataUrl.slice(dataUrl.indexOf(",") + 1) });
    }
    return { duration, frames };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------- 音声

/** 音声の区切り方（どこで区切るか）を決める。samples は 16kHz・モノラル。 */
export function splitPoints(samples: Float32Array, rate = AUDIO_RATE): number[] {
  const max = AUDIO_CHUNK_MAX * rate;
  const searchFrom = AUDIO_CHUNK_SEARCH * rate;
  const step = Math.round(rate / 10); // 0.1秒ごとの静かさを比べる
  const points = [0];
  let start = 0;
  while (samples.length - start > max) {
    let best = start + max;
    let bestEnergy = Infinity;
    for (let pos = start + searchFrom; pos + step <= start + max; pos += step) {
      let sum = 0;
      for (let i = pos; i < pos + step; i++) sum += samples[i] * samples[i];
      if (sum < bestEnergy) {
        bestEnergy = sum;
        best = pos + Math.round(step / 2);
      }
    }
    points.push(best);
    start = best;
  }
  points.push(samples.length);
  return points;
}

export function rms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** 16bit PCM の WAV（RIFF）にする */
export function encodeWav(samples: Float32Array, rate = AUDIO_RATE): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const text = (pos: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(pos + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // モノラル
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(binary);
}

/** 16kHz・モノラルの音声を、30秒以内の区切りの WAV にする。話していない区切りは除く。 */
export function audioChunks(samples: Float32Array, rate = AUDIO_RATE): AudioChunk[] {
  const points = splitPoints(samples, rate);
  const chunks: AudioChunk[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const part = samples.subarray(points[i], points[i + 1]);
    if (part.length < rate / 2 || rms(part) < SILENCE_RMS) continue;
    chunks.push({ start: points[i] / rate, end: points[i + 1] / rate, data: toBase64(encodeWav(part, rate)) });
  }
  return chunks;
}

/** 動画の音声を読み、16kHz・モノラルにする。音声が無い・読めない形式なら null。 */
export async function decodeAudio(file: Blob): Promise<Float32Array | null> {
  if (file.size > AUDIO_FILE_LIMIT) throw new Error("動画が大きすぎて、音声を読めません（1.5GB まで）");
  const buffer = await file.arrayBuffer();
  const Offline: typeof OfflineAudioContext | undefined =
    window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (!Offline) return null;
  let decoded: AudioBuffer;
  try {
    // decodeAudioData は、読んだ音声をこの入れ物の標本化周波数（16kHz）に直してくれる
    decoded = await new Offline(1, 1, AUDIO_RATE).decodeAudioData(buffer);
  } catch {
    return null;
  }
  if (!decoded.length) return null;
  if (decoded.sampleRate !== AUDIO_RATE) return resample(mixdown(decoded), decoded.sampleRate, AUDIO_RATE);
  return mixdown(decoded);
}

function mixdown(buffer: AudioBuffer): Float32Array {
  const out = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) out[i] += data[i] / buffer.numberOfChannels;
  }
  return out;
}

/** 直線で補う簡単な周波数の変換（decodeAudioData が直してくれなかったときだけ使う） */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const out = new Float32Array(Math.floor((samples.length * to) / from));
  const ratio = from / to;
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio;
    const j = Math.floor(x);
    const t = x - j;
    out[i] = (samples[j] ?? 0) * (1 - t) + (samples[j + 1] ?? samples[j] ?? 0) * t;
  }
  return out;
}
