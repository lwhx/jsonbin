import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "../../components/ConfirmDialog";
import { historyStats, previewHistoryPrune, changeHistory } from "./api";
import { HistoryPolicyFields } from "./HistoryPolicyFields";
import { historyPolicySchema, type HistoryPolicy } from "../../../shared/history-policy.ts";
import type { BinRecord } from "./types";

export function HistoryManager({
  record,
  selected,
  parentBusy = false,
  onDirtyChange,
  onChanged,
}: {
  record: BinRecord;
  selected: number;
  parentBusy?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onChanged: () => void | Promise<void>;
}) {
  const { id, locked, currentVersion } = record.meta;
  const client = useQueryClient(), confirm = useConfirm();
  const [draft, setDraft] = useState<HistoryPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const stats = useQuery({ queryKey: ["history-stats", id, record.etag], queryFn: ({ signal }) => historyStats(id, signal), retry: false });
  const data = stats.data;
  const policy = draft ?? data?.policy ?? null;
  const policyDirty = Boolean(draft && data && JSON.stringify(draft) !== JSON.stringify(data.policy));
  const policyValid = Boolean(policy && historyPolicySchema.safeParse(policy).success);
  const isBusy = busy || parentBusy;

  useLayoutEffect(() => {
    onDirtyChange?.(policyDirty || busy);
    return () => { onDirtyChange?.(false); };
  }, [policyDirty, busy, onDirtyChange]);

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ["bin", id] });
    await client.invalidateQueries({ queryKey: ["bin-versions", id] });
    await client.invalidateQueries({ queryKey: ["history-stats", id] });
    await client.invalidateQueries({ queryKey: ["bin-version", id] });
    if (mounted.current) await onChanged();
  };

  async function run(action: "policy" | "prune" | "prune/resume" | number, body?: unknown) {
    if (!data || isBusy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      let targetEtag = data.etag;
      let targetBody = body;
      if (action === "policy") {
        if (!await confirm({ title: "修改历史保留策略？", message: "自动清理将按新策略永久删除符合条件的历史版本；当前、已发布和手动保护版本不会被清理。", confirmLabel: "保存策略", danger: true })) return;
      } else if (action === "prune") {
        // 先调用实时预览端点刷新候选列表与权威 ETag，避免基于过期 stats 快照提交
        const fresh = await previewHistoryPrune(id);
        if (!mounted.current) return;
        if (!fresh.candidates.length) {
          setNotice("当前没有符合清理条件的历史版本。");
          await stats.refetch();
          return;
        }
        targetEtag = fresh.etag;
        targetBody = { versions: fresh.candidates.map(v => v.version) };
        if (!await confirm({ title: "永久清理历史版本？", message: "本次最多清理 " + fresh.candidates.length + " 个版本（" + fresh.candidates.map(v => "v" + v.version).join("、") + "），操作不可撤销。", confirmLabel: "确认清理", danger: true })) return;
      }
      if (!mounted.current) return;
      const result = await changeHistory(id, action, targetEtag, targetBody);
      if (!mounted.current) return;
      // 仅在保存策略成功时清空策略草稿，避免保护/清理操作误丢弃用户正在编辑的策略草稿
      if (action === "policy") setDraft(null);
      setNotice(result.pending ? "清理意图已登记，将继续重试。" : "操作成功。");
      await refresh();
    } catch (e) {
      if (mounted.current) {
        setError(e instanceof Error ? e.message : "历史管理操作失败。");
        void stats.refetch();
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  if (stats.isPending) return <p role="status">正在读取版本保留策略…</p>;
  if (!data || !policy) return <p role="alert">历史管理暂不可用。<button className="secondary-button" onClick={() => void stats.refetch()}>重试</button></p>;
  const pinned = data.pinnedVersions.includes(selected);
  return <details className="history-content"><summary>历史版本管理 · {data.total} 个 · {data.storedBytes.toLocaleString()} B</summary>
    {data.legacy && <p>升级前的 Bin 保持永久保留；保存新策略后才启用自动清理。</p>}
    <p>可清理 {data.eligibleCount} 个 · 预计释放 {data.reclaimableBytes.toLocaleString()} B；每日扫描，每批最多 100 个。</p>
    <HistoryPolicyFields value={policy} onChange={setDraft} disabled={isBusy || locked || data.pending > 0} />
    <button className="secondary-button" disabled={!policyDirty || isBusy || locked || data.pending > 0 || !policyValid} onClick={() => void run("policy", policy)}>保存当前 Bin 策略</button>
    <button className="secondary-button" disabled={isBusy || locked || data.pending > 0 || selected > currentVersion} onClick={() => void run(selected, { pinned: !pinned })}>{pinned ? "解除" : "永久"}保护 v{selected}</button>
    <button className="secondary-button" disabled={isBusy || locked || data.pending > 0 || !data.candidates.length} onClick={() => void run("prune")}>预览并清理</button>
    {data.pending > 0 && <button className="secondary-button" disabled={isBusy || locked} onClick={() => void run("prune/resume")}>继续未完成清理（{data.pending}）</button>}
    {data.candidates.length > 0 && <p>本批候选：{data.candidates.map(v => "v" + v.version).join("、")}</p>}
    {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
  </details>;
}
