import { useState } from 'react';
import type { Traffic, TrafficDay } from './client';
import './traffic.css';

export type Range={from:string;to:string};
const date=(ago=0)=>new Date(Date.now()-ago*86400000).toISOString().slice(0,10);
const pct=(count:number,total:number)=>total?(100*count/total).toFixed(1)+'%':'—';
const num=(value:number)=>value.toLocaleString('zh-CN');
const names:Record<string,string>={
  home:'首页',examples:'案例',pricing:'价格',register:'注册',login:'登录',app:'工作区',usage:'用量',
  sessions:'账号安全',billing:'账单',auth:'账号验证与找回',legal:'条款与隐私',desktop:'电脑',mobile:'手机',tablet:'平板',
  internal:'站内跳转',direct:'直接或来源未知',search:'搜索引擎',social:'社交媒体',referral:'其他外部链接',
};
const regions=new Intl.DisplayNames(['zh-CN'],{type:'region'});

export function TrafficDates({range,change}:{range?:Range;change:(value:Range)=>void}) {
  const today=date(), first=date(89);
  const current=range??{from:date(6),to:today};
  const [draft,setDraft]=useState(current);
  const invalid=draft.from>draft.to || !draft.from || !draft.to;
  return <form className="traffic-dates" onSubmit={e=>{e.preventDefault();if(!invalid)change({...draft});}}>
    <div className="switch">{([['今天',0,0],['昨天',1,1],['近 7 天',6,0],['近 30 天',29,0]] as const).map(([title,a,b])=>{
      const next={from:date(a),to:date(b)};
      return <button type="button" key={title} aria-pressed={current.from===next.from&&current.to===next.to}
        onClick={()=>{change(next);setDraft(next);}}>{title}</button>;
    })}</div>
    <label>从<input aria-label="开始日期" type="date" required value={draft.from} min={first} max={today} onChange={e=>setDraft({...draft,from:e.target.value})}/></label>
    <label>至<input aria-label="结束日期" type="date" required value={draft.to} min={draft.from||first} max={today} onChange={e=>setDraft({...draft,to:e.target.value})}/></label>
    <button disabled={invalid}>应用</button><small>UTC · 最近 90 天</small>
    {invalid && <small role="alert">请选择有效的起止日期</small>}
  </form>;
}
const pairs=[['平台访问','pv','浏览量','uv','独立访客'],['登录活跃','active','活跃账号','uv','独立访客'],['餐厅网站','site_pv','浏览量','forms','预订表单']] as const;
function Trend({days}:{days:TrafficDay[]}) {
  const [mode,setMode]=useState(0);
  const [inspect,setInspect]=useState<number>();
  const [,key,label,key2,label2]=pairs[mode];
  const step=Math.max(1,Math.ceil(Math.max(...days.flatMap(d=>[d[key],d[key2]]))/4));
  const current=days[inspect??days.length-1];
  const labels=new Set(Array.from({length:Math.min(5,days.length)},(_,i)=>Math.round(i*(days.length-1)/Math.min(4,Math.max(days.length-1,1)))));
  return <section className="card traffic-panel">
    <header><h2>每日趋势</h2><div className="switch">{pairs.map(([title],i)=>
      <button key={title} aria-pressed={mode===i} onClick={()=>setMode(i)}>{title}</button>)}</div></header>
    <div className="legend"><span>{label}<b>{num(current[key])}</b></span><span>{label2}<b>{num(current[key2])}</b></span><small>{current.day}</small></div>
    <div className="graph">
      {[4,3,2,1,0].map(n=><div className="guide" key={n}><span>{num(n*step)}</span></div>)}
      <div className="bars month" role="group" aria-label="按天查看流量">
        {days.map((d,i)=><button key={d.day} className={d===current?'focused':''}
          onPointerEnter={()=>setInspect(i)} onFocus={()=>setInspect(i)} onClick={()=>setInspect(i)}
          aria-label={[d.day,label,d[key],label2,d[key2]].join(' ')}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {[key,key2].map((k,j)=><rect key={k} x={j?52:12} y={100-d[k]*25/step} width={36} height={d[k]*25/step}/>)}
          </svg>{labels.has(i)&&<span>{d.day.slice(5).replace('-','/')}</span>}
        </button>)}
      </div>
    </div>
  </section>;
}
function Rows({rows,total}:{rows:[string,number][];total:number}) {
  if (!rows.length) return <p className="traffic-none">所选时段暂无浏览记录</p>;
  return <div className="rank-list">{rows.map(([title,count])=><div key={title}>
    <span>{title}</span><b>{num(count)}</b><small>{pct(count,total)}</small>
    <progress max={total||1} value={count} aria-label={title}/>
  </div>)}</div>;
}
export function TrafficView({data}:{data:Traffic}) {
  const {days,totals:t,segments,cohort:c,retention,sites}=data;
  const end=days.at(-1)!.day;
  const sitePV=days.reduce((sum,d)=>sum+d.site_pv,0);
  const stages:[string,number][]=[['注册账号',c.registered],['验证邮箱',c.verified],['创建餐厅',c.created],['网站已发布',c.published],['有付费记录',c.paid]];
  return <div className="traffic">
    <p className="traffic-info">{days[0].day} 至 {end} · {data.start?'首条保留的平台访问记录为 '+data.start.slice(0,10)+'，更早的主站流量无法回补。':'平台尚未收到访问记录。餐厅网站沿用已有统计。'}</p>
    <div className="metrics">{[['平台浏览量 PV',num(t.pv)],['独立访客 UV',num(t.uv)],['访问后注册率',pct(t.converted,t.uv)],['餐厅网站浏览量',num(sitePV)]].map(([label,value])=>
      <div key={label} className="card metric"><span>{label}</span><strong>{value}</strong></div>)}</div>
    <div className="traffic-grid wide">
      <Trend days={days}/>
      <section className="card traffic-panel"><header><h2>活跃账号</h2><small>截至 {end}</small></header>
        <div className="activity">{[['当日 DAU',t.dau],['近 7 天 WAU',t.wau],['近 30 天 MAU',t.mau]].map(([label,count])=>
          <p key={label}>{label}<b>{num(Number(count))}</b></p>)}</div>
        <div className="retention">{[1,7].map(n=>{const row=retention.find(r=>r.n===n);
          return <p key={n}>{n===1?'次日':'第 7 日'}回访率<b>{row?pct(row.returned,row.eligible):'—'}</b><small>{row?row.returned+' / '+row.eligible+' 个账号':'暂无完整观察期'}</small></p>;
        })}</div>
      </section>
    </div>
    <div className="traffic-grid">{[['channel','访问来源'],['device','设备类型'],['country','国家与地区'],['page','热门页面']].map(([dimension,title])=>{
      const rows=segments.filter(s=>s.dimension===dimension);
      return <section className="card traffic-panel" key={dimension}><header><h2>{title}</h2><small>浏览量 / 占比</small></header>
        <Rows total={t.pv} rows={rows.map(({key,views})=>[dimension==='country'?(key==='ZZ'?'未知地区':regions.of(key)??key):names[key]??key,views])}/>
        {dimension==='country'&&<small>地区为估算值 · <a href="https://db-ip.com/" rel="noreferrer" target="_blank">IP Geolocation by DB-IP</a></small>}
      </section>;
    })}</div>
    <div className="traffic-grid wide">
      <section className="card traffic-panel"><header><h2>餐厅网站排行</h2><small>前 10 家</small></header>
      {sites.length?<div className="table-scroll"><table><thead><tr><th>餐厅</th><th>浏览量</th><th>预订入口</th><th>表单浏览</th></tr></thead>
        <tbody>{sites.map((r,i)=><tr key={i}><td>{r.name}</td><td>{num(r.views)}</td><td>{num(r.clicks)}</td><td>{num(r.forms)}</td></tr>)}</tbody></table></div>
        :<p className="traffic-none">该时段没有餐厅网站访问记录</p>}</section>
      <section className="card traffic-panel"><header><h2>新注册账号转化</h2></header>
        <Rows rows={stages} total={c.registered}/><small>所选时段注册的账号，截至当前依次完成各阶段的比例。支付功能未开放时不会产生新付费。</small></section>
    </div>
    <details className="card traffic-panel"><summary>统计口径与隐私</summary>
      <p>平台浏览量按可见页面打开和切换计数。独立访客按第一方浏览器标识在区间内去重，清除 Cookie 或换设备会重复计数。站内跳转单列。访问后注册率为区间内完成注册的访客数（{num(t.converted)}）除以独立访客数。</p>
      <p>活跃账号指有登录态浏览记录的账号。回访率从所选区间首次活跃日开始计算，仅纳入区间内已完整度过次日或第 7 日的账号。短期数据可能不完整。</p>
      <p>餐厅网站按服务端成功响应计数，预订入口和表单浏览均非预订成功。所有日期按 UTC 汇总，可能与商家按当地时间看到的数据不同。统计不含管理台，开启 DNT 或 GPC 的浏览器不会提交平台访问。</p>
    </details>
  </div>;
}
