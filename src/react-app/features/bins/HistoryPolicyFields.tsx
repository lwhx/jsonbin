import type { HistoryPolicy } from "../../../shared/history-policy.ts";

/** 解析数值输入，允许临时清空为 NaN（由上层校验禁用提交，避免强制回弹为 0）。 */
function parseNumericInput(raw: string): number {
  return raw.trim() === "" ? Number.NaN : Number(raw);
}

export function HistoryPolicyFields({ value, onChange, disabled = false }: { value: HistoryPolicy; onChange: (v: HistoryPolicy) => void; disabled?: boolean }) {
  const invalidMaxVersions = value.maxVersions !== null && (!Number.isInteger(value.maxVersions) || value.maxVersions < 1 || value.maxVersions > 10000);
  const invalidMaxAgeDays = value.maxAgeDays !== null && (!Number.isInteger(value.maxAgeDays) || value.maxAgeDays < 1 || value.maxAgeDays > 3650);
  const invalidGraceHours = !Number.isInteger(value.graceHours) || value.graceHours < 1 || value.graceHours > 720;
  return <div className="settings-form">
    <label>历史保留模式<select aria-label="历史保留模式" value={value.mode} disabled={disabled} onChange={e => {
      const mode = e.target.value as HistoryPolicy["mode"];
      onChange({
        ...value,
        mode,
        maxVersions: mode === "count" || mode === "both" ? (Number.isFinite(value.maxVersions) ? value.maxVersions : 50) : null,
        maxAgeDays: mode === "time" || mode === "both" ? (Number.isFinite(value.maxAgeDays) ? value.maxAgeDays : 90) : null,
      });
    }}>
      <option value="all">永久保留</option><option value="count">按数量保留</option><option value="time">按时间保留</option><option value="both">数量或时间超限</option>
    </select></label>
    {value.maxVersions !== null && <label>保留普通历史数量<input aria-label="保留普通历史数量" type="number" min="1" max="10000" step="1" aria-invalid={invalidMaxVersions} value={Number.isFinite(value.maxVersions) ? value.maxVersions : ""} disabled={disabled} onChange={e => onChange({ ...value, maxVersions: parseNumericInput(e.target.value) })} /></label>}
    {invalidMaxVersions && <p className="detail-error" role="alert">保留普通历史数量须为 1–10000 的整数。</p>}
    {value.maxAgeDays !== null && <label>保留天数<input aria-label="保留天数" type="number" min="1" max="3650" step="1" aria-invalid={invalidMaxAgeDays} value={Number.isFinite(value.maxAgeDays) ? value.maxAgeDays : ""} disabled={disabled} onChange={e => onChange({ ...value, maxAgeDays: parseNumericInput(e.target.value) })} /></label>}
    {invalidMaxAgeDays && <p className="detail-error" role="alert">保留天数须为 1–3650 的整数。</p>}
    <label>清理宽限期（小时）<input aria-label="清理宽限期（小时）" type="number" min="1" max="720" step="1" aria-invalid={invalidGraceHours} value={Number.isFinite(value.graceHours) ? value.graceHours : ""} disabled={disabled} onChange={e => onChange({ ...value, graceHours: parseNumericInput(e.target.value) })} /></label>
    {invalidGraceHours && <p className="detail-error" role="alert">清理宽限期须为 1–720 的整数小时。</p>}
    <p>当前、已发布、手动保护版本和宽限期内版本不计入普通历史数量；已锁定 Bin 不启动新清理。</p>
  </div>;
}
