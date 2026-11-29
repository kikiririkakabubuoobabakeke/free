import { useState } from "react";
import { SYNC_ENABLED } from "../config";
import type { EntrySummary } from "../db/types";
import { toDateString } from "../db/util";
import { LockIcon } from "./bits";
import { freshEntries } from "./Editor";
import { setFilter, useFilter } from "./filter";
import { dayOf, formatMonth, formatTime } from "./format";
import { go } from "./router";
import { getApp, useAnalysisState, useQuery, useSyncState } from "./store";
import { TagChip } from "./TagPicker";
import { tagTree } from "./tagTree";

const PAGE = 300;

export async function newEntry(): Promise<void> {
  // 日付は付けずに作る。作成した時刻は自動で入り、日付は必要なときに編集画面で付ける。
  const id = await getApp().repo.createEntry();
  freshEntries.add(id);
  go(`e/${id}`);
}

export function EntryList({ activeId }: { activeId: string | null }) {
  const { repo, analysis } = getApp();
  useAnalysisState(); // 設定が変わったら「動画から」の出し入れをし直す
  const filter = useFilter();
  const [showTags, setShowTags] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const entries = useQuery(
    () => repo.listEntries({ query: filter.query, tagIds: filter.tagIds, limit }),
    [filter.query, filter.tagIds.join(","), limit],
  );
  const allTags = useQuery(() => repo.listTags(), []) ?? [];
  const selected = allTags.filter((t) => filter.tagIds.includes(t.id));
  const filtering = filter.query.trim() !== "" || filter.tagIds.length > 0;

  const toggleTag = (id: string) =>
    setFilter({ tagIds: filter.tagIds.includes(id) ? filter.tagIds.filter((x) => x !== id) : [...filter.tagIds, id] });

  // 月ごとにまとめる
  const months: { month: string; items: EntrySummary[] }[] = [];
  for (const entry of entries ?? []) {
    const month = formatMonth(entry.day);
    if (months[months.length - 1]?.month !== month) months.push({ month, items: [] });
    months[months.length - 1].items.push(entry);
  }

  return (
    <aside className="sidebar">
      <header className="sidebar-head">
        <h1>
          <a href="#/">日記</a>
        </h1>
        {SYNC_ENABLED && <SyncBadge />}
        <nav>
          <button type="button" className="btn ghost small calendar-link" onClick={() => go("calendar")}>
            カレンダー
          </button>
          <button type="button" className="btn ghost small" onClick={() => go("tags")}>
            タグ
          </button>
          <button type="button" className="btn ghost small" onClick={() => go("templates")}>
            テンプレ
          </button>
          <button type="button" className="btn ghost small" onClick={() => go("trash")}>
            ゴミ箱
          </button>
          <button type="button" className="btn ghost small" onClick={() => go("settings")}>
            設定
          </button>
        </nav>
      </header>

      <div className="sidebar-tools">
        <input
          className="input search"
          type="search"
          value={filter.query}
          placeholder="検索"
          aria-label="検索"
          onChange={(e) => setFilter({ query: e.target.value })}
        />
        <button type="button" className={`btn small${showTags || selected.length ? " primary" : ""}`} onClick={() => setShowTags(!showTags)}>
          タグ{selected.length ? ` ${selected.length}` : ""}
        </button>
      </div>

      {(showTags || selected.length > 0) && (
        <div className="filter-tags">
          {showTags
            ? tagTree(allTags).map(({ tag, depth }) => (
                <span key={tag.id} style={{ marginLeft: depth ? 4 : 0 }}>
                  {depth > 0 && <span className="hint">└ </span>}
                  <TagChip tag={tag} active={filter.tagIds.includes(tag.id)} onClick={() => toggleTag(tag.id)} />
                </span>
              ))
            : selected.map((tag) => <TagChip key={tag.id} tag={tag} active onRemove={() => toggleTag(tag.id)} />)}
          {showTags && allTags.length === 0 && <span className="hint">タグはありません</span>}
        </div>
      )}

      <div className="new-row">
        <button type="button" className="btn primary new-entry" onClick={() => void newEntry()}>
          ＋ 新しい日記
        </button>
        {analysis.canUseVideo() && (
          <button type="button" className="btn new-video" onClick={() => go("video")}>
            動画から
          </button>
        )}
      </div>

      <div className="entry-list">
        {entries !== undefined && entries.length === 0 && (
          <p className="empty-list">{filtering ? "見つかりません" : "日記はありません"}</p>
        )}
        {months.map(({ month, items }) => (
          <section key={month}>
            <h2 className="month">
              {month}
              <span className="hint">{items.length}件</span>
            </h2>
            {items.map((entry) => (
              <EntryRow key={entry.id} entry={entry} active={entry.id === activeId} />
            ))}
          </section>
        ))}
        {entries !== undefined && entries.length >= limit && (
          <button type="button" className="btn more" onClick={() => setLimit(limit + PAGE)}>
            もっと前の日記を表示
          </button>
        )}
      </div>
    </aside>
  );
}

function EntryRow({ entry, active }: { entry: EntrySummary; active: boolean }) {
  const { day, weekday } = dayOf(entry.day);
  const created = new Date(entry.created_at);
  const firstLine = entry.body.split("\n").find((line) => line.trim()) ?? "";
  const heading = entry.title.trim() || firstLine || "無題";
  const rest = entry.title.trim() ? entry.body : entry.body.slice(entry.body.indexOf(firstLine) + firstLine.length);
  return (
    <a className={`entry-row${active ? " active" : ""}`} href={`#/e/${entry.id}`}>
      <span className="entry-day">
        <strong>{day}</strong>
        <span>{weekday}</span>
      </span>
      <span className="entry-main">
        <span className="entry-title">{heading}</span>
        {rest.trim() && <span className="entry-excerpt">{rest.trim()}</span>}
        <span className="entry-meta">
          {entry.locked && (
            <span className="locked-mark" title="ロック中">
              <LockIcon />
            </span>
          )}
          {/* 左の日は「並べる日」。付けた日付が作成した日と違うときは、時刻だけだと紛らわしいので作成日を添える */}
          <span className="hint">
            {entry.day === toDateString(created) ? formatTime(entry.created_at) : `${created.getMonth() + 1}/${created.getDate()} に作成`}
          </span>
          {entry.tags.map((tag) => (
            <TagChip key={tag.id} tag={tag} />
          ))}
          {entry.structure_names.map((name, i) => (
            <span key={i} className="badge">
              {name}
            </span>
          ))}
          {entry.photo_count > 0 && <span className="badge">写真 {entry.photo_count}</span>}
        </span>
      </span>
    </a>
  );
}

function SyncBadge() {
  const state = useSyncState();
  let label = "同期オフ";
  let tone = "off";
  if (state.email) {
    if (state.phase === "syncing") [label, tone] = ["同期中…", "busy"];
    else if (state.phase === "error") [label, tone] = ["同期エラー", "error"];
    else [label, tone] = [state.lastSyncedAt ? `同期済み ${formatTime(state.lastSyncedAt)}` : "同期待ち", "ok"];
  }
  return (
    <button type="button" className={`sync-badge ${tone}`} onClick={() => go("settings")} title={state.error ?? "同期の設定を開く"}>
      <span className="sync-dot" />
      {label}
    </button>
  );
}
