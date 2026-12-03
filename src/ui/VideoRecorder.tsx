import { useEffect, useRef, useState } from "react";

/** 1本の撮影の長さの上限（秒）。これを超えると自動で止める。 */
export const MAX_RECORD_SECONDS = 600;

/** この WebView で撮影できるか（カメラ・マイクと、録画の仕組みがあるか） */
export function canRecord(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
}

/** 録画の形式。Mac・iPhone（WebKit）は MP4、Windows・Android（Chromium）は WebM になることが多い。 */
export function pickMimeType(isSupported: (type: string) => boolean = (t) => MediaRecorder.isTypeSupported(t)): string {
  const candidates = [
    "video/mp4;codecs=avc1,mp4a.40.2",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  return candidates.find((t) => {
    try {
      return isSupported(t);
    } catch {
      return false;
    }
  }) ?? "";
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function cameraError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "カメラとマイクの使用が許可されていません。端末の設定で、このアプリに許可してください。";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "カメラかマイクが見つかりません";
  if (name === "NotReadableError") return "カメラかマイクを、ほかのアプリが使っています";
  return `カメラを使えませんでした（${e instanceof Error ? e.message : String(e)}）`;
}

/** アプリの中で動画を撮る。撮り終えると onDone に動画のファイルを渡す。 */
export function VideoRecorder(props: { onDone: (file: File) => void; onCancel: () => void }) {
  const viewRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const [cameras, setCameras] = useState(0);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // カメラとマイクを開く（向きを替えたら開き直す）
  useEffect(() => {
    let active: MediaStream | null = null;
    let cancelled = false;
    setError(null);
    navigator.mediaDevices
      .getUserMedia({
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: { echoCancellation: true, noiseSuppression: true },
      })
      .then(async (s) => {
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        active = s;
        setStream(s);
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        setCameras(devices.filter((d) => d.kind === "videoinput").length);
      })
      .catch((e: unknown) => setError(cameraError(e)));
    return () => {
      cancelled = true;
      active?.getTracks().forEach((t) => t.stop());
      setStream(null);
    };
  }, [facing]);

  useEffect(() => {
    if (viewRef.current) viewRef.current.srcObject = stream;
  }, [stream]);

  // 撮っている間の時間。上限に来たら止める
  useEffect(() => {
    if (!recording) return;
    const started = Date.now();
    const timer = setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      setSeconds(s);
      if (s >= MAX_RECORD_SECONDS) recorderRef.current?.stop();
    }, 250);
    return () => clearInterval(timer);
  }, [recording]);

  // 画面を離れたら、撮影もカメラも止める
  useEffect(
    () => () => {
      const r = recorderRef.current;
      if (r && r.state !== "inactive") {
        r.ondataavailable = null;
        r.onstop = null;
        r.stop();
      }
    },
    [],
  );

  const start = () => {
    if (!stream) return;
    const mimeType = pickMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : undefined);
    } catch (e) {
      setError(`録画を始められませんでした（${e instanceof Error ? e.message : String(e)}）`);
      return;
    }
    const chunks: Blob[] = [];
    const startedAt = new Date();
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.onstop = () => {
      setRecording(false);
      const type = recorder.mimeType || mimeType || "video/webm";
      const blob = new Blob(chunks, { type });
      if (!blob.size) {
        setError("録画できませんでした");
        return;
      }
      const ext = type.includes("mp4") ? "mp4" : "webm";
      props.onDone(new File([blob], `撮影-${stamp(startedAt)}.${ext}`, { type, lastModified: startedAt.getTime() }));
    };
    recorderRef.current = recorder;
    // 1秒ごとに区切って受け取る（長い撮影でも、止めたときにまとめて大きな塊にならない）
    recorder.start(1000);
    setSeconds(0);
    setRecording(true);
  };

  const stop = () => recorderRef.current?.stop();

  return (
    <div className="recorder">
      <div className="recorder-frame">
        <video ref={viewRef} className={`recorder-view${facing === "user" ? " mirrored" : ""}`} muted playsInline autoPlay />
        {recording && (
          <span className="recorder-time" role="timer">
            <span className="recorder-dot" aria-hidden="true" />
            {clock(seconds)}
          </span>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="row">
        {recording ? (
          <button type="button" className="btn primary" onClick={stop}>
            止める
          </button>
        ) : (
          <button type="button" className="btn primary" disabled={!stream} onClick={start}>
            録画を始める
          </button>
        )}
        {!recording && cameras > 1 && (
          <button type="button" className="btn" onClick={() => setFacing(facing === "user" ? "environment" : "user")}>
            カメラを切り替える
          </button>
        )}
        {!recording && (
          <button type="button" className="btn ghost" onClick={props.onCancel}>
            やめる
          </button>
        )}
      </div>
    </div>
  );
}
