import { useState } from 'react';
import type { Day, Overview } from './client';
import { Grid, tables, type Section, type Filters } from './tables';
import { Icon } from './icons';

export type Navigate = (section: Section, preset?: Partial<Filters>) => void;
const totals = [['users','注册用户'],['restaurants','餐厅总数'],['websites','已发布网站'],['subscriptions','有效订阅']] as const;
const tasks = [
  ['pending_users','待验证邮箱','users','pending_verification'],
  ['pending_domains','待验证域名','domains','pending'],
  ['error_domains','异常域名','domains','error'],
  ['failed_calls','AI 调用失败 · 24h','usage','failed'],
] as const;

function Trend({days}:{days:Day[]}) {
  const [period,setPeriod]=useState(7);
  const [focus,setFocus]=useState<number|null>(null);
  const series=days.slice(-period);
  const max=Math.max(...series.flatMap(d=>[d.users,d.restaurants]),1);
  const step=Math.ceil(max/4);
  const total=(key:'users'|'restaurants')=>series.reduce((n,d)=>n+d[key],0).toLocaleString();
  const active=focus===null?undefined:series[focus];
  return <section className="card trend">
    <header><h2>新增趋势</h2><div className="switch">
      {[7,30].map(n=><button key={n} aria-pressed={n===period} onClick={()=>{setFocus(null);setPeriod(n);}}>近 {n} 天</button>)}</div></header>
    <div className="legend">
      <span>用户 <b>{active?active.users:total('users')}</b></span>
      <span>餐厅 <b>{active?active.restaurants:total('restaurants')}</b></span>
      <small>{active?active.day:'UTC'}</small>
    </div>
    <div className="graph" role="group" aria-label="每日新增用户和餐厅">
      {[4,3,2,1,0].map(n=><div key={n} className="guide"><span>{n*step}</span></div>)}
      <div className={'bars '+(period===30?'month':'')}>
        {series.map((d,i)=><button key={d.day} className={focus===i?'focused':''} onFocus={()=>setFocus(i)} onBlur={()=>setFocus(null)}
          onPointerEnter={()=>setFocus(i)} onPointerLeave={()=>setFocus(null)} onClick={()=>setFocus(i)}
          aria-label={d.day+'，用户 '+d.users+'，餐厅 '+d.restaurants}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {(['users','restaurants'] as const).map((key,j)=>{
              const y=d[key]*25/step;
              return <rect key={key} x={j===0?14:53} y={100-y} width="33" height={y} rx="1"/>;
            })}
          </svg>
          {(period===7||i%6===0||i===29) && <span>{d.day.slice(5).replace('-','/')}</span>}
        </button>)}
      </div>
    </div>
  </section>;
}
export default function OverviewView({data,go}:{data:Overview;go:Navigate}) {
  const {metrics,days,latest}=data;
  return <>
    <div className="metrics">{totals.map(([key,title])=><button key={key} className="card metric"
      onClick={()=>go(key,key==='websites'?{status:'published'}:key==='subscriptions'?{status:'active'}:{})}>
      <span><Icon name={key}/>{title}</span><strong>{metrics[key==='websites'?'published':key].toLocaleString()}</strong>
      <Icon name="right" size={15}/>
    </button>)}</div>
    <div className="row-panels">
      <Trend days={days}/>
      <section className="card tasks"><header><h2>需要关注</h2></header>
        {tasks.map(([key,title,section,status])=><button key={key} onClick={()=>go(section,{status,recent:section==='usage'})}>
          <span>{title}</span><strong className={metrics[key]?'marked':''}>{metrics[key].toLocaleString()}</strong><Icon name="right" size={15}/>
        </button>)}
      </section>
    </div>
    <section className="card latest">
      <header><h2>最近注册</h2><button className="flat" onClick={()=>go('users')}>全部用户<Icon name="arrow" size={15}/></button></header>
      <Grid rows={latest} columns={tables.users.columns.slice(0,5)}/>
    </section>
  </>;
}
