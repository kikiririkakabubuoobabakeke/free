/**
 * 本物の Ollama と、音声・画像を読めるモデル（Gemma 4 E4B など）で、動画の読み取りとタグ付けを確かめる。
 * GitHub Actions の「動画の読み取りを本物のエンジンで確かめる」で動かす。
 * 環境変数 OLLAMA_LIVE_URL が無ければ飛ばす（ふだんの npm test では動かない）。
 *
 * LIVE_MEDIA_DIR に、次のファイルを置いておく:
 * - ja.wav / en.wav: 16kHz・モノラル・16bit の話し声（日本語・英語）
 * - red.jpg / blue.jpg: 単色の画像
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LlmClient, type Fetcher, type LlmConfig } from "../src/llm/client";
import { ENTRY_SCHEMA, entryMessages, validateEntryAnalysis } from "../src/llm/prompts";
import { cleanTranscript, sceneMessages, transcribeMessages, writeVideoDiary } from "../src/llm/video";
import { loadedModels, unloadModel } from "../src/llm/engine";

const URL_ = process.env.OLLAMA_LIVE_URL ?? "";
const DIR = process.env.LIVE_MEDIA_DIR ?? "";
const MODEL = process.env.LIVE_MODEL ?? "gemma4:e4b-it-q4_K_M";
const live = !!URL_ && !!DIR;

const config: LlmConfig = {
  mode: "remote",
  url: URL_,
  model: MODEL,
  enabled: true,
  contextLength: 16384,
  share: false,
  autoCreateTags: false,
  autoEvents: true,
  videoModel: "",
};

const fetcher: Fetcher = (input, init) => fetch(input, init);
const b64 = (name: string) => readFileSync(join(DIR, name)).toString("base64");
/** WAV の長さ（秒） */
const seconds = (name: string) => {
  const buf = readFileSync(join(DIR, name));
  return buf.readUInt32LE(40) / (buf.readUInt32LE(24) * 2);
};

describe.skipIf(!live)("本物のエンジンでの読み取り", () => {
  const client = new LlmClient(config, fetcher, "10m");

  it("使い終わったモデルは、keep_alive: 0 でメモリから下ろせる", async () => {
    await client.chatText([{ role: "user", content: "「はい」とだけ答えてください。" }], { temperature: 0 });
    const before = await loadedModels(fetcher, URL_);
    await unloadModel(fetcher, URL_, MODEL);
    let after = await loadedModels(fetcher, URL_);
    for (let i = 0; i < 20 && after.length; i++) {
      await new Promise((r) => setTimeout(r, 500));
      after = await loadedModels(fetcher, URL_);
    }
    console.log(`[メモリ] 下ろす前: ${before.join("、")} → 下ろした後: ${after.join("、") || "なし"}`);
    expect(before.some((m) => m.startsWith("gemma4"))).toBe(true);
    expect(after).toEqual([]);
  }, 600_000);

  it("日本語の話し声（WAV）を、Ollama の images に入れて渡すと書き起こせる", async () => {
    const text = cleanTranscript(await client.chatText(transcribeMessages({ start: 0, end: seconds("ja.wav"), data: b64("ja.wav") }), { temperature: 0 }));
    console.log(`[書き起こし・日本語] ${text}`);
    expect(text.length).toBeGreaterThan(5);
    expect(/散歩|パン|川/.test(text)).toBe(true);
  }, 600_000);

  it("英語の話し声も書き起こせる", async () => {
    const text = cleanTranscript(await client.chatText(transcribeMessages({ start: 0, end: seconds("en.wav"), data: b64("en.wav") }), { temperature: 0 }));
    console.log(`[書き起こし・英語] ${text}`);
    expect(/river|bread|bakery|川|パン/i.test(text)).toBe(true);
  }, 600_000);

  it("複数の場面（JPEG）を一度に見せると、映っているものを書ける", async () => {
    const note = await client.chatText(
      sceneMessages([
        { time: 0, width: 640, height: 360, data: b64("red.jpg") },
        { time: 5, width: 640, height: 360, data: b64("blue.jpg") },
      ]),
      { temperature: 0 },
    );
    console.log(`[場面] ${note}`);
    expect(/赤|red/i.test(note)).toBe(true);
    expect(/青|blue/i.test(note)).toBe(true);
  }, 600_000);

  it("話し声と場面から、その日の日記を書ける", async () => {
    const diary = await writeVideoDiary(client, {
      day: "2026-11-15",
      duration: 10,
      frames: [
        { time: 1, width: 640, height: 360, data: b64("red.jpg") },
        { time: 6, width: 640, height: 360, data: b64("blue.jpg") },
      ],
      audio: [{ start: 0, end: seconds("ja.wav"), data: b64("ja.wav") }],
    });
    console.log(`[日記] ${diary.title}\n${diary.body}`);
    expect(diary.title.length).toBeGreaterThan(0);
    expect(/散歩|パン|川/.test(diary.body)).toBe(true);
    // 本人が言っていない感想を足さない
    expect(/嬉し|うれし|楽しか|気持ち(が|の)?(良|よ)/.test(diary.body)).toBe(false);
  }, 900_000);

  it("日記のタグ付け：一覧にあるタグから、合うものを選ぶ", async () => {
    const existingTags = ["散歩", "仕事", "読書", "料理", "通院"];
    const source = {
      id: "x",
      day: "2026-11-15",
      title: "",
      body: "朝から川沿いを散歩した。帰りにパン屋でクロワッサンを買って、午後は家で小説を読んだ。",
      structures: [],
      tags: [],
      content_at: 1,
    };
    const raw = await client.chatJson(entryMessages(source, existingTags), ENTRY_SCHEMA, { temperature: 0.2 });
    const result = validateEntryAnalysis(raw, { day: source.day, existingTags, attachedTags: [] });
    console.log(`[タグ] ${JSON.stringify(raw)} → 付ける: ${result.tags.join("、")}／候補: ${result.tag_ideas.join("、")}`);
    expect(result.tags).toContain("散歩");
    expect(result.tags).toContain("読書");
    expect(result.tags).not.toContain("通院");
  }, 600_000);

  it("その日にあった出来事：「今日バイトした…」から「バイト」を取り出し、差し入れのクッキーは入れない", async () => {
    const source = {
      id: "y",
      day: "2026-12-02",
      title: "",
      body: "今日バイトした。大変だったけど田中さんの差し入れのクッキーが美味しかった。",
      structures: [],
      tags: [],
      content_at: 1,
    };
    const raw = await client.chatJson(entryMessages(source, []), ENTRY_SCHEMA, { temperature: 0.2 });
    const result = validateEntryAnalysis(raw, { day: source.day, existingTags: [], attachedTags: [] });
    console.log(`[出来事] ${JSON.stringify(result.events)}`);
    expect(result.events.map((e) => e.title)).toContain("バイト");
    expect(result.events.some((e) => /クッキー|差し入れ/.test(e.title))).toBe(false);
  }, 600_000);
});
