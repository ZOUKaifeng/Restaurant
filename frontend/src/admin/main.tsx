import { useState, useEffect, useRef, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { message, request, RequestError, type Session, type Report } from './client';
import OverviewView, { type Navigate } from './Overview';
import { ListTools, ListResults, SystemView, initialFilters, type Section, time } from './tables';
import { Icon, Wordmark } from './icons';
import './admin.css';
import { TrafficView, TrafficDates, type Range } from './Traffic';

const names:Record<Section,string> = {overview:'数据总览', traffic:'流量分析', users:'用户管理', restaurants:'餐厅管理', websites:'网站管理',
  domains:'域名管理', usage:'AI 用量', credits:'积分管理', subscriptions:'订阅管理', payments:'沙箱交易', system:'系统状态', audit:'操作日志'};
const groups = [['平台',['overview','traffic','users','restaurants','websites','domains']],['用量与账单',['usage','credits','subscriptions','payments']],['系统',['system','audit']]] as const;
function currentSection():Section {
  const key=location.hash.slice(1);
  return Object.hasOwn(names,key)?key as Section:'overview';
}

function Login({session,notice,onLogin,reload}:{session:Session|null;notice:string;onLogin:(session:Session)=>void;reload:(note?:string)=>void}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!session||busy) return;
    const form=event.currentTarget;
    const data=new FormData(form);
    form.querySelector<HTMLInputElement>('input[type=password]')!.value='';
    setBusy(true);setError('');
    try {
      const result=await request<Session>('login',session.csrf_token,{email:data.get('email'),password:data.get('password')});
      onLogin(result);
    } catch(err) {
      if(err instanceof RequestError && err.status===403) reload(message(err));
      else setError(message(err));
    } finally { setBusy(false); }
  }
  return <main className="signin">
    <div className="scene"><Wordmark/></div>
    <section><div className="login-box">
      <Wordmark/><p className="overline">Table Folk / Admin</p>
      <h1>管理台登录</h1><p className="hint">仅限已授权的平台管理员进入</p>
      {session && <form onSubmit={submit}>
        <label>邮箱<input name="email" type="email" autoComplete="username" maxLength={254} required placeholder="name@example.com"/></label>
        <label>密码<input name="password" type="password" autoComplete="current-password" required maxLength={128} placeholder="请输入密码"/></label>
        <button className="solid" disabled={busy}>{busy?'正在登录…':'登录管理台'}<Icon name="arrow"/></button>
      </form>}
      {!session && !notice && <p role="status">正在连接…</p>}
      {(error||notice) && <p className="error" role="alert">{error||notice}</p>}
      {!session && notice && <button onClick={()=>reload()}>重新连接</button>}
    </div></section>
  </main>;
}

function Console({session,reload}:{session:Session;reload:(note?:string)=>void}) {
  const [section,setSection]=useState(currentSection);
  const [range,setRange]=useState<Range>();
  const [filters,setFilters]=useState(initialFilters);
  const [revision,refresh]=useState(0);
  const [result,setResult]=useState<Report|null>(null);
  const [error,setError]=useState('');
  const [logoutError,setLogoutError]=useState('');
  const [open,setOpen]=useState(false);
  const [leaving,setLeaving]=useState(false);
  const [deadline,setDeadline]=useState(session.deadline!);
  const drawer=useRef<HTMLDialogElement>(null);
  const go:Navigate=(key,preset)=>{
    if(key!==section) history.pushState(null,'','#'+key);
    setResult(null); setError(''); setSection(key);setFilters({...initialFilters,...preset});setOpen(false);
    window.scrollTo(0,0);
  };
  useEffect(()=>{
    const onHash=()=>{setSection(currentSection());setResult(null);setFilters({...initialFilters});setOpen(false);};
    window.addEventListener('hashchange',onHash);
    return ()=>window.removeEventListener('hashchange',onHash);
  },[]);
  useEffect(()=>{
    const dialog=drawer.current!;
    if(open) dialog.showModal(); else dialog.close();
  },[open]);
  useEffect(()=>{
    const expire=()=>reload('登录已过期，请重新登录。');
    const left=()=>Date.parse(deadline)-Date.now();
    const onVisible=()=>{if(!document.hidden && left()<=0) expire();};
    const timer=window.setTimeout(expire,Math.max(0,left()));
    document.addEventListener('visibilitychange',onVisible);
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',onVisible);};
  },[deadline,reload]);
  const list=section!=='overview' && section!=='system' && section!=='traffic';
  useEffect(()=>{
    if(leaving) return;
    document.title=names[section]+' · Table Folk 管理台';
    const controller=new AbortController();
    setError('');
    request<Report>('reports/'+section,session.csrf_token,list?filters:section==='traffic'?range??{}:{},controller.signal).then(data=>{
      if(!controller.signal.aborted) {setResult(data);setDeadline(data.deadline);}
    }).catch(err=>{
      if(controller.signal.aborted) return;
      if(err instanceof RequestError && [401,403].includes(err.status)) reload('会话已失效，请重新登录。');
      else setError(message(err));
    });
    return ()=>controller.abort();
  },[section,filters,session,revision,leaving,list,reload,range]);
  async function logout() {
    if(leaving) return;
    setLeaving(true);setOpen(false);setLogoutError('');setResult(null);
    try { await request('logout',session.csrf_token,{});reload(); }
    catch(err) {
      if(err instanceof RequestError && [401,403].includes(err.status)) reload();
      else {setLogoutError('退出失败，请检查连接后重试。');setLeaving(false);}
    }
  }
  const nav=<>
    <div className="brand"><Wordmark/><span>管理台</span></div>
    <nav aria-label="管理台导航">{groups.map(([title,keys])=><div key={title}><p>{title}</p>
      {keys.map(key=><button key={key} aria-current={section===key?'page':undefined} onClick={()=>go(key)}><Icon name={key}/>{names[key]}</button>)}</div>)}</nav>
    <div className="identity"><span className="avatar">{session.email![0].toUpperCase()}</span>
      <div>管理员<small title={session.email!}>{session.email}</small></div>
      <button aria-label="退出登录" title="退出登录" disabled={leaving} onClick={logout}><Icon name="logout"/></button></div>
  </>;
  const update=()=>{setResult(null);refresh(n=>n+1);};
  return <div className="layout">
    <aside>{nav}</aside>
    <dialog ref={drawer} onClose={()=>setOpen(false)} onClick={e=>{if(e.target===drawer.current)setOpen(false);}}>
      <div className="drawer"><button className="close" aria-label="关闭菜单" onClick={()=>setOpen(false)}><Icon name="close"/></button>{nav}</div>
    </dialog>
    <main className="workspace">
      <div className="mobile"><button aria-label="打开菜单" onClick={()=>setOpen(true)}><Icon name="menu" size={21}/></button><Wordmark/>
        <button aria-label="退出登录" onClick={logout} disabled={leaving}><Icon name="logout"/></button></div>
      <div className="content">
        <header className="topline"><h1>{names[section]}</h1><span className="readonly"><Icon name="shield" size={14}/>只读</span>
          <div className="updated">{result && <small>更新于 {time(result.generated_at)}</small>}
            <button aria-label="刷新数据" disabled={leaving||(!result&&!error)} onClick={update}><Icon name="refresh" size={15}/><span>刷新</span></button></div>
        </header>
        {logoutError && <p className="error" role="alert">{logoutError}</p>}
        {section==='traffic' && <TrafficDates range={range} change={next=>{setResult(null);setRange(next);}}/>}
        {list && <ListTools key={section} section={section} filters={filters} change={next=>{setResult(null);setFilters({...next});}}/>}
        {error ? <div className="card empty" role="alert">{error}<button onClick={update}>重试</button></div>:
          !result?<div className="card empty" role="status">{leaving?'正在退出…':'正在读取数据…'}</div>:
          'traffic' in result?<TrafficView data={result.traffic}/>:
          'metrics' in result?<OverviewView data={result} go={go}/>:
          'queues' in result?<SystemView data={result}/>:
          list?<ListResults section={section} filters={filters} data={result} change={next=>{setResult(null);setFilters(next);}}/>:null}
      </div>
    </main>
  </div>;
}

function AdminApp() {
  const [session,setSession]=useState<Session|null>(null);
  const [notice,setNotice]=useState('');
  const [revision,setRevision]=useState(0);
  const reload=useRef((note='')=>{
    document.title='平台管理台 · Table Folk';
    setSession(null);setNotice(note);setRevision(n=>n+1);
  }).current;
  useEffect(()=>{
    const controller=new AbortController();
    request<Session>('session',undefined,undefined,controller.signal).then(data=>{
      if(!controller.signal.aborted) setSession(data);
    }).catch(error=>{if(!controller.signal.aborted) setNotice(message(error));});
    return ()=>controller.abort();
  },[revision]);
  useEffect(()=>{
    const restore=(event:PageTransitionEvent)=>{if(event.persisted) reload();};
    window.addEventListener('pageshow',restore);
    return ()=>window.removeEventListener('pageshow',restore);
  },[reload]);
  if(!session?.email) return <Login key={revision} session={session} notice={notice} onLogin={setSession} reload={reload}/>;
  return <Console session={session} reload={reload}/>;
}
createRoot(document.getElementById('root')!).render(<AdminApp/>);
