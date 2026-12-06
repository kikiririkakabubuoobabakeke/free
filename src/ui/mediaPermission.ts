/**
 * カメラとマイクの許可を確かめる。
 * - 状態を調べられる WebView では、許可を求める前に「許可済み／まだ／許可されていない」が分かる
 * - 調べられない WebView では「まだ」として扱い、実際に使おうとして確かめる
 */

export type Access = "granted" | "denied" | "prompt" | "missing";
export type Device = "camera" | "microphone";

/** 許可の状態を調べる。調べられなければ "prompt"（使ってみるまで分からない）。 */
export async function queryAccess(device: Device): Promise<Access> {
  try {
    const status = await navigator.permissions.query({ name: device as PermissionName });
    return status.state === "granted" ? "granted" : status.state === "denied" ? "denied" : "prompt";
  } catch {
    return "prompt";
  }
}

/** 許可の状態が変わったら知らせる（端末の設定で許可し直したときなど）。止める関数を返す。 */
export function watchAccess(onChange: () => void): () => void {
  const statuses: PermissionStatus[] = [];
  let stopped = false;
  for (const device of ["camera", "microphone"] as const) {
    navigator.permissions
      ?.query({ name: device as PermissionName })
      .then((s) => {
        if (stopped) return;
        s.addEventListener("change", onChange);
        statuses.push(s);
      })
      .catch(() => undefined);
  }
  return () => {
    stopped = true;
    for (const s of statuses) s.removeEventListener("change", onChange);
  };
}

function errorName(e: unknown): string {
  return e instanceof DOMException ? e.name : e instanceof Error ? e.name : "";
}

async function tryOpen(constraints: MediaStreamConstraints): Promise<Access> {
  try {
    const s = await navigator.mediaDevices.getUserMedia(constraints);
    s.getTracks().forEach((t) => t.stop());
    return "granted";
  } catch (e) {
    const name = errorName(e);
    if (name === "NotFoundError" || name === "OverconstrainedError") return "missing";
    return "denied";
  }
}

/**
 * カメラとマイクの許可を求める（許可を確かめる画面が出る）。
 * 両方まとめて断られたら、どちらが使えないのかを1つずつ確かめる。
 */
export async function requestAccess(): Promise<Record<Device, Access>> {
  const both = await tryOpen({ video: true, audio: true });
  if (both === "granted") return { camera: "granted", microphone: "granted" };
  return { camera: await tryOpen({ video: true }), microphone: await tryOpen({ audio: true }) };
}

/** 許可されていないときに、どこで許可し直すか（端末ごと） */
export function settingsHint(userAgent = navigator.userAgent): string {
  if (/iPhone|iPad|iPod/.test(userAgent)) return "iPhone の「設定」→ このアプリ で、カメラとマイクを入れてください。";
  if (/Android/.test(userAgent)) return "Android の「設定」→「アプリ」→ このアプリ →「権限」で、カメラとマイクを許可してください。";
  if (/Windows/.test(userAgent)) return "Windows の「設定」→「プライバシーとセキュリティ」→「カメラ」「マイク」で、アプリによる使用を許可してください。";
  if (/Mac OS X|Macintosh/.test(userAgent)) return "Mac の「システム設定」→「プライバシーとセキュリティ」→「カメラ」「マイク」で、このアプリを入れてください。";
  return "端末の設定で、このアプリにカメラとマイクの使用を許可してください。";
}

export function accessLabel(a: Access | null): string {
  if (a === null) return "確かめています";
  if (a === "granted") return "許可済み";
  if (a === "denied") return "許可されていません";
  if (a === "missing") return "見つかりません";
  return "まだ許可していません";
}
