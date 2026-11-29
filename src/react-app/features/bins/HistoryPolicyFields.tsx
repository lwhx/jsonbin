import type { HistoryPolicy } from '../../../shared/history-policy.ts';
export function HistoryPolicyFields({value,onChange,disabled=false}:{value:HistoryPolicy;onChange:(v:HistoryPolicy)=>void;disabled?:boolean}) {
  return <div className="settings-form">
    <label>历史保留模式<select aria-label="历史保留模式" value={value.mode} disabled={disabled} onChange={e=>{const mode=e.target.value as HistoryPolicy['mode'];onChange({...value,mode,maxVersions:mode==='count'||mode==='both'?value.maxVersions??50:null,maxAgeDays:mode==='time'||mode==='both'?value.maxAgeDays??90:null});}}>
      <option value="all">永久保留</option><option value="count">按数量保留</option><option value="time">按时间保留</option><option value="both">数量或时间超限</option>
    </select></label>
    {value.maxVersions!==null&&<label>保留普通历史数量<input aria-label="保留普通历史数量" type="number" min="1" max="10000" value={value.maxVersions} disabled={disabled} onChange={e=>onChange({...value,maxVersions:Number(e.target.value)})}/></label>}
    {value.maxAgeDays!==null&&<label>保留天数<input aria-label="保留天数" type="number" min="1" max="3650" value={value.maxAgeDays} disabled={disabled} onChange={e=>onChange({...value,maxAgeDays:Number(e.target.value)})}/></label>}
    <label>清理宽限期（小时）<input aria-label="清理宽限期（小时）" type="number" min="1" max="720" value={value.graceHours} disabled={disabled} onChange={e=>onChange({...value,graceHours:Number(e.target.value)})}/></label>
    <p>当前、已发布、手动保护版本和宽限期内版本不计入普通历史数量；已锁定 Bin 不启动新清理。</p>
  </div>;
}
