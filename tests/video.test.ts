import { describe, expect, it } from "vitest";
import { LlmClient, type Fetcher, type LlmConfig } from "../src/llm/client";
import { cleanTranscript, composeMessages, validateDiary, writeVideoDiary, type VideoMaterial } from "../src/llm/video";
import {
  AUDIO_CHUNK_MAX,
  AUDIO_RATE,
  audioChunks,
  creationTimeFromMoov,
  encodeWav,
  frameTimes,
  readCreationTime,
  resample,
  splitPoints,
} from "../src/video/extract";

const config: LlmConfig = {
  mode: "remote",
  url: "http://192.168.1.20:11434",
  model: "gemma4:e4b-it-q4_K_M",
  enabled: true,
  contextLength: 16384,
  share: false,
  autoCreateTags: false,
  autoEvents: true,
  videoModel: "",
};

/** MP4 の箱を作る */
function box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function mvhd(seconds: number, version: 0 | 1 = 0): Uint8Array {
  const body = new Uint8Array(version === 1 ? 112 : 100);
  const view = new DataView(body.buffer);
  view.setUint8(0, version);
  if (version === 1) view.setBigUint64(4, BigInt(seconds));
  else view.setUint32(4, seconds);
  return box("mvhd", body);
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
};

/** 2026-11-20 10:30:00 UTC を、1904年1月1日からの秒にする */
const SHOT = (Date.UTC(2026, 10, 20, 10, 30) - Date.UTC(1904, 0, 1)) / 1000;

describe("動画の撮影日時", () => {
  it("moov の mvhd から作成時刻を読む（版0・版1）", () => {
    expect(creationTimeFromMoov(new DataView(mvhd(SHOT).buffer))!.toISOString()).toBe("2026-11-20T10:30:00.000Z");
    expect(creationTimeFromMoov(new DataView(mvhd(SHOT, 1).buffer))!.toISOString()).toBe("2026-11-20T10:30:00.000Z");
    // 0 や、時計の合っていない機器の古すぎる値は使わない
    expect(creationTimeFromMoov(new DataView(mvhd(0).buffer))).toBeNull();
    expect(creationTimeFromMoov(new DataView(mvhd(60).buffer))).toBeNull();
  });

  it("moov がファイルの末尾にあっても（iPhone の動画など）、先頭の箱を飛ばして読む", async () => {
    const file = new Blob([
      concat(box("ftyp", new Uint8Array(16)), box("mdat", new Uint8Array(200_000)), box("moov", concat(mvhd(SHOT), box("trak", new Uint8Array(40))))),
    ]);
    expect((await readCreationTime(file))!.toISOString()).toBe("2026-11-20T10:30:00.000Z");
    expect(await readCreationTime(new Blob([new Uint8Array(100)]))).toBeNull();
    expect(await readCreationTime(new Blob(["not a video"]))).toBeNull();
  });
});

describe("動画の音声", () => {
  /** 話し声のかわりの音（seconds 秒）。silentAt の前後0.5秒は無音にする */
  function tone(seconds: number, silentAt: number[] = []): Float32Array {
    const s = new Float32Array(seconds * AUDIO_RATE);
    for (let i = 0; i < s.length; i++) {
      const t = i / AUDIO_RATE;
      s[i] = silentAt.some((x) => Math.abs(t - x) < 0.5) ? 0 : 0.3 * Math.sin(2 * Math.PI * 220 * t);
    }
    return s;
  }

  it("30秒を超える音声は、24〜30秒の間のいちばん静かなところで区切る", () => {
    const points = splitPoints(tone(70, [27, 55]));
    expect(points[0]).toBe(0);
    expect(points[points.length - 1]).toBe(70 * AUDIO_RATE);
    for (let i = 1; i < points.length; i++) expect(points[i] - points[i - 1]).toBeLessThanOrEqual(AUDIO_CHUNK_MAX * AUDIO_RATE);
    expect(Math.abs(points[1] / AUDIO_RATE - 27)).toBeLessThan(0.5);
    expect(Math.abs(points[2] / AUDIO_RATE - 55)).toBeLessThan(0.5);
    // 静かなところが無くても、30秒で区切る
    expect(splitPoints(tone(65)).map((p) => p / AUDIO_RATE)).toEqual([0, 24.05, 48.1, 65]);
  });

  it("話していない区切りは除き、16kHz・モノラルの WAV にする", () => {
    const samples = new Float32Array(50 * AUDIO_RATE);
    samples.set(tone(20)); // 始めの20秒だけ音があり、あとは無音
    const chunks = audioChunks(samples);
    expect(chunks).toHaveLength(1);
    const wav = Uint8Array.from(atob(chunks[0].data), (c) => c.charCodeAt(0));
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(wav.length - 44);
    expect(chunks[0].end - chunks[0].start).toBeLessThanOrEqual(30);
  });

  it("WAV の値は -1〜1 を 16bit に直す", () => {
    const wav = encodeWav(Float32Array.from([0, 1, -1, 2]));
    const view = new DataView(wav.buffer);
    expect([0, 1, 2, 3].map((i) => view.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 32767]);
  });

  it("周波数の変換と、場面を取り出す時刻", () => {
    expect(resample(Float32Array.from([0, 1, 0, 1]), 32000, 16000)).toEqual(Float32Array.from([0, 0]));
    expect(frameTimes(60, 4)).toEqual([7.5, 22.5, 37.5, 52.5]);
    expect(frameTimes(2, 16)).toHaveLength(2);
    expect(frameTimes(NaN, 4)).toEqual([0]);
  });
});

describe("動画から日記を書く", () => {
  const material: VideoMaterial = {
    day: "2026-11-20",
    duration: 50,
    frames: Array.from({ length: 10 }, (_, i) => ({ time: i * 5, width: 64, height: 36, data: `frame${i}` })),
    audio: [
      { start: 0, end: 28, data: "UklGRmFrZTE=" },
      { start: 28, end: 50, data: "UklGRmFrZTI=" },
    ],
  };

  function fakeOllama() {
    const chats: { messages: { role: string; content: string; images?: string[] }[]; format?: unknown; num_ctx?: number }[] = [];
    const fetcher: Fetcher = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
      if (path === "/api/version") return json({ version: "0.35.1" });
      if (path === "/api/tags") return json({ models: [{ name: "gemma4:e4b-it-q4_K_M" }] });
      const body = JSON.parse(String(init!.body));
      chats.push({ messages: body.messages, format: body.format, num_ctx: body.options?.num_ctx });
      const last = body.messages[body.messages.length - 1];
      let content: string;
      if (last.images?.[0] === "UklGRmFrZTE=") content = "今日は朝から川沿いを散歩しました。";
      else if (last.images?.[0] === "UklGRmFrZTI=") content = "（なし）";
      else if (last.images?.length) content = `${last.images.length}枚: 川と橋が映っている`;
      else content = JSON.stringify({ title: "川沿いの散歩", body: "朝から川沿いを散歩した。\n\n橋の上から川を眺めた。" });
      return json({ message: { role: "assistant", content }, done: true });
    };
    return { fetcher, chats };
  }

  it("音声は区切りごとに書き起こし、場面は8枚ずつ見せ、最後に日記として清書させる", async () => {
    const server = fakeOllama();
    const steps: string[] = [];
    const diary = await writeVideoDiary(new LlmClient(config, server.fetcher), material, (s) => steps.push(s.step));
    expect(diary).toMatchObject({ title: "川沿いの散歩", body: "朝から川沿いを散歩した。\n橋の上から川を眺めた。" });
    // 話していなかった区切り（なし）は、書き起こしから除く
    expect(diary.transcript).toEqual([{ start: 0, text: "今日は朝から川沿いを散歩しました。" }]);
    expect(server.chats).toHaveLength(5);
    // 音声は1区切りずつ、Ollama の images に WAV のまま渡し、形は指定しない
    expect(server.chats[0].messages[1].images).toEqual(["UklGRmFrZTE="]);
    expect(server.chats[0].format).toBeUndefined();
    expect(server.chats[2].messages[1].images).toHaveLength(8);
    expect(server.chats[3].messages[1].images).toHaveLength(2);
    // 清書には、日付・時刻つきの書き起こし・場面のメモを渡し、JSON の形を指定する
    const compose = server.chats[4];
    expect(compose.format).toMatchObject({ required: ["title", "body"] });
    expect(compose.messages[1].content).toContain("2026年11月20日（金）");
    expect(compose.messages[1].content).toContain("[0:00] 今日は朝から川沿いを散歩しました。");
    expect(compose.messages[1].content).toContain("川と橋が映っている");
    expect(compose.num_ctx).toBe(16384);
    expect(steps).toEqual(["transcribe", "transcribe", "scenes", "scenes", "compose"]);
  });

  it("OpenAI 互換のサーバーでは、画像や音声を読ませられないと知らせる", async () => {
    const fetcher: Fetcher = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/models") return new Response(JSON.stringify({ data: [{ id: "m" }] }), { status: 200 });
      return new Response("not found", { status: 404 });
    };
    await expect(writeVideoDiary(new LlmClient(config, fetcher), material)).rejects.toMatchObject({ kind: "config" });
  });

  it("やめると、その時点で止まる", async () => {
    const server = fakeOllama();
    const abort = new AbortController();
    const client = new LlmClient(config, async (input, init) => {
      if (String(input).endsWith("/api/chat")) abort.abort();
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return server.fetcher(input, init);
    });
    await expect(writeVideoDiary(client, material, undefined, abort.signal)).rejects.toThrow("やめました");
  });

  it("書き起こしと清書の出力を整える", () => {
    expect(cleanTranscript("書き起こし：今日は晴れ。")).toBe("今日は晴れ。");
    expect(cleanTranscript("（なし）")).toBe("");
    expect(cleanTranscript("なし。")).toBe("");
    expect(validateDiary({ title: "  題  ".repeat(20), body: "一段落目。\n\n\n  二段落目。  " })).toEqual({
      title: [..."題 題 題 題 題 題 題 題 題 題 題 題 題 題 題 題 題 題 題 題"].slice(0, 30).join(""),
      body: "一段落目。\n二段落目。",
    });
    expect(validateDiary(null)).toEqual({ title: "", body: "" });
    expect(composeMessages("2026-11-20", [], "")[1].content).toContain("（話し声なし）");
  });
});

describe("アプリの中での撮影", () => {
  it("録画の形式は、MP4 を先に、使えなければ WebM を選ぶ", async () => {
    const { pickMimeType } = await import("../src/ui/VideoRecorder");
    expect(pickMimeType(() => true)).toBe("video/mp4;codecs=avc1,mp4a.40.2");
    expect(pickMimeType((t) => t.startsWith("video/webm"))).toBe("video/webm;codecs=vp9,opus");
    expect(pickMimeType((t) => t === "video/webm")).toBe("video/webm");
    expect(pickMimeType(() => false)).toBe("");
    expect(pickMimeType(() => { throw new Error("x"); })).toBe("");
  });
});

describe("カメラとマイクの許可", () => {
  it("許可し直す場所を、端末ごとに案内する", async () => {
    const { settingsHint, accessLabel } = await import("../src/ui/mediaPermission");
    expect(settingsHint("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toContain("システム設定");
    expect(settingsHint("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131")).toContain("プライバシーとセキュリティ");
    expect(settingsHint("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toContain("iPhone");
    expect(settingsHint("Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toContain("権限");
    expect(accessLabel("granted")).toBe("許可済み");
    expect(accessLabel("missing")).toBe("見つかりません");
  });
});
