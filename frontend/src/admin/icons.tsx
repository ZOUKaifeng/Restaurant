const lines = {
  traffic: 'M3 3v17h18 M6 15l5-6 4 3 6-8 M16 4h5v5',
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  users: 'M14 20v-1a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v1 M8 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 1 0 0 7 M15 3.3a3.5 3.5 0 0 1 0 6.5 M17 14a5 5 0 0 1 5 5v1',
  restaurants: 'M4 10v11h16V10 M2 8l2-5h16l2 5a2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 2.5 2.5 0 0 1-5 0 M9 21v-6h6v6',
  websites: 'M3 4h18v16H3z M3 9h18 M6 6.5h.2m2.8 0h.2',
  domains: 'M21.5 12a9.5 9.5 0 1 0-19 0 9.5 9.5 0 1 0 19 0 M2.5 12h19 M12 2.5C6 8 6 16 12 21.5 18 16 18 8 12 2.5',
  usage: 'M3 20h18 M5 16v-5 M12 16V4 M19 16V8',
  credits: 'M19 7c0 2.2-3.2 4-7 4s-7-1.8-7-4 3.2-4 7-4 7 1.8 7 4z M5 7v10c0 2.2 3.2 4 7 4s7-1.8 7-4V7 M5 12c0 2.2 3.2 4 7 4s7-1.8 7-4',
  payments: 'M5 3h14v18l-4-2-3 2-3-2-4 2V3z M9 8h6 M9 12h6',
  subscriptions: 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M2 10h20 M6 15h4',
  system: 'M2 12h5l3-8 4 16 3-8h5',
  audit: 'M14 3H5v18h14V8z M14 3v5h5 M9 12h6 M9 16h5',
  logout: 'M10 4H4v16h6 M9 12h12 M16 7l5 5-5 5',
  refresh: 'M3 10a9 9 0 0 1 15-4l2 2 M20 3v5h-5 M21 14a9 9 0 0 1-15 4l-2-2 M4 21v-5h5',
  right: 'M9 5l7 7-7 7', left:'M15 5l-7 7 7 7', arrow:'M4 12h16 M14 6l6 6-6 6',
  search:'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0 M15 15l6 6',
  menu:'M3 5h18 M3 12h18 M3 19h18', close:'M5 5l14 14 M5 19 19 5',
  shield:'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M8 12l3 3 5-6',
  empty:'M4 5h16l2 10v5H2v-5z M2 15h6l1 2h6l1-2h6',
};
export function Icon({ name, size=17 }:{ name:keyof typeof lines; size?:number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={lines[name]}/></svg>;
}
export function Wordmark() { return <span className="wordmark">TABLE FOLK<i /></span>; }
