import { useRef, useState } from "react";
import { LlmError } from "../llm/client";
import { videoModelOf } from "../llm/controller";
import type { VideoStep } from "../llm/video";
import { audioChunks, decodeAudio, extractFrames, localDay, readCreationTime, type VideoFrame } from "../video/extract";
import { PageHeader, toast } from "./bits";
import { go } from "./router";
import { canRecord, VideoRecorder } from "./VideoRecorder";
import { getApp, useAnalysisState } from "./store";

/** 場面を何枚取り出すか（5秒に1枚、4〜16枚） */
function frameCount(duration: number): number {
  return Math.max(4, Math.min(16, Math.round(duration / 5)));
}

/** 日記に写真として付ける場面（多くて3枚。始め・中ほど・終わりの側から） */
function pickPhotos(frames: VideoFrame[]): VideoFrame[] {
  if (frames.length <= 3) return frames;
  return [0, Math.floor(frames.length / 2), frames.length - 1].map((i) => frames[i]);
}

type Progress =
  | { stage: "frames" }
  | { stage: "audio" }
  | { stage: "llm"; step: VideoStep }
  | { stage: "save" };

function progressLabel(p: Progress): string {
  if (p.stage === "frames") return "場面を取り出しています";
  if (p.stage === "audio") return "音声を取り出しています";
  if (p.stage === "save") return "保存しています";
  const s = p.step;
  if (s.step === "transcribe") return `話した内容を書き起こしています（${s.done + 1} / ${s.total}）`;
  if (s.step === "scenes") return `映っているものを読み取っています（${s.done + 1} / ${s.total}）`;
  return "日記を書いています";
}

/** 動画から日記を書く：動画を選ぶと、話した内容と映っているものから、その日の日記を書く */
export function VideoDiaryPage() {
  const { repo, analysis } = getApp();
  const state = useAnalysisState();
  const [file, setFile] = useState<File | null>(null);
  const [recording, setRecording] = useState(false);
  const [day, setDay] = useState("");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<{ text: string; needsModel: boolean } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const usable = analysis.canUseVideo();
  const model = videoModelOf(state.config);

  const choose = async (picked: File | undefined) => {
    setError(null);
    if (!picked) return;
    setFile(picked);
    // 撮影日時が書かれていればその日、無ければファイルの日時の日
    const created = await readCreationTime(picked);
    setDay(localDay(created ?? new Date(picked.lastModified)));
  };

  const start = async () => {
    if (!file || !day) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setError(null);
    try {
      // 場面と音声は、片方だけ読めれば続ける（WebView によっては、動画の再生か音声の読み込みの一方ができない）
      setProgress({ stage: "frames" });
      let duration = 0;
      let frames: VideoFrame[] = [];
      try {
        const probe = await extractFrames(file, { count: 1, maxSide: 64, signal: abort.signal });
        ({ duration, frames } = await extractFrames(file, { count: frameCount(probe.duration), maxSide: 1024, signal: abort.signal }));
      } catch (e) {
        if (abort.signal.aborted) return;
        console.warn("場面を取り出せませんでした", e);
      }
      setProgress({ stage: "audio" });
      const samples = await decodeAudio(file).catch((e: unknown) => {
        console.warn("音声を読めませんでした", e);
        return null;
      });
      const audio = samples ? audioChunks(samples) : [];
      if (abort.signal.aborted) return;
      if (!frames.length && !samples) throw new Error("この動画は読めない形式です");
      if (!duration && samples) duration = samples.length / 16_000;
      const diary = await analysis.writeFromVideo(
        { day, duration, frames, audio },
        (step) => setProgress({ stage: "llm", step }),
        abort.signal,
      );
      setProgress({ stage: "save" });
      const id = await repo.createEntry(day);
      await repo.updateEntry(id, { title: diary.title, body: diary.body });
      for (const f of pickPhotos(frames)) await repo.addAttachment(id, { mime: "image/jpeg", width: f.width, height: f.height, data: f.data });
      // 書いた日記にも、すぐタグを付けにいく
      analysis.analyzeNow(id);
      toast(
        !samples
          ? "音声を読めなかったので、映っているものから日記を書きました"
          : !frames.length
            ? "場面を読めなかったので、話した内容から日記を書きました"
            : "動画から日記を書きました",
      );
      go(`e/${id}`);
    } catch (e) {
      if (abort.signal.aborted) return;
      const text = e instanceof Error ? e.message : String(e);
      setError({ text, needsModel: e instanceof LlmError && e.kind === "config" && text.includes("入っていません") });
    } finally {
      abortRef.current = null;
      setProgress(null);
    }
  };

  return (
    <div className="page video-page">
      <PageHeader title="動画から書く" />
      {!usable ? (
        <section className="card">
          <p>設定の「ローカルLLM」で、使うサーバーを決めると使えます。</p>
          <button type="button" className="btn" onClick={() => go("settings")}>
            設定を開く
          </button>
        </section>
      ) : (
        <section className="card video-card">
          <input
            ref={inputRef}
            type="file"
            accept="video/*"
            hidden
            onChange={(e) => {
              void choose(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {recording && (
            <VideoRecorder
              onDone={(recorded) => {
                setRecording(false);
                setError(null);
                setFile(recorded);
                setDay(localDay(new Date(recorded.lastModified)));
              }}
              onCancel={() => setRecording(false)}
            />
          )}
          {recording ? null : file ? (
            <div className="video-file">
              <span className="video-name">{file.name}</span>
              <span className="hint">{(file.size / 1e6).toFixed(file.size >= 1e8 ? 0 : 1)}MB</span>
            </div>
          ) : (
            <p className="hint">話した内容と映っているものから、その日の日記を書きます。</p>
          )}
          {file && !recording && (
            <label className="field">
              <span className="field-label">日付</span>
              <input className="input narrow" type="date" value={day} disabled={!!progress} onChange={(e) => setDay(e.target.value)} />
            </label>
          )}
          {progress ? (
            <div className="row video-progress">
              <span className="spinner" aria-hidden="true" />
              <span>{progressLabel(progress)}</span>
              <button type="button" className="btn ghost small" onClick={() => abortRef.current?.abort()}>
                やめる
              </button>
            </div>
          ) : recording ? null : (
            <div className="row">
              {canRecord() && (
                <button type="button" className={`btn${file ? "" : " primary"}`} onClick={() => setRecording(true)}>
                  {file ? "撮り直す" : "撮影する"}
                </button>
              )}
              <button type="button" className="btn" onClick={() => inputRef.current?.click()}>
                {file ? "選び直す" : "動画を選ぶ"}
              </button>
              {file && (
                <button type="button" className="btn primary" disabled={!day} onClick={() => void start()}>
                  日記を書く
                </button>
              )}
            </div>
          )}
          {error && (
            <div className="video-error">
              <p className="error">{error.text}</p>
              {error.needsModel && (
                <button type="button" className="btn small" onClick={() => go("settings")}>
                  設定で {model} を入れる
                </button>
              )}
            </div>
          )}
          <p className="hint path-hint">{model}</p>
        </section>
      )}
    </div>
  );
}

