import { MOOD_LABELS, type EntryDetail, type PlanIdea } from "../db/types";
import { toast } from "./bits";
import { dayOf } from "./format";
import { go } from "./router";
import { getApp, useAnalysisState, useQuery } from "./store";

/** 気分（-2〜2、平均なら小数）を、色分けの段（m2 / m1 / z / p1 / p2）にする */
export function moodClass(mood: number): string {
  const r = Math.round(mood);
  return r <= -2 ? "m2" : r === -1 ? "m1" : r === 0 ? "z" : r === 1 ? "p1" : "p2";
}

/** 気分（-2〜2、平均なら小数）の名前 */
export function moodLabel(mood: number): string {
  return MOOD_LABELS[String(Math.round(mood))] ?? "";
}

/** 気分の名前。前に、カレンダーと同じ見本（良い側は塗り、沈んだ側は斜線）を置く */
export function MoodPill({ mood }: { mood: number }) {
  return (
    <span className="mood-pill">
      <span className={`mood-swatch md-${moodClass(mood)}`} aria-hidden="true" />
      {moodLabel(mood)}
    </span>
  );
}

function planKey(p: PlanIdea): string {
  return `plan:${p.date} ${p.time} ${p.title}`;
}

function planLabel(p: PlanIdea): string {
  const { day, weekday } = dayOf(p.date);
  return `${Number(p.date.slice(5, 7))}月${day}日（${weekday}）${p.time ? ` ${p.time}` : ""} ${p.title}`;
}

/** 日記の画面の下に出す、ローカルLLMによる分析 */
export function AnalysisPanel({ entry }: { entry: EntryDetail }) {
  const { repo, analysis: controller } = getApp();
  const state = useAnalysisState();
  const analysis = useQuery(() => repo.getAnalysis(entry.id), [entry.id]);
  const ideaDates = (analysis?.plan_ideas ?? []).map((p) => p.date).sort();
  const plans = useQuery(
    () => (ideaDates.length ? repo.listPlans(ideaDates[0], ideaDates[ideaDates.length - 1]) : Promise.resolve([])),
    [ideaDates.join(",")],
  );

  const eventDates = (analysis?.auto_events ?? []).map((e) => e.date).sort();
  const eventPlans = useQuery(
    () => (eventDates.length ? repo.listPlans(eventDates[0], eventDates[eventDates.length - 1]) : Promise.resolve([])),
    [eventDates.join(",")],
  );

  const configured = state.configured;
  const hasContent = !!(entry.title.trim() || entry.body.trim() || entry.structures.length);
  const trashed = entry.trashed_at !== null;
  if (analysis === undefined) return null;
  if (!analysis && !configured) return null;
  if (!analysis && !hasContent) return null;

  const working = state.current === entry.id;
  const waiting = configured && hasContent && (!analysis || analysis.stale);
  const attached = new Set(entry.tags.map((t) => t.name.toLowerCase()));
  const dismissed = new Set(analysis?.dismissed ?? []);
  const tagIdeas = entry.locked || trashed ? [] : (analysis?.tag_ideas ?? []).filter((t) => !attached.has(t.toLowerCase()) && !dismissed.has(`tag:${t}`));
  const planIdeas = trashed
    ? []
    : (analysis?.plan_ideas ?? []).filter(
        (p) => !dismissed.has(planKey(p)) && !(plans ?? []).some((x) => x.date === p.date && x.title === p.title && x.time === p.time),
      );

  // 自動で付けたタグのうち、いまも付いているもの
  const autoTags = (analysis?.auto_tags ?? []).filter((t) => attached.has(t.toLowerCase()));
  // カレンダーに入れた出来事のうち、いまも残っているもの
  const autoEvents = (analysis?.auto_events ?? []).filter((e) => (eventPlans ?? []).some((p) => p.id === e.id && p.date === e.date));
  const hasFacts = !!analysis && (analysis.mood !== null || analysis.emotions.length > 0);

  // 見せるものが何も無ければ（中身の無い日記の分析など）、欄ごと出さない
  if (!working && !waiting && !hasFacts && !autoTags.length && !autoEvents.length && !tagIdeas.length && !planIdeas.length) return null;

  const addTag = async (name: string) => {
    const tag = await repo.findOrCreateTag(name);
    if (tag) await repo.setTagLinked("entry", entry.id, tag.id, true);
  };
  const addPlan = async (p: PlanIdea) => {
    await repo.createPlan(p.date, { time: p.time, title: p.title });
    toast("予定に追加しました", { label: "開く", run: () => go(`day/${p.date}`) });
  };

  return (
    <section className="analysis" aria-label="分析">
      <header className="analysis-head">
        <span className="analysis-name">分析</span>
        {working ? (
          <span className="hint">分析中…</span>
        ) : waiting ? (
          <>
            <span className="hint">
              {state.phase === "unreachable" ? "つながりません" : state.phase === "needs-model" ? "モデル未導入" : "分析待ち"}
            </span>
            <button type="button" className="btn ghost small" onClick={() => controller.analyzeNow(entry.id)}>
              今すぐ
            </button>
          </>
        ) : null}
      </header>

      {autoTags.length > 0 && (
        <p className="analysis-auto">
          <span className="hint">自動で付けたタグ</span>
          <span className="auto-tags">{autoTags.join("・")}</span>
        </p>
      )}

      {autoEvents.length > 0 && (
        <p className="analysis-auto">
          <span className="hint">カレンダーに入れた出来事</span>
          {autoEvents.map((e) => (
            <button key={e.id} type="button" className="auto-event" onClick={() => go(`day/${e.date}`)}>
              {e.title}
            </button>
          ))}
        </p>
      )}

      {analysis && hasFacts && (
        <div className="analysis-facts">
          {analysis.mood !== null && <MoodPill mood={analysis.mood} />}
          {analysis.emotions.map((e) => (
            <span key={e} className="emotion">
              {e}
            </span>
          ))}
        </div>
      )}

      {tagIdeas.length > 0 && (
        <div className="ideas">
          {tagIdeas.map((t) => (
            <span key={t} className="idea">
              <button type="button" className="idea-add" onClick={() => void addTag(t)}>
                ＋ {t}
              </button>
              <button type="button" className="idea-x" aria-label={`候補「${t}」を外す`} onClick={() => void repo.dismissIdea(entry.id, `tag:${t}`)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {planIdeas.length > 0 && (
        <div className="ideas plans">
          {planIdeas.map((p) => (
            <span key={planKey(p)} className="idea">
              <button type="button" className="idea-add" onClick={() => void addPlan(p)}>
                ＋ {planLabel(p)}
              </button>
              <button type="button" className="idea-x" aria-label={`候補「${p.title}」を外す`} onClick={() => void repo.dismissIdea(entry.id, planKey(p))}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
