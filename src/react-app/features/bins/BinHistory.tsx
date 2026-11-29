import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getBinVersion, listBinVersions } from "./api";
import type { BinRecord } from "./types";
import { HistoryManager } from './HistoryManager';

const JsonDiff = lazy(() => import("./JsonDiff"));

export default function BinHistory({ record, dark, busy, onRestore, onPublish, onRecordChanged, onHistoryDirtyChange }: {
  record: BinRecord; dark: boolean; busy: boolean; onRestore: (version: number) => void; onPublish?: (version: number) => void;
  onRecordChanged?: () => Promise<void>; onHistoryDirtyChange?: (dirty: boolean) => void;
}) {
  const { id, currentVersion, locked, publishedVersion } = record.meta;
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const before = cursors.at(-1);
  const versions = useQuery({ queryKey: ["bin-versions", id, currentVersion, record.etag, before],
    queryFn: ({ signal }) => listBinVersions(id, undefined, signal, { limit: 20, before }), retry: false });
  const [selected, setSelected] = useState<number | null>(null);
  const [compared, setCompared] = useState<number | "current">("current");
  // 切换不同 Bin 时重置分页游标与选中版本，避免沿用旧 Bin 的 before 游标
  useEffect(() => {
    setCursors([undefined]);
    setSelected(null);
    setCompared("current");
  }, [id]);
  const items = versions.data?.items ?? [];
  // 若非第 1 页在历史清理后变空，自动回退上一页，防止分页栏被卸载导致用户困死
  useEffect(() => {
    if (versions.data && !items.length && cursors.length > 1) {
      setCursors(c => c.slice(0, -1));
      setSelected(null);
      setCompared("current");
    }
  }, [versions.data, items.length, cursors.length]);
  const itemVersionSet = new Set(items.map(item => item.version));
  const validSelected = selected !== null && itemVersionSet.has(selected) ? selected : null;
  const left = validSelected ?? items.find(item => item.version !== currentVersion)?.version ?? items[0]?.version ?? currentVersion;
  const effectiveCompared: number | "current" = compared === "current" || itemVersionSet.has(compared) ? compared : "current";
  const right = effectiveCompared === "current" ? currentVersion : effectiveCompared;
  const original = useQuery({ queryKey: ["bin-version", id, left, record.etag],
    queryFn: ({ signal }) => getBinVersion(id, left, undefined, signal),
    enabled: Boolean(versions.data) && items.length > 0, staleTime: Infinity, retry: false });
  const modified = useQuery({ queryKey: ["bin-version", id, right, record.etag],
    queryFn: ({ signal }) => getBinVersion(id, right, undefined, signal),
    enabled: Boolean(versions.data) && items.length > 0 && effectiveCompared !== "current", staleTime: Infinity, retry: false });
  const error = versions.error ?? original.error ?? (effectiveCompared !== "current" ? modified.error : null);

  if (versions.isPending) return <p role="status" className="history-message">正在加载版本历史…</p>;
  if (versions.isError) return <div className="history-message"><p role="alert">{versions.error.message}</p>
    <button className="secondary-button" onClick={() => versions.refetch()}>重试版本历史</button></div>;
  if (!items.length && cursors.length === 1) return <p className="history-message">暂无历史版本。</p>;
  const leftText = original.data ? JSON.stringify(original.data.value, null, 2) : "";
  const rightText = effectiveCompared === "current" ? JSON.stringify(record.value, null, 2)
    : modified.data ? JSON.stringify(modified.data.value, null, 2) : "";
  const ready = Boolean(original.data && (effectiveCompared === "current" || modified.data));

  return <div className="bin-history">
    <div className="history-heading"><h2>版本历史</h2><span>共 {versions.data.total} 个版本 · 当前 v{currentVersion}{publishedVersion && ` · 已发布 v${publishedVersion}`}</span></div>
    <p className="history-hint">恢复会将所选内容保存为新版本；发布会将生产只读指针指向所选版本。</p>
    <HistoryManager
      record={record}
      selected={left}
      parentBusy={busy}
      onDirtyChange={onHistoryDirtyChange}
      onChanged={async () => {
        setSelected(null);
        setCompared("current");
        setCursors([undefined]);
        await onRecordChanged?.();
      }}
    />
    <div className="history-table-wrap"><table className="history-table"><caption>已保存的版本</caption>
      <thead><tr><th scope="col">版本</th><th scope="col">保存时间</th><th scope="col">变更说明</th><th scope="col">大小</th><th scope="col">操作</th></tr></thead>
      <tbody>{items.map(item => <tr key={item.version}>
        <th scope="row">v{item.version}{item.version === currentVersion && <span>（当前）</span>}{publishedVersion === item.version && <span title="当前已发布"> 🚀</span>}{record.meta.versionPins?.includes(item.version)&&<span title="永久保护">（保护）</span>}</th>
        <td>{new Date(item.createdAt).toLocaleString("zh-CN")}</td>
        <td style={{ maxWidth: "260px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={item.message}>{item.message || <span style={{ color: "var(--muted)" }}>—</span>}</td>
        <td>{item.size} B</td>
        <td><button className="secondary-button" aria-pressed={left === item.version} onClick={() => setSelected(item.version)}>查看 v{item.version}</button></td>
      </tr>)}</tbody>
    </table></div>
    <div className="history-controls"><button className="secondary-button" disabled={cursors.length===1} onClick={()=>{setCursors(c=>c.slice(0,-1));setSelected(null);setCompared('current');}}>上一页</button><span>第 {cursors.length} 页</span><button className="secondary-button" disabled={!versions.data.nextCursor} onClick={()=>{if(versions.data.nextCursor)setCursors(c=>[...c,versions.data.nextCursor!]);setSelected(null);setCompared('current');}}>下一页</button></div>
    <div className="history-controls">
      <label>原始版本<select aria-label="原始版本" value={left} onChange={event => setSelected(Number(event.target.value))}>
        {items.map(item => <option key={item.version} value={item.version}>v{item.version}</option>)}
      </select></label>
      <label>对比版本<select aria-label="对比版本" value={effectiveCompared} onChange={event => setCompared(event.target.value === "current" ? "current" : Number(event.target.value))}>
        <option value="current">当前版本 v{currentVersion}</option>
        {items.map(item => <option key={item.version} value={item.version}>v{item.version}</option>)}
      </select></label>
      <button className="primary-button" disabled={busy || locked || !original.data} onClick={() => onRestore(left)}>恢复 v{left}</button>
      {onPublish && (
        <button
          className="secondary-button"
          disabled={busy || locked || !original.data}
          onClick={() => onPublish(left)}
          title={`将生产发布指针指向 v${left}`}
        >
          {publishedVersion ? `发布/回滚到 v${left}` : `发布 v${left}`}
        </button>
      )}
    </div>
    {locked && <p className="history-hint">数据仓已锁定，可以查看历史，但不能恢复。</p>}
    {error && <div className="history-message"><p role="alert">{error.message}</p>
      <button className="secondary-button" onClick={() => { original.refetch(); if (compared !== "current") modified.refetch(); }}>重试版本内容</button></div>}
    {!ready && !error && <p role="status">正在加载版本内容…</p>}
    {ready && <>
      <details className="history-content"><summary>查看 v{left} 的 JSON 内容</summary><pre aria-label="历史版本内容">{leftText}</pre></details>
      <div className="history-diff-labels"><span>原始：v{left}</span><span>对比：v{right}</span></div>
      <Suspense fallback={<p role="status">正在加载版本对比…</p>}><JsonDiff original={leftText} modified={rightText} dark={dark} /></Suspense>
    </>}
  </div>;
}
