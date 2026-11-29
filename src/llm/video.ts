/**
 * 動画から日記を書く。音声と場面を読める LLM（Gemma 4 の E2B / E4B など）に、次の順で頼む。
 *
 * 1. 音声の区切りごとに書き起こす（1回に30秒まで）
 * 2. 場面（静止画）をまとめて見せ、何が映っているかを短く書かせる
 * 3. 書き起こしと場面のメモから、その日の日記として清書させる（決まった形の JSON）
 *
 * LLM の出力は信用せず、長さや形を確かめてから使う。
 */
import type { AudioChunk, VideoFrame } from "../video/extract";
import { LlmError, type ChatMessage, type LlmClient } from "./client";
import { japaneseDate } from "./prompts";

export interface VideoMaterial {
  /** 日記の日付（YYYY-MM-DD） */
  day: string;
  duration: number;
  frames: VideoFrame[];
  audio: AudioChunk[];
}

export interface VideoDiary {
  title: string;
  body: string;
  /** 書き起こし（時刻つき）。保存はしないが、確かめるのに使う */
  transcript: { start: number; text: string }[];
  scenes: string;
}

export type VideoStep =
  | { step: "transcribe"; done: number; total: number }
  | { step: "scenes"; done: number; total: number }
  | { step: "compose" };

/** 1回に見せる場面の数 */
const FRAMES_PER_CALL = 8;
/** 清書に渡す書き起こしの上限（字） */
const TRANSCRIPT_LIMIT = 12_000;
const NOTHING = "（なし）";

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function transcribeMessages(chunk: AudioChunk): ChatMessage[] {
  return [
    {
      role: "system",
      content: "あなたは音声の書き起こし係です。聞こえたとおりに書き起こし、書き起こした文だけを返してください。説明や前置きは書かないでください。",
    },
    {
      role: "user",
      content: [
        "この音声で話されていることを、話されている言葉のまま書き起こしてください。",
        "- 日本語なら日本語で、句読点を付けて読みやすく。えー・あの などの言いよどみは省いてかまいません。",
        `- 人の話し声が無い・聞き取れないときは「${NOTHING}」とだけ返してください。`,
      ].join("\n"),
      images: [chunk.data],
    },
  ];
}

export function sceneMessages(frames: VideoFrame[]): ChatMessage[] {
  return [
    {
      role: "system",
      content: "あなたは、日記の材料にするために動画の場面を記録する係です。映っているものだけを書き、推測で話を作らないでください。",
    },
    {
      role: "user",
      content: [
        `これは1本の動画から時刻順に取り出した ${frames.length} 枚の場面です（${frames.map((f) => clock(f.time)).join("、")}）。`,
        "それぞれの場面に何が映っているか（場所・人・もの・していること）を、時刻順に1行ずつ、短い日本語で書いてください。",
        "同じような場面が続くときはまとめてかまいません。",
      ].join("\n"),
      images: frames.map((f) => f.data),
    },
  ];
}

export const DIARY_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    body: { type: "string" },
  },
  required: ["title", "body"],
  additionalProperties: false,
};

export function composeMessages(day: string, transcript: { start: number; text: string }[], scenes: string): ChatMessage[] {
  let spoken = transcript.map((t) => `[${clock(t.start)}] ${t.text}`).join("\n");
  if (spoken.length > TRANSCRIPT_LIMIT) spoken = `${spoken.slice(0, TRANSCRIPT_LIMIT)}\n（以下略）`;
  return [
    {
      role: "system",
      content: [
        "あなたは、本人が撮った動画をもとに、本人の日記を清書する係です。指定された形のJSONだけを返してください。",
        "- 書き起こしと場面のメモに無い出来事・気持ち・人物を作らないでください。",
        "- 本人が言っていない感想（楽しかった・嬉しかった・気持ちよかった など）を足さないでください。",
        "- 評価・助言・説教はしないでください。",
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `日記の日付: ${japaneseDate(day)}`,
        "動画の音声の書き起こし（[分:秒] は動画の中の時刻）:",
        '"""',
        spoken || "（話し声なし）",
        '"""',
        "動画に映っていた場面のメモ:",
        '"""',
        scenes || "（なし）",
        '"""',
        "",
        "この日に本人が書いた日記として清書してください。",
        "body: 本人の一人称で、話した内容を時間の流れに沿って書く。話した言葉をできるだけそのまま使い、言いよどみや言い直しだけを整える。口調（です・ます／だ・である、一人称の呼び方）は話し方に合わせる。気持ちは本人が話したものだけを書く。場面のメモは、話の内容を補う範囲でだけ使う。段落の間は改行。",
        "title: 日記の題（20字以内）。",
      ].join("\n"),
    },
  ];
}

function oneLine(v: unknown): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

/** 書き起こしの出力を整える。話していなければ空文字。 */
export function cleanTranscript(text: string): string {
  const t = text
    .replace(/^```[a-z]*\n?|```$/g, "")
    .replace(/^(書き起こし|文字起こし)[:：]\s*/u, "")
    .trim();
  if (!t || t === NOTHING || /^[（(]?(なし|無し|聞き取れません|音声なし)[）)]?[。.]?$/u.test(t)) return "";
  return t.slice(0, 4000);
}

export function validateDiary(raw: unknown): { title: string; body: string } {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const body =
    typeof o.body === "string"
      ? o.body
          .split(/\n+/)
          .map((p) => p.replace(/[ \t　]+/g, " ").trim())
          .filter(Boolean)
          .join("\n")
          .slice(0, 8000)
      : "";
  const title = [...oneLine(o.title)].slice(0, 30).join("");
  return { title, body };
}

/** 動画の材料から日記を書く */
export async function writeVideoDiary(
  client: LlmClient,
  material: VideoMaterial,
  onStep: (s: VideoStep) => void = () => undefined,
  signal?: AbortSignal,
): Promise<VideoDiary> {
  const transcript: { start: number; text: string }[] = [];
  for (let i = 0; i < material.audio.length; i++) {
    onStep({ step: "transcribe", done: i, total: material.audio.length });
    const chunk = material.audio[i];
    const text = cleanTranscript(await client.chatText(transcribeMessages(chunk), { temperature: 0, signal }));
    if (text) transcript.push({ start: chunk.start, text });
  }

  const sceneNotes: string[] = [];
  const batches: VideoFrame[][] = [];
  for (let i = 0; i < material.frames.length; i += FRAMES_PER_CALL) batches.push(material.frames.slice(i, i + FRAMES_PER_CALL));
  for (let i = 0; i < batches.length; i++) {
    onStep({ step: "scenes", done: i, total: batches.length });
    const note = (await client.chatText(sceneMessages(batches[i]), { temperature: 0.2, signal })).trim();
    if (note) sceneNotes.push(note.slice(0, 3000));
  }
  const scenes = sceneNotes.join("\n");

  if (!transcript.length && !scenes) throw new LlmError("parse", "動画から、話し声も場面も読み取れませんでした");
  onStep({ step: "compose" });
  const diary = validateDiary(await client.chatJson(composeMessages(material.day, transcript, scenes), DIARY_SCHEMA, { temperature: 0.2, signal }));
  if (!diary.body) throw new LlmError("parse", "LLMの出力に、日記の本文が入っていませんでした");
  return { ...diary, transcript, scenes };
}
