import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {useConfirm} from '../../components/ConfirmDialog';
import {historyStats,changeHistory} from './api';
import {HistoryPolicyFields} from './HistoryPolicyFields';
import {DEFAULT_HISTORY_POLICY,historyPolicySchema,type HistoryPolicy} from '../../../shared/history-policy.ts';
import type {BinRecord} from './types';

export function HistoryManager({record,selected,onChanged}:{record:BinRecord;selected:number;onChanged:()=>void}) {
  const {id,locked,currentVersion}=record.meta;
  const client=useQueryClient(),confirm=useConfirm();
  const [draft,setDraft]=useState<HistoryPolicy|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const stats=useQuery({queryKey:['history-stats',id,record.etag],queryFn:({signal})=>historyStats(id,signal),retry:false});
  const data=stats.data;
  const refresh=async()=>{await client.invalidateQueries({queryKey:['bin',id]});await client.invalidateQueries({queryKey:['bin-versions',id]});await client.invalidateQueries({queryKey:['history-stats',id]});await client.invalidateQueries({queryKey:['bin-version',id]});onChanged();};
  async function run(action:'policy'|'prune'|'prune/resume'|number,body?:unknown) {
    if(!data||busy)return;
    setBusy(true);setError('');setNotice('');
    try {
      if(action==='policy'&&!await confirm({title:'修改历史保留策略？',message:'自动清理将按新策略永久删除符合条件的历史版本；当前、已发布和手动保护版本不会被清理。',confirmLabel:'保存策略',danger:true}))return;
      if(action==='prune'&&!await confirm({title:'永久清理历史版本？',message:'本次最多清理 '+data.candidates.length+' 个版本（'+data.candidates.map(v=>'v'+v.version).join('、')+'），操作不可撤销。',confirmLabel:'确认清理',danger:true}))return;
      const result=await changeHistory(id,action,data.etag,body);
      setDraft(null);setNotice(result.pending?'清理意图已登记，将继续重试。':'操作成功。');await refresh();
    }catch(e){setError(e instanceof Error?e.message:'历史管理操作失败。');void stats.refetch();}
    finally{setBusy(false);}
  }
  if(stats.isPending)return <p role="status">正在读取版本保留策略…</p>;
  if(!data)return <p role="alert">历史管理暂不可用。<button className="secondary-button" onClick={()=>void stats.refetch()}>重试</button></p>;
  const policy=draft??data.policy, pinned=data.pinnedVersions.includes(selected);
  return <details className="history-content"><summary>历史版本管理 · {data.total} 个 · {data.storedBytes.toLocaleString()} B</summary>
    {data.legacy&&<p>升级前的 Bin 保持永久保留；保存新策略后才启用自动清理。</p>}
    <p>可清理 {data.eligibleCount} 个 · 预计释放 {data.reclaimableBytes.toLocaleString()} B；每日扫描，每批最多 100 个。</p>
    <HistoryPolicyFields value={policy} onChange={setDraft} disabled={busy||locked||data.pending>0}/>
    <button className="secondary-button" disabled={!draft||busy||locked||data.pending>0||!historyPolicySchema.safeParse(policy).success} onClick={()=>void run('policy',policy)}>保存当前 Bin 策略</button>
    <button className="secondary-button" disabled={busy||locked||data.pending>0||selected>currentVersion} onClick={()=>void run(selected,{pinned:!pinned})}>{pinned?'解除':'永久'}保护 v{selected}</button>
    <button className="secondary-button" disabled={busy||locked||data.pending>0||!data.candidates.length} onClick={()=>void run('prune',{versions:data.candidates.map(v=>v.version)})}>预览并清理</button>
    {data.pending>0&&<button className="secondary-button" disabled={busy} onClick={()=>void run('prune/resume')}>继续未完成清理（{data.pending}）</button>}
    {data.candidates.length>0&&<p>本批候选：{data.candidates.map(v=>'v'+v.version).join('、')}</p>}
    {notice&&<p role="status">{notice}</p>}{error&&<p role="alert">{error}</p>}
  </details>;
}
