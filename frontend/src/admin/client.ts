export type Session = { email: string | null; csrf_token: string; deadline?: string };
export type Row = Record<string,string | number | boolean | null>;
export type Day = { day: string; users: number; restaurants: number };
export type Overview = { metrics: Record<string, number>; days: Day[]; latest: Row[] };
export type System = { services: Record<string,string | boolean>; queues: Record<string,number> };
export type List = { rows: Row[]; page: number; has_more: boolean };
export type TrafficDay = {day:string;pv:number;uv:number;active:number;site_pv:number;forms:number};
export type Traffic = {
  start:string|null; days:TrafficDay[];
  totals:{pv:number;uv:number;converted:number;dau:number;wau:number;mau:number};
  segments:Array<{dimension:string;key:string;views:number}>;
  sites:Array<{name:string;views:number;clicks:number;forms:number}>;
  cohort:{registered:number;verified:number;created:number;published:number;paid:number};
  retention:Array<{n:number;eligible:number;returned:number}>;
};
export type Report = (Overview | System | List | {traffic:Traffic}) & { deadline: string; generated_at: string };

export class RequestError extends Error {
  constructor(readonly status: number) { super(String(status)); }
}
export async function request<T>(path: string, token?: string, body?: object, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(18000);
  const response = await fetch('/api/v1/admin/' + path, {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
    referrerPolicy: 'same-origin', redirect: 'error', signal: signal ? AbortSignal.any([timeout,signal]) : timeout,
    headers: token ? { 'Content-Type':'application/json','X-CSRF-Token':token } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new RequestError(response.status);
  return response.status === 204 ? undefined as T : response.json();
}

export function message(error: unknown) {
  if (error instanceof RequestError) {
    if (error.status === 429) return '操作过于频繁，请稍后再试。';
    if (error.status === 404) return '此地址尚未启用管理台。';
    if (error.status === 401) return '登录信息不正确，或此账号没有管理权限。';
    if (error.status === 403) return '验证已过期，请重新登录。';
    if (error.status === 422) return '请检查邮箱和密码的格式。';
  }
  return '暂时无法连接管理台，请稍后重试。';
}
