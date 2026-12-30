import type { ReactNode } from 'react';
import { Icon } from './icons';
import type { Row, List, System } from './client';

const labels:Record<string,string> = {
  awaiting_approval:'待授权', refunded:'已退款', review:'待核对', creating:'创建中', approved:'待结算', subscription:'月付', pack:'积分包',
  pending_verification:'待验证', active:'正常', suspended:'已停用', deleted:'已删除', closed:'已关闭', archived:'已归档',
  draft:'草稿', published:'已发布', pending:'待验证', error:'异常', deleting:'解绑中', started:'进行中',
  failed:'失败', completed:'完成', current:'生效中', upcoming:'待生效', expired:'已过期',
  incomplete:'待完成', past_due:'欠费', cancelled:'已取消', success:'成功', denied:'拒绝',
  admin:'管理员', none:'普通用户', support:'客服', merchant:'商家', platform_admin:'平台管理员', system:'系统',
  conversation:'工作区对话', website_generate:'生成网站', website_chat:'网站对话', menu_recognition:'菜单识别',
  trial:'试用',paid:'付费', login:'登录', logout:'退出登录', register:'注册', verify_email:'邮箱验证', logout_all:'退出全部设备',
  request_verification:'申请验证邮件', request_reset:'申请重置密码',reset_password:'重置密码',create_restaurant:'创建餐厅',
  update_restaurant:'更新餐厅',replace_opening_hours:'调整营业时间',upload_asset:'上传素材',delete_asset:'删除素材',
  website_publish:'发布网站',website_job_failed:'网站任务失败',menu_recognition_requested:'申请识别菜单',menu_updated:'更新菜单',
  menu_confirmed:'确认菜单',menu_job_failed:'菜单任务失败',reservation_settings_updated:'更新预约设置',
  reservation_decided:'处理预约',reservation_cancelled:'取消预约',website_content_refreshed:'刷新网站内容',
  user:'用户',restaurant:'餐厅',website:'网站',asset:'素材',menu:'菜单',reservation:'预约',
};
function label(value:Row[string]) { return value == null ? '—' : labels[String(value)] ?? String(value); }
export function time(value:Row[string], dateOnly=false) {
  if (!value) return '—';
  const date = new Date(String(value));
  if (isNaN(date.valueOf())) return '—';
  return date.toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',...(!dateOnly && {hour:'2-digit',minute:'2-digit'}),hour12:false});
}
function credits(value:Row[string]) {
  if(value==null) return '—';
  const raw=BigInt(String(value)), abs=raw<0n ? -raw : raw;
  const fraction=(abs%100n).toString().padStart(2,'0').replace(/0+$/,'');
  return (raw<0n ? '−':'')+(abs/100n).toLocaleString('zh-CN')+(fraction ? '.'+fraction : '');
}
function status(row:Row) {
  const key=String(row.status);
  const tone=['active','success','published','completed','current'].includes(key) ? 'good'
    : ['failed','error','denied','past_due','suspended'].includes(key) ? 'bad'
    : ['pending_verification','pending','started','incomplete','upcoming'].includes(key) ? 'wait' : 'neutral';
  return <span className={'status '+tone}>{label(key)}</span>;
}
function name(row:Row) {
  return <span className="person"><span className="avatar" aria-hidden="true">{Array.from(String(row.display_name||row.email))[0]?.toUpperCase()}</span>
    <span>{row.display_name || row.email}{row.display_name && <small>{row.email}</small>}</span></span>;
}
function pair(first:Row[string], second:Row[string]) {
  return <>{first||'—'}{second && <small>{second}</small>}</>;
}
type Column=[string,(row:Row)=>ReactNode];
type Fields={ hint:string; filter:string[]; columns:Column[]; note?:string };
const state:Column=['状态',status], email:Column=['账号邮箱',r=>r.email], restaurant:Column=['餐厅',r=>r.name];
export const tables = {
  users:{hint:'邮箱、姓名或用户 ID', filter:['active','pending_verification','suspended','deleted'],
    columns:[['用户',name],['平台角色',r=>label(r.platform_role)],state,['餐厅数',r=>r.restaurants],['注册时间',r=>time(r.created_at)],['最近登录',r=>time(r.last_login_at)]]},
  restaurants:{hint:'餐厅、城市、邮箱或餐厅 ID',filter:['draft','active','suspended','archived'],
    columns:[['餐厅',r=>pair(r.name,r.id)],['店主邮箱',r=>r.email||'—'],['地区',r=>[r.city,r.country_code].filter(Boolean).join(' · ')||'—'],state,['预约',r=>r.reservation_enabled?'已开启':'未开启'],['创建时间',r=>time(r.created_at)]]},
  websites:{hint:'餐厅、发布路径或域名',filter:['draft','published'],
    columns:[restaurant,['发布路径',r=>r.slug?'/s/'+r.slug:'—'],['自定义域名',r=>r.hostname||'—'],state,['发布版本',r=>r.published_version?'v'+r.published_version:'—'],['最新版本',r=>'v'+r.version_number],['更新时间',r=>time(r.created_at)]]},
  domains:{hint:'域名或餐厅名称',filter:['active','pending','error','deleting'],
    columns:[['域名',r=>r.hostname],restaurant,state,['所有权',r=>r.ownership_verified?'已验证':'待验证'],['DNS',r=>r.dns_verified?'已验证':'待验证'],['SSL',r=>r.ssl_status],['上次检查',r=>time(r.checked_at)]]},
  usage:{hint:'餐厅、功能代码或调用 ID',filter:['started','completed','failed'],
    note:'仅统计对话、建站与菜单识别调用。100 Token 折合 1 积分，未知用量单独标记，实际成本以服务商账单为准。',
    columns:[['调用时间',r=>time(r.created_at)],restaurant,['功能',r=>label(r.feature)],state,['Token',r=>r.total_tokens==null?(r.usage_status==='pending'?'统计中':'未知'):BigInt(String(r.total_tokens)).toLocaleString()],['折合积分',r=>credits(r.total_tokens)],['耗时',r=>r.elapsed_ms==null?'—':(Number(r.elapsed_ms)/1000).toFixed(2)+' 秒']]},
  credits:{hint:'账号邮箱或周期 ID',filter:['current','upcoming','expired'],
    note:'按已授予的积分周期展示，未配置额度的账号不在此列表中。',
    columns:[email,['来源',r=>label(r.kind)],state,['授予',r=>credits(r.granted_tokens)],['消耗',r=>credits(r.consumed_tokens)],['预留',r=>credits(r.reserved_tokens)],['可用',r=>credits(r.available_tokens)],['到期时间',r=>time(r.ends_at)]]},
  payments:{hint:'邮箱、商品、订单或交易 ID',filter:['completed','refunded','review','pending','approved','failed','cancelled','creating','suspended','past_due','expired'],
    note:'仅显示 PayPal 沙箱订单和各期交易。金额为模拟报价，不计入营收。待核对的交易暂不计入模拟余额。',
    columns:[['时间',r=>time(r.created_at)],email,['商品',r=>pair(r.name,label(r.kind))],['报价',r=>'$'+(Number(r.amount_minor)/100).toFixed(2)],
      ['交易 / 订单',r=><>{status({...r,status:r.status==='pending'?'awaiting_approval':r.status})}
        {r.status!==r.checkout_status && <small>{label(r.checkout_status)}</small>}</>],
      ['积分',r=>r.credits],['周期结束',r=>time(r.expires_at,true)],
      ['编号',r=><details className="payment-ids"><summary>查看</summary>{String(r.id).split(' / ').map(value=><small key={value}>{value}</small>)}</details>]]},
  subscriptions:{hint:'邮箱、套餐或订阅 ID',filter:['incomplete','active','past_due','suspended','cancelled','expired'],
    note:'仅展示正式订阅记录。测试付款请查看沙箱交易。',
    columns:[email,['套餐',r=>r.name],['订阅价格',r=>'$'+(Number(r.amount_minor)/100).toFixed(2)+(r.interval==='month'?' / 月':' / 年')],state,['周期结束',r=>time(r.period_end)],['已付至',r=>time(r.paid_through)]]},
  audit:{hint:'邮箱、操作代码或对象 ID',filter:['success','denied','failed'],
    columns:[['发生时间',r=>time(r.created_at)],['操作人',r=>pair(r.email||'系统',label(r.actor_type))],['操作',r=>label(r.action)],['对象',r=>pair(label(r.entity_type),r.entity_id)],['结果',status]]},
} satisfies Record<string,Fields>;
export type Section = keyof typeof tables | 'overview' | 'system' | 'traffic';
export type Filters = { page: number; search: string; status: string; recent: boolean };
export const initialFilters:Filters = {page:1,search:'',status:'',recent:false};
export function Grid({columns,rows}:{columns:Column[];rows:Row[]}) {
  return <div className="table-scroll"><table><thead><tr>{columns.map(([title])=><th key={title}>{title}</th>)}</tr></thead>
    <tbody>{rows.map(row=><tr key={String(row.id)}>{columns.map(([title,render])=><td key={title}>{render(row)}</td>)}</tr>)}</tbody></table></div>;
}
export function ListTools({section,filters,change}:{section:keyof typeof tables;filters:Filters;change:(next:Filters)=>void}) {
  const table:Fields=tables[section];
  return <><form className="filters" onSubmit={event=>{
    event.preventDefault();
    const search=String(new FormData(event.currentTarget).get('search')||'').trim();
    change({...filters,search,page:1});
  }}>
    <label className="search"><Icon name="search"/><input key={filters.search} type="search" name="search" aria-label="搜索关键词" placeholder={table.hint} defaultValue={filters.search} maxLength={120}/></label>
    <button type="submit" className="solid">搜索</button>
    <select aria-label="筛选状态" value={filters.status} onChange={e=>change({...filters,status:e.target.value,page:1})}>
      <option value="">全部状态</option>{table.filter.map(key=><option key={key} value={key}>{section==='payments' && key==='pending'?'待授权':label(key)}</option>)}
    </select>
    {section==='usage' && <select aria-label="时间范围" value={filters.recent?'day':'all'} onChange={e=>change({...filters,recent:e.target.value==='day',page:1})}>
      <option value="all">全部时间</option><option value="day">近 24 小时</option></select>}
    {(filters.status||filters.search||filters.recent) && <button className="flat" type="button" onClick={()=>change(initialFilters)}>清除筛选</button>}
  </form>{table.note && <p className="note">{table.note}</p>}</>;
}
export function ListResults({section,filters,data,change}:{section:keyof typeof tables;filters:Filters;data:List;change:(next:Filters)=>void}) {
  return <section className="card">{data.rows.length?<Grid rows={data.rows} columns={tables[section].columns}/>:
    <div className="empty"><Icon name="empty" size={28}/><p>{filters.search||filters.status||filters.recent?'没有符合条件的记录':'暂无记录'}</p></div>}
    <footer><span>第 {data.page} 页 · 本页 {data.rows.length} 条</span>
      <button disabled={data.page===1} onClick={()=>change({...filters,page:data.page-1})}><Icon name="left" size={14}/>上一页</button>
      <button disabled={!data.has_more} onClick={()=>change({...filters,page:data.page+1})}>下一页<Icon name="right" size={14}/></button></footer>
  </section>;
}
const serviceNames:Record<string,string>={database:'PostgreSQL',storage:'素材存储',mail:'邮件服务',websites:'网站托管',domains:'自定义域名',model:'建站模型密钥',photos:'图片服务',paypal:'PayPal 收款'};
const serviceValues:Record<string,string>={sandbox:'沙箱 · 仅管理员测试',connected:'已连接',disabled:'已关闭',smtp:'SMTP',postmark:'Postmark',s3:'S3',local:'本地',hosted:'托管模式',unconfigured:'未配置',pending_integration:'待接入',missing_configuration:'缺少配置'};
const queueNames:Record<string,string>={mail:'邮件',website:'网站生成',menu:'菜单识别',conversation:'工作区对话',photo:'图片处理'};
export function SystemView({data}:{data:System}) {
  return <div className="row-panels"><section className="card"><h2>服务配置</h2>
    {Object.entries(data.services).map(([key,value])=><div className="key-value" key={key}><span>{serviceNames[key]}</span>
      <strong>{typeof value==='boolean'?(value?'已配置':'未配置'):serviceValues[value]||value}</strong></div>)}
    <p className="note">显示当前配置，未向外部服务发起连通性测试。</p></section>
    <section className="card"><h2>等待和执行中的任务</h2>
    {Object.entries(data.queues).map(([key,n])=><div className="key-value" key={key}><span>{queueNames[key]}</span><strong>{n}</strong></div>)}</section></div>;
}
