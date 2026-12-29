import type { DefaultTreeAdapterMap } from 'parse5';
import type { WebsiteSnapshot } from './website-html.js';

type Element = DefaultTreeAdapterMap['element'];
type Node = DefaultTreeAdapterMap['node'];
type Translate = (en: string, zh: string, es: string) => string;

// Only platform-generated links use these destinations. Authored links keep the static HTML allowlist.
export function guestDisplay(snapshot: WebsiteSnapshot, fragment: DefaultTreeAdapterMap['documentFragment'], t: Translate) {
  const r = snapshot.restaurant;
  const address = [r.address_line1, r.address_line2, r.city, r.region, r.postal_code, r.country_code].filter(Boolean).join(', ');
  const phone = r.contact_phone && /^[+0-9() .-]{3,40}$/.test(r.contact_phone) && r.contact_phone.replace(/\D/g, '').length >= 7
    ? r.contact_phone.replace(/[^+0-9]/g, '') : '';
  const menu = !!snapshot.menu || snapshot.assets.some(a => a.kind === 'menu_source');
  const available = new Map<string, boolean>([
    ['restaurant-contact', !!(phone || r.contact_email)], ['restaurant-address', !!(r.address_line1 || r.city)],
    ['restaurant-menu', menu], ['restaurant-hours', !!(snapshot.opening_hours.length || phone)],
    ['restaurant-reservation', !!r.reservation_enabled], ['restaurant-description', !!r.description],
    ['restaurant-cuisine', !!r.cuisine_type],
  ]);
  const skip = new Set<Element>(), ids = new Set<string>(), removed = new Set<string>();
  const attr = (node: Element, key: string) => node.attrs.find(a => a.name === key)?.value;
  // Prune a heading and its wrapper only when every fact in that group is absent.
  // Keep mixed groups, ordinary prose, and unrelated sections.
  function visit(node: Node): number {
    if (!('tagName' in node)) return 0;
    const tag = node.tagName, id = attr(node,'id');
    if (id) ids.add(id);
    if (available.has(tag)) {
      if (available.get(tag)) return 2;
      skip.add(node);
      if (id) removed.add(id);
      return 1;
    }
    if (['restaurant-name','restaurant-image','img','a','video'].includes(tag)) return 2;
    let flags = 0;
    for (const child of node.childNodes) {
      flags |= visit(child);
      if (child.nodeName === '#text' && 'value' in child && child.value.trim() && !/^h[1-6]$/.test(tag)) flags |= 2;
    }
    if (flags === 1 && ['div','section','aside','article','p','li','footer','span','address'].includes(tag)) {
      skip.add(node);
      if (id) removed.add(id);
    }
    return flags;
  }
  for (const node of fragment.childNodes) visit(node);
  let menuId = 'site-dining-menu';
  while (ids.has(menuId)) menuId += '-1';
  const actions: string[] = [];
  if (menu) actions.push(`<a href="#${menuId}">${t('Menu','菜单','Menú')}</a>`);
  if (phone) actions.push(`<a href="tel:${phone}">${t('Call','致电','Llamar')}</a>`);
  if (r.address_line1 && (r.city || r.postal_code)) actions.push(`<a href="https://www.google.com/maps/dir/?api=1&amp;destination=${encodeURIComponent(address)}" target="_blank" rel="noopener noreferrer">${t('Directions','导航','Cómo llegar')}</a>`);
  if (r.reservation_enabled) actions.push(`<a href="__SITE_RESERVE__">${t('Reserve','订位','Reservar')}</a>`);
  return {
    skip: (node: Element) => skip.has(node) || (node.tagName === 'a' && removed.has((attr(node,'href') ?? '').slice(1))),
    menuId, phone, available,
    bar: actions.length ? `<nav class="site-quick-actions" aria-label="${t('Quick links','快捷操作','Accesos rápidos')}">${actions.join('')}</nav>` : '',
  };
}

export const displayCss = `
:where(h1,h2,h3,p,li,address,a){overflow-wrap:anywhere}
:where(p,li){line-height:1.55}
[data-photo]{min-width:0;max-width:100%;margin-inline:auto}
[data-photo]>img{display:block;width:100%;height:auto;max-height:none;object-fit:contain}
[data-photo="portrait"]{width:min(100%,28rem);height:auto;max-height:none}
[data-photo="logo"]{width:min(100%,12rem)}
[data-photo]>small{display:block;margin-top:.5rem;font:500 .8125rem/1.5 system-ui;letter-spacing:.015em}
.site-menu-item-heading{align-items:baseline}
.site-menu-price{font-variant-numeric:tabular-nums}
.site-reservation-notice{color:inherit}
.site-quick-actions{display:none}
@media(max-width:700px){
html:has(.site-quick-actions){scroll-padding-bottom:calc(5rem + env(safe-area-inset-bottom))}
body:has(.site-quick-actions){padding-bottom:calc(4rem + env(safe-area-inset-bottom))}
nav.site-quick-actions{display:flex;position:fixed;inset:auto 0 0;z-index:1000;background:#172c23;color:#fff;box-shadow:0 -2px 14px #0002;padding:5px 4px calc(5px + env(safe-area-inset-bottom));gap:0}
nav.site-quick-actions a{flex:1;display:grid;place-items:center;min-width:0;min-height:46px;text-align:center;font:600 .875rem/1.25 system-ui;color:inherit;text-decoration:none;padding:4px;letter-spacing:normal;text-transform:none}
nav.site-quick-actions a+a{border-left:1px solid #ffffff45}
nav.site-quick-actions a:focus-visible{outline-offset:-3px}
.site-menu-description{font-size:1rem}
}`;

// Opt in only for the first section. Archived versions are recompiled and verified byte for byte.
export function supportsCover(asset: WebsiteSnapshot['assets'][number]) {
  return asset.origin !== 'ai_illustration' && ['restaurant_photo', 'dish_photo'].includes(asset.kind)
    && asset.mime_type.startsWith('image/');
}

export function openingCover(fragment: DefaultTreeAdapterMap['documentFragment'], snapshot: WebsiteSnapshot) {
  const elements = (parent: Element | typeof fragment) =>
    parent.childNodes.filter((node): node is Element => 'tagName' in node);
  const section = elements(fragment)[0];
  if (section?.tagName !== 'section') return;
  const [image, copy, extra] = elements(section);
  if (image?.tagName !== 'restaurant-image' || copy?.tagName !== 'div' || extra) return;
  if (!image.attrs.some(a => a.name === 'data-layout' && a.value === 'cover')) return;
  const id = image.attrs.find(a => a.name === 'data-asset-id')?.value;
  const asset = snapshot.assets.find(a => a.id === id);
  if (asset && supportsCover(asset)) return { section, image, asset };
}

export const coverCss = `
body:has([data-site-cover]){margin:0;padding-inline:0;padding-top:0;max-width:none}
section[data-site-cover]{position:relative;isolation:isolate;display:grid;grid-template-columns:minmax(0,1fr);align-content:end;
  width:100%;max-width:none;min-height:100vh;min-height:100svh;margin:0;padding:0;overflow:hidden;background:#19221e;color:#fff}
[data-site-cover]>[data-photo]{position:absolute;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:0;border:0;border-radius:0;overflow:hidden}
[data-site-cover]>[data-photo]>img{width:100%;height:100%;max-width:none;object-fit:cover;object-position:var(--cover-focus,50% 50%)}
[data-site-cover]>[data-photo="portrait"][data-storefront]>img{object-position:var(--cover-focus,50% 10%)}
[data-site-cover]>[data-photo]::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(180deg,transparent 18%,#0b100e25 48%,#0b100e94 83%,#0b100ede)}
[data-site-cover]>div:last-child{position:relative;min-width:0;padding:clamp(1.25rem,6vw,6rem);padding-top:clamp(4rem,15vh,10rem);
  background:linear-gradient(transparent,#080e0bc9 40%,#080e0b66);overflow-wrap:anywhere;color:#fff}
[data-site-cover] h1{color:inherit;text-wrap:balance;line-height:1.02;margin:.12em 0 .32em;font-size:clamp(2.5rem,8vw,7.5rem)}
[data-site-cover] a{display:inline-flex;align-items:center;justify-content:center;min-height:44px;max-width:100%;white-space:normal}
[data-site-cover] a:focus-visible{outline:3px solid white;outline-offset:4px}
@media(max-width:700px){
  body:has(.site-quick-actions) [data-site-cover]>div:last-child{padding-bottom:calc(5.25rem + env(safe-area-inset-bottom))}
  [data-site-cover] h1{font-size:clamp(2.2rem,11vw,4rem)}
}
@media(prefers-reduced-motion:no-preference){
  @keyframes tf-cover-settle{from{transform:scale(1.035)}to{transform:scale(1)}}
  @keyframes tf-cover-enter{from{opacity:.2;transform:translateY(12px)}to{opacity:1;transform:none}}
  [data-site-cover]>[data-photo] img{animation:tf-cover-settle 2.8s ease-out}
  [data-site-cover]>div:last-child{animation:tf-cover-enter .55s ease-out}
  [data-site-cover] a{transition:transform .18s ease,box-shadow .18s ease}
  @media(hover:hover){[data-site-cover] a:hover{transform:translateY(-3px);box-shadow:0 6px 18px #0003}}
}`;
