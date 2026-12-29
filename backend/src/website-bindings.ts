import { parseFragment, Tokenizer, type DefaultTreeAdapterMap } from 'parse5';
import type { WebsiteRawSource } from './website-content-types.js';
import type { WebsiteSnapshot } from './website-html.js';
import type { WebsiteDiagnostic } from './website-agent-types.js';

const components = new Set(['restaurant-name', 'restaurant-description', 'restaurant-cuisine', 'restaurant-address',
  'restaurant-copy', 'restaurant-contact', 'restaurant-hours', 'restaurant-menu', 'restaurant-image', 'restaurant-reservation']);
export function websiteBindingDiagnostics(raw: WebsiteRawSource, snapshot: WebsiteSnapshot): WebsiteDiagnostic[] {
  // 与现有渲染器一样展开合法自闭合组件，避免 parse5 把后续自由文本误吞进组件子树。
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, {
    onStartTag(token) {
      if (token.selfClosing && components.has(token.tagName) && token.location) {
        const { startOffset: start, endOffset: end } = token.location;
        edits.push({ start, end, text: raw.html_body.slice(start, end).replace(/\/\s*>$/, '>') + `</${token.tagName}>` });
      }
    },
    onEndTag() {}, onCharacter() {}, onWhitespaceCharacter() {}, onNullCharacter() {}, onComment() {}, onDoctype() {}, onEof() {},
  });
  let cursor = 0;
  const chunks: string[] = [];
  tokenizer.write(raw.html_body, true);
  for (const edit of edits) { chunks.push(raw.html_body.slice(cursor, edit.start), edit.text); cursor = edit.end; }
  chunks.push(raw.html_body.slice(cursor));
  const free: string[] = [], phoneText: string[] = [], phoneAttributes: string[] = [];
  const textBreaks = new Set('address article aside blockquote br dd details div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul'.split(' '));
  const pieces: Array<{ value: string; offset: number }> = [];
  let fixedContact: number | undefined;
  const originalOffset = (offset: number) => {
    let delta = 0;
    for (const edit of edits) {
      const expandedStart = edit.start + delta;
      if (offset < expandedStart) break;
      if (offset < expandedStart + edit.text.length) return edit.start;
      delta += edit.text.length - (edit.end - edit.start);
    }
    return offset - delta;
  };
  const walk = (node: DefaultTreeAdapterMap['node']) => {
    if (node.nodeName === '#text') {
      const value = (node as DefaultTreeAdapterMap['textNode']).value;
      free.push(value); phoneText.push(value); pieces.push({ value, offset: originalOffset(node.sourceCodeLocation?.startOffset ?? 0) }); return;
    }
    if (!('tagName' in node)) return;
    for (const attr of node.attrs) {
      if ((node.tagName === 'a' || node.tagName === 'area') && attr.name === 'href' && /^(?:tel|mailto):/i.test(attr.value)) fixedContact ??= originalOffset(node.sourceCodeLocation?.attrs?.[attr.name]?.startOffset ?? 0);
      if (['title', 'alt', 'aria-label'].includes(attr.name) || (node.tagName === 'restaurant-copy' && ['en','zh','es'].includes(attr.name))) { free.push(attr.value); phoneAttributes.push(attr.value); pieces.push({ value: attr.value, offset: originalOffset(node.sourceCodeLocation?.attrs?.[attr.name]?.startOffset ?? 0) }); }
    }
    // 组件保留自身属性，仅替换子内容；电话只能在同一文案流中跨行内标签拼接。
    if (components.has(node.tagName)) { phoneText.push('\n'); return; }
    if (textBreaks.has(node.tagName)) phoneText.push('\n');
    for (const child of node.childNodes) walk(child);
    if (textBreaks.has(node.tagName)) phoneText.push('\n');
  };
  for (const node of parseFragment(chunks.join(''), { sourceCodeLocationInfo: true }).childNodes) walk(node);
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const diagnostics: WebsiteDiagnostic[] = [];
  const report = (component: string, value: string, offset?: number) => {
    const position = offset ?? pieces.find(piece => normalize(piece.value).includes(normalize(value)))?.offset ?? 0;
    const prefix = raw.html_body.slice(0, position).split('\n');
    diagnostics.push({ file: 'index.html', line: prefix.length, column: prefix.at(-1)!.length + 1,
      code: 'FACT_BINDING_REQUIRED',
      message: `写死的资料「${Array.from(value).slice(0, 70).join('')}」无法随表单更新。改用 <${component}></${component}>；删除介绍、页脚和属性中的重复事实，保留布局与 CSS。` });
  };
  if (fixedContact !== undefined) report('restaurant-contact', 'tel/mailto 链接', fixedContact);
  const text = normalize(free.join(' '));
  const r = snapshot.restaurant;
  const wordCharacter = '(?![\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])[\\p{L}\\p{M}\\p{N}_-]';
  // 拉丁等有分词边界的文字不能嵌在更长单词中；CJK 不要求空格，但必须匹配完整事实文本。
  const wordEdge = (value: string) => /[\p{L}\p{M}\p{N}_-]/u.test(value) &&
    !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(value);
  const containsFact = (value: string) => {
    const fact = normalize(value);
    if (!fact) return false;
    const edges = Array.from(fact);
    for (let start = text.indexOf(fact); start !== -1; start = text.indexOf(fact, start + 1)) {
      const end = start + fact.length;
      const before = Array.from(text.slice(Math.max(0, start - 2), start)).at(-1) ?? '', after = Array.from(text.slice(end, end + 2))[0] ?? '';
      if (/\d/u.test(edges[0]!) && /\d[.,:]$/.test(text.slice(Math.max(0, start - 2), start)) ||
          /\d/u.test(edges.at(-1)!) && /^[.,:]\d/.test(text.slice(end, end + 2))) continue;
      if ((!wordEdge(edges[0]!) || !wordEdge(before)) && (!wordEdge(edges.at(-1)!) || !wordEdge(after))) return true;
    }
    return false;
  };
  // A country code can also be a pronoun (us), preposition (in) or conjunction (or).
  // Keep matching a standalone code and address fragments, but allow ordinary prose.
  const country = r.country_code;
  if (country && pieces.some(({value}) => value.trim() === country ||
      value.trim().split(/,\s*/).slice(1).includes(country))) report('restaurant-address', country);
  const categoryFacts = snapshot.menu?.data.categories.filter(c => {
    if (!/^(plates|sides|menu|mains|drinks|desserts|specials|starters|extras|lunch|dinner|breakfast)$/i.test(c.name.trim())) return true;
    return pieces.some(({value}) => normalize(value) === normalize(c.name));
  }).map(c => c.name) ?? [];
  const facts: Array<[string, string | null | undefined]> = [
    ['restaurant-name', r.name], ['restaurant-description', r.description], ['restaurant-cuisine', r.cuisine_type],
    ...[r.address_line1, r.address_line2, r.city, r.region, r.postal_code].map(value => ['restaurant-address', value] as [string, string | null]),
    ['restaurant-menu', r.currency], ['restaurant-contact', r.contact_email], ['restaurant-hours', r.timezone],
    ['restaurant-reservation', r.reservation_enabled ? r.reservation_notice : null],
    ...snapshot.opening_hours.flatMap(h => [h.opens_at_local, h.closes_at_local, h.opens_at_local.replace(/^0/, ''), h.closes_at_local.replace(/^0/, '')]
      .map(value => ['restaurant-hours', value] as [string, string])),
    ...[...categoryFacts, ...(snapshot.menu?.data.categories.flatMap(c => c.items.flatMap(i => [i.name, i.description])) ?? [])]
      .map(value => ['restaurant-menu', value] as [string, string | null]),
  ];
  for (const [component, value] of facts) if (value && containsFact(value) &&
    !diagnostics.some(d => d.message.includes(`「${Array.from(value).slice(0, 70).join('')}」`))) report(component, value);
  const phone = r.contact_phone?.normalize('NFKC').replace(/[^0-9]/g, '');
  const phoneExpression = new RegExp(`(?<!${wordCharacter}|[.,:])\\+?\\d[\\d() .\\t-]*\\d(?!${wordCharacter}|[.,:]\\d)`, 'gu');
  if (phone && phone.length >= 3 && [phoneText.join(''), ...phoneAttributes].some(value =>
    [...value.normalize('NFKC').matchAll(phoneExpression)].some(match => match[0].replace(/[^0-9]/g, '') === phone))) report('restaurant-contact', r.contact_phone!);
  const prices = snapshot.menu?.data.categories.flatMap(c => c.items.flatMap(i => i.price_text === null ? [] : [normalize(i.price_text)])) ?? [];
  const currency = r.currency && /^[a-z]{3}$/.test(normalize(r.currency)) ? `|${normalize(r.currency)}` : '';
  const currencyCodes = `(?:usd|eur|gbp|cny|rmb|jpy|hkd|twd|aud|cad|chf|krw|sgd|inr${currency})`;
  const currencyPrefix = `(?:[$€£¥₹₩₽₫฿₱]|(?<!${wordCharacter})${currencyCodes})`;
  const currencySuffix = `(?:[$€£¥₹₩₽₫฿₱]|${currencyCodes}|元|圆)`;
  const amount = '\\d+(?:[.,]\\d+)*';
  // 裸价只在完整金额及货币上下文中匹配；不把比例、日期或无关数字当作价格。
  const priceExpression = new RegExp(`(?<![\\d.,:])${currencyPrefix}\\s*(${amount})(?!${wordCharacter}|[.,:]\\d)|(?<!${wordCharacter}|[\\d.,:])(${amount})\\s*${currencySuffix}(?!${wordCharacter})`, 'gu');
  const normalizeAmount = (value: string) => value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  const amounts = new Set([...text.matchAll(priceExpression)].map(match => normalizeAmount((match[1] ?? match[2])!)));
  for (const price of prices) {
    const numbers = price.match(/\d+(?:[.,]\d+)*/g) ?? [];
    if ((!numbers.length && containsFact(price)) || numbers.some(number => amounts.has(normalizeAmount(number))) ||
      (!new RegExp(`^${amount}$`).test(price) && containsFact(price))) report('restaurant-menu', price);
  }
  for (const translation of Object.values(snapshot.restaurant.website_languages?.translations ?? {})) {
    if (!translation?.confirmed) continue;
    const local=structuredClone(snapshot);delete local.restaurant.website_languages;
    local.restaurant.name=translation.content.name;local.restaurant.description=translation.content.description;local.restaurant.cuisine_type=translation.content.cuisine_type;
    if(local.menu && translation.content.categories.length===local.menu.data.categories.length)
      local.menu.data.categories=local.menu.data.categories.map((c,ci)=>({...c,name:translation.content.categories[ci]!.name,items:c.items.map((i,ii)=>({...i,...translation.content.categories[ci]!.items[ii]}))}));
    diagnostics.push(...websiteBindingDiagnostics(raw,local));
  }
  return diagnostics.slice(0, 20);
}
export function websiteSourceBindingsAvailable(raw: WebsiteRawSource, snapshot: WebsiteSnapshot): boolean {
  return websiteBindingDiagnostics(raw, snapshot).length === 0;
}
