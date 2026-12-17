import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderAccountMail, renderReservationConfirmedMail, type AccountMailPurpose } from '../src/mail-templates.js';

const token = 'a'.repeat(43);
const copies = {
  verify_email: {
    path: '/auth/verify',
    subject: 'Verify your email — Table Folk',
    title: 'A little closer to your table.',
    button: 'Verify email',
    fallback: 'Open the verification link',
    preheader: 'Confirm your email and make room for your restaurant.',
    eyebrow: 'Your email, confirmed.',
    intro: 'Welcome to Table Folk. Confirm your email address to get started with your restaurant.',
    detail: 'Open the link, then select “Verify and continue” to finish.',
    expiry: 'This link expires 24 hours after it was requested.',
    ignore: 'If you did not create a Table Folk account, you can safely ignore this email.',
  },
  reset_password: {
    path: '/auth/reset',
    subject: 'Reset your password — Table Folk',
    title: 'A fresh start for your account.',
    button: 'Reset password',
    fallback: 'Open the password reset link',
    preheader: 'Choose a new password for your Table Folk account.',
    eyebrow: 'Your account, secured.',
    intro: 'We received a request to reset the password for your Table Folk account.',
    detail: 'The link opens a page where you can choose a new password. Opening it does not change your password.',
    expiry: 'This link expires 30 minutes after it was requested.',
    ignore: 'If you did not request a password reset, you can safely ignore this email. Your password will stay unchanged.',
  },
} satisfies Record<AccountMailPurpose, Record<string, string>>;
const purposes = Object.keys(copies) as AccountMailPurpose[];

function actionUrl(purpose: AccountMailPurpose, origin = 'https://app.example.test'): URL {
  return new URL(`${copies[purpose].path}#token=${token}`, origin);
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    if (!entity.startsWith('#')) return named[entity.toLowerCase()]!;
    return String.fromCodePoint(entity[1].toLowerCase() === 'x'
      ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10));
  });
}

function withoutComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

function visibleText(html: string): string {
  return decodeEntities(withoutComments(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function attributes(tag: string): Record<string, string> {
  return Object.fromEntries([...tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
    .map((match) => [match[1].toLowerCase(), decodeEntities(match[2] ?? match[3] ?? match[4])]));
}

function links(html: string) {
  return [...withoutComments(html).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
    .map((match) => ({ attrs: attributes(`<a${match[1]}>`), text: visibleText(match[2]) }));
}

for (const purpose of purposes) {
  const copy = copies[purpose];

  test(`${purpose}：主题、标题、按钮及说明均为英文，明确打开链接不会自动执行操作`, () => {
    const mail = renderAccountMail(purpose, actionUrl(purpose));
    assert.equal(mail.subject, copy.subject);
    assert.equal(visibleText(mail.html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)![1]), copy.subject);
    assert.equal(visibleText(mail.html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)![1]), copy.title);
    assert.deepEqual(links(mail.html).map((link) => link.text), [copy.button, copy.fallback]);
    const prose = visibleText(mail.html);
    for (const text of [copy.preheader, copy.eyebrow, copy.intro, copy.detail, copy.expiry, copy.ignore,
      'Button not working?', 'Table Folk', 'For the people behind the table.']) {
      assert.ok(prose.includes(text), `缺少英文文案：${text}`);
    }
    assert.doesNotMatch(mail.subject + mail.text + prose, /\p{Script=Han}/u);
  });

  test(`${purpose}：按钮和备用链接精确保留 token 片段，纯文本只有一个完整 URL`, () => {
    const url = actionUrl(purpose);
    const mail = renderAccountMail(purpose, url);
    assert.deepEqual(links(mail.html).map((link) => link.attrs.href), [url.href, url.href]);
    assert.equal(mail.text, [copy.subject, '', copy.intro, '', `${copy.button}:`, url.href, '',
      copy.detail, copy.expiry, '', copy.ignore, '', 'Table Folk', 'For the people behind the table.'].join('\n'));
    assert.deepEqual(mail.text.match(/https?:\/\/[^\s]+/g), [url.href]);
    assert.equal(mail.text.split(token).length - 1, 1);
    assert.ok(mail.html.includes(`#token=${token}`));
    assert.ok(!visibleText(mail.html).includes(token), '标题、段落和链接标签不得显示 token');
    assert.equal(url.search, '');
    assert.equal(url.hash, `#token=${token}`);
  });

  test(`${purpose}：英文语言、展示表格、560px 内联布局且无脚本、表单或外部资源`, () => {
    const { html } = renderAccountMail(purpose, actionUrl(purpose));
    const markup = withoutComments(html);
    assert.equal(attributes(markup.match(/<html\b[^>]*>/i)![0]).lang, 'en');
    const tables = [...markup.matchAll(/<table\b[^>]*>/gi)].map((match) => attributes(match[0]));
    assert.ok(tables.length >= 2);
    for (const table of tables) {
      assert.equal(table.role, 'presentation');
      assert.equal(table.cellspacing, '0');
      assert.equal(table.cellpadding, '0');
      assert.equal(table.border, '0');
      if (table.width === '100%') assert.match(table.style, /width\s*:\s*100%/i);
    }
    assert.ok(tables.some((table) => /max-width\s*:\s*560px/i.test(table.style ?? '')));
    const maxWidths = [...markup.matchAll(/max-width\s*:\s*(\d+)px/gi)].map((match) => Number(match[1]));
    assert.ok(maxWidths.includes(560));
    assert.ok(maxWidths.every((width) => width <= 560));
    assert.ok(links(html).every((link) => Boolean(link.attrs.style)));
    assert.doesNotMatch(html, /<(?:script|form|input|button|iframe|object|embed|img|svg|video|audio|link|style|base)\b/i);
    assert.doesNotMatch(html, /\son\w+\s*=|\s(?:src|srcset|action|formaction|ping)\s*=|@import|@font-face|url\s*\(|javascript:|data:/i);
    assert.doesNotMatch(html, /<meta\b[^>]*http-equiv\s*=\s*["']?refresh/i);
    assert.equal((html.match(/https?:\/\//g) ?? []).length, 2, '仅允许两个原样操作链接，不允许跟踪地址');
  });
}

test('合法 HTTPS 主机中的引号正确转义，Unicode 主机规范化后链接保持不变', () => {
  for (const purpose of purposes) {
    for (const origin of ["https://app'edge.example.test", 'https://café.example.test']) {
      const url = actionUrl(purpose, origin);
      const { html, text } = renderAccountMail(purpose, url);
      assert.deepEqual(links(html).map((link) => link.attrs.href), [url.href, url.href]);
      assert.deepEqual(text.match(/https?:\/\/[^\s]+/g), [url.href]);
      if (url.hostname.includes("'")) {
        assert.ok(html.includes('&#39;'));
        assert.ok(!html.includes(url.href), 'HTML 属性中不能保留未转义的引号');
      } else {
        assert.match(url.hostname, /^xn--/);
      }
      assert.ok(!visibleText(html).includes(token));
    }
  }
});

test('拒绝不支持的用途，包括 querytext', () => {
  for (const purpose of ['querytext', 'verify', 'VERIFY_EMAIL', '']) {
    assert.throws(() => renderAccountMail(purpose as AccountMailPurpose, actionUrl('verify_email')),
      /Unsupported account email template/);
  }
});

test('拒绝脚本、数据协议、凭据、错误或编码路径、查询参数和缺失片段', () => {
  for (const purpose of purposes) {
    const valid = actionUrl(purpose);
    const invalidUrls = [new URL(`javascript:alert(1)#token=${token}`), new URL(`data:text/plain,test#token=${token}`)];
    for (const [field, value] of [
      ['username', 'user'], ['password', 'secret'],
      ['pathname', purpose === 'verify_email' ? '/auth/reset' : '/auth/verify'],
      ['pathname', `${copies[purpose].path}/`],
      ['pathname', `${copies[purpose].path}/餐厅"`],
      ['pathname', copies[purpose].path.replace('/auth/', '/%61uth/')],
      ['search', '?querytext=unsupported'], ['search', `?token=${token}`],
      ['hash', ''],
    ] as const) {
      const url = new URL(valid.href);
      url[field] = value;
      invalidUrls.push(url);
    }
    for (const url of invalidUrls) {
      assert.throws(() => renderAccountMail(purpose, url), /Invalid account email action link/);
    }
  }
});

test('拒绝错误 token 名称、长度、字符、编码及附加参数', () => {
  for (const purpose of purposes) {
    for (const hash of ['#token=', `#token=${'a'.repeat(42)}`, `#token=${'a'.repeat(44)}`,
      `#access_token=${token}`, `#Token=${token}`, `#token=${'a'.repeat(42)}+`,
      `#token=${'a'.repeat(42)}/`, `#token=%61${'a'.repeat(42)}`, `#token=${token}&extra=1`,
      `#token=${token}&token=${token}`]) {
      const url = actionUrl(purpose);
      url.hash = hash;
      assert.throws(() => renderAccountMail(purpose, url), /Invalid account email action link/);
    }
  }
});

test('合法的大小写字母、数字、下划线和短横线 token 原样保留', () => {
  const validToken = `Ab09_-${'Z'.repeat(37)}`;
  for (const purpose of purposes) {
    const url = actionUrl(purpose);
    url.hash = `token=${validToken}`;
    const { html, text } = renderAccountMail(purpose, url);
    assert.deepEqual(links(html).map((link) => link.attrs.href), [url.href, url.href]);
    assert.deepEqual(text.match(/https?:\/\/[^\s]+/g), [url.href]);
    assert.ok(!visibleText(html).includes(validToken));
  }
});

const reservation = Object.freeze({
  reference: 'MAIL2026', local_date: '2026-12-17', local_time: '19:05', party_size: 4, restaurant_name: 'Maison & Co.',
});
type ReservationMailPayload = Parameters<typeof renderReservationConfirmedMail>[0];
const originalLinkNote = 'To view or cancel your reservation, use the private link in your original request email.';
const privateLinkNote = 'This link is private. Keep it to yourself. Opening it only shows your reservation; it does not cancel it.';
const localTimeNote = 'All times shown are local to the restaurant.';

function managementUrl(origin = 'https://app.example.test'): URL {
  return new URL(`/r/${token}`, origin);
}

function reservationDetails(html: string): string[][] {
  const table = withoutComments(html).match(/<table\b[^>]*aria-label="Reservation details"[^>]*>([\s\S]*?)<\/table>/i)![1];
  return [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((row) => [...row[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)]
      .map((cell) => visibleText(cell[1])));
}

function expectedReservationText(url: URL | null): string {
  return ['Your reservation is confirmed — Maison & Co. (MAIL2026)', '', 'Maison & Co.',
    'Your table is confirmed.', 'We look forward to welcoming you.', '',
    'Date: Thursday, December 17, 2026', 'Time: 7:05 PM', 'Guests: 4', 'Reference: MAIL2026', localTimeNote, '',
    ...(url ? ['View reservation:', url.href, ''] : []), url ? privateLinkNote : originalLinkNote, '',
    'Table Folk', 'For the people behind the table.'].join('\n');
}

for (const withLink of [false, true]) {
  test(`预约确认：英文事实与纯文本一致，${withLink ? '使用已有私密链接' : '没有链接则不生成 CTA'}`, () => {
    const url = withLink ? managementUrl() : null;
    const mail = renderReservationConfirmedMail(reservation, url);
    assert.equal(mail.subject, 'Your reservation is confirmed — Maison & Co. (MAIL2026)');
    assert.equal(mail.text, expectedReservationText(url));
    assert.equal(visibleText(mail.html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)![1]), mail.subject);
    assert.equal(visibleText(mail.html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)![1]), 'Your table is confirmed.');
    assert.deepEqual(reservationDetails(mail.html), [
      ['Date', 'Thursday, December 17, 2026'], ['Time', '7:05 PM'], ['Guests', '4'], ['Reference', 'MAIL2026'],
    ]);
    const prose = visibleText(mail.html);
    for (const fact of ['Maison & Co.', 'Your table is confirmed.', 'We look forward to welcoming you.',
      'Your reservation at Maison & Co. is confirmed.', localTimeNote, url ? privateLinkNote : originalLinkNote,
      'Table Folk', 'For the people behind the table.']) {
      assert.ok(prose.includes(fact), `HTML 缺少事实：${fact}`);
    }
    assert.doesNotMatch(mail.subject + mail.text + prose, /\p{Script=Han}/u);
    assert.doesNotMatch(mail.text + prose, /\b(?:UTC|GMT|EST|PST|Asia\/|Europe\/)\b/);
    if (url) {
      const anchors = links(mail.html);
      assert.equal(anchors.length, 1);
      assert.equal(anchors[0].text, 'View reservation');
      assert.equal(anchors[0].attrs.href, url.href);
      assert.equal(anchors[0].attrs.target, '_blank');
      assert.equal(anchors[0].attrs.rel, 'noopener noreferrer');
      assert.equal(anchors[0].attrs.referrerpolicy, 'no-referrer');
      assert.match(anchors[0].attrs.style, /background-color:#000000/);
      assert.deepEqual(mail.text.match(/https?:\/\/[^\s]+/g), [url.href]);
      assert.equal((mail.html.match(/https?:\/\//g) ?? []).length, 1);
      assert.ok(!prose.includes(token), '私密 token 不能出现在可见文案');
      assert.equal(mail.text.split(token).length - 1, 1);
      assert.ok(!mail.text.includes(originalLinkNote));
    } else {
      assert.deepEqual(links(mail.html), []);
      assert.doesNotMatch(mail.text + mail.html, /https?:\/\/|href\s*=|View reservation|\/r\/|token=/i);
      assert.ok(!mail.text.includes(privateLinkNote));
    }
  });
}

for (const withLink of [false, true]) {
  test(`预约确认：白底留白、Arial、语义标题及 Outlook 兼容 560px 表格，链接${withLink ? '存在' : '缺省'}`, () => {
    const { html } = renderReservationConfirmedMail(reservation, withLink ? managementUrl() : null);
    const markup = withoutComments(html);
    assert.equal(attributes(markup.match(/<html\b[^>]*>/i)![0]).lang, 'en');
    const body = attributes(markup.match(/<body\b[^>]*>/i)![0]);
    assert.match(body.style, /background-color:#ffffff/);
    assert.match(body.style, /font-family:Arial,Helvetica,sans-serif/);
    const headings = [...markup.matchAll(/<h1\b[^>]*>/gi)];
    assert.equal(headings.length, 1);
    assert.match(attributes(headings[0][0]).style, /font-size:30px/);
    assert.match(attributes(headings[0][0]).style, /font-weight:400/);
    const header = markup.match(/<td\b[^>]*>Maison &amp; Co\.<\/td>/i)![0];
    assert.match(attributes(header).style, /font-size:24px/);
    assert.match(attributes(header).style, /padding:0 0 56px/);
    assert.match(html, /padding:56px 20px 48px/);
    assert.match(html, /font-size:11px[^>]*>Table Folk<br>/);
    assert.match(html, /<div\b[^>]*display:none[^>]*mso-hide:all[^>]*>Your reservation at Maison &amp; Co\. is confirmed\.<\/div>/);
    assert.match(html, /<!--\[if mso\]><table role="presentation" width="560"/);
    assert.match(html, /<!--\[if mso\]><\/td><\/tr><\/table><!\[endif\]-->/);
    const tables = [...markup.matchAll(/<table\b[^>]*>/gi)].map((match) => attributes(match[0]));
    assert.ok(tables.some((table) => /max-width:560px/.test(table.style ?? '')));
    for (const table of tables) {
      assert.equal(table.cellspacing, '0');
      assert.equal(table.cellpadding, '0');
      assert.equal(table.border, '0');
      if (table['aria-label'] === 'Reservation details') {
        assert.equal(table.role, undefined, '事实表格保留数据表语义');
        assert.match(table.style, /border-top:1px solid/);
      } else assert.equal(table.role, 'presentation');
      if (table.width === '100%') assert.match(table.style, /width:100%/);
    }
    const headers = [...markup.matchAll(/<th\b[^>]*>/gi)].map((match) => attributes(match[0]));
    assert.equal(headers.length, 4);
    for (const cell of headers) {
      assert.equal(cell.scope, 'row');
      assert.match(cell.style, /border-bottom:1px solid/);
      assert.match(cell.style, /font-weight:400/);
    }
    assert.equal((markup.match(/border-bottom:1px solid/g) ?? []).length, 8);
    assert.ok([...markup.matchAll(/max-width\s*:\s*(\d+)px/gi)].every((match) => Number(match[1]) <= 560));
    assert.doesNotMatch(html, /<(?:script|form|input|button|iframe|object|embed|img|svg|video|audio|link|style|base)\b/i);
    assert.doesNotMatch(html, /\son\w+\s*=|\s(?:src|srcset|action|formaction|ping)\s*=|@import|@font-face|url\s*\(|javascript:|data:/i);
    assert.doesNotMatch(html, /<meta\b[^>]*http-equiv\s*=\s*["']?refresh/i);
    assert.doesNotMatch(html, /font-weight\s*:\s*(?:bold|[5-9]00)|\p{Extended_Pictographic}/u);
    if (withLink) assert.match(html, /mso-padding-alt:14px 28px/);
  });
}

test('预约确认：恶意餐厅名称在标题、页眉和预览文字中全部转义，不改变纯文本事实', () => {
  const restaurant_name = `<img src="x" onerror="alert(1)"> & 'Maison' </td><script>alert("x")</script>`;
  const payload = { ...reservation, restaurant_name };
  const { subject, text, html } = renderReservationConfirmedMail(payload, null);
  const escaped = '&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt; &amp; &#39;Maison&#39; &lt;/td&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;';
  assert.equal(subject, `Your reservation is confirmed — ${restaurant_name} (MAIL2026)`);
  assert.ok(text.includes(restaurant_name));
  assert.equal(html.split(escaped).length - 1, 3, '标题、预览文字及餐厅页眉必须逐处转义');
  assert.ok(visibleText(html).includes(restaurant_name));
  assert.doesNotMatch(html, /<(?:img|script)\b/i);
  assert.doesNotMatch(html, /\sonerror="/i);
  assert.deepEqual(links(html), []);
  assert.deepEqual(reservationDetails(html), reservationDetails(renderReservationConfirmedMail(reservation, null).html));
});

test('预约确认：剥离主题 CRLF 防止邮件头注入，同时 HTML 转义名称', () => {
  const restaurant_name = 'Maison\r\nBcc: other@example.test\n" & <Co>\r';
  const mail = renderReservationConfirmedMail({ ...reservation, restaurant_name }, null);
  assert.equal(mail.subject, 'Your reservation is confirmed — MaisonBcc: other@example.test" & <Co> (MAIL2026)');
  assert.doesNotMatch(mail.subject, /[\r\n]/);
  assert.match(mail.html, /&quot; &amp; &lt;Co&gt;/);
  assert.doesNotMatch(mail.html, /<Co>/);
  assert.equal(visibleText(mail.html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)![1]), mail.subject);
  assert.ok(mail.text.includes(restaurant_name), '纯文本保留餐厅名称，不把正文当成邮件头');
});

test('预约确认：日期为确定性英文日历标签，不随进程时区或语言改变', () => {
  const originalTZ = process.env.TZ;
  const originalLANG = process.env.LANG;
  try {
    process.env.LANG = 'zh_CN.UTF-8';
    for (const tz of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      for (const [local_date, label] of [
        ['2026-12-17', 'Thursday, December 17, 2026'], ['2026-01-01', 'Thursday, January 1, 2026'],
        ['2024-02-29', 'Thursday, February 29, 2024'], ['2000-02-29', 'Tuesday, February 29, 2000'],
        ['0001-01-01', 'Monday, January 1, 1'],
      ]) {
        const mail = renderReservationConfirmedMail({ ...reservation, local_date }, null);
        assert.equal(reservationDetails(mail.html)[0][1], label);
        assert.ok(mail.text.includes(`Date: ${label}`));
        assert.ok(mail.text.includes('Time: 7:05 PM'));
      }
    }
  } finally {
    if (originalTZ === undefined) delete process.env.TZ; else process.env.TZ = originalTZ;
    if (originalLANG === undefined) delete process.env.LANG; else process.env.LANG = originalLANG;
  }
});

test('预约确认：12 小时制正确处理午夜、正午、分钟和人数边界', () => {
  for (const [local_time, label] of [
    ['00:00', '12:00 AM'], ['00:07', '12:07 AM'], ['01:03', '1:03 AM'], ['11:59', '11:59 AM'],
    ['12:00', '12:00 PM'], ['12:09', '12:09 PM'], ['13:05', '1:05 PM'], ['23:59', '11:59 PM'],
  ]) {
    for (const party_size of [1, 20]) {
      const mail = renderReservationConfirmedMail({ ...reservation, local_time, party_size }, null);
      assert.equal(reservationDetails(mail.html)[1][1], label);
      assert.equal(reservationDetails(mail.html)[2][1], String(party_size));
      assert.ok(mail.text.includes(`Time: ${label}\nGuests: ${party_size}`));
    }
  }
});

test('预约确认：仅使用传入 HTTP(S) 私密链接，转义引号与规范化 Unicode 主机', () => {
  const validToken = `Ab09_-${'Z'.repeat(37)}`;
  for (const origin of ['https://app.example.test', 'http://app.example.test', "https://app'edge.example.test", 'https://café.example.test']) {
    const url = managementUrl(origin);
    url.pathname = `/r/${validToken}`;
    const mail = renderReservationConfirmedMail(reservation, url);
    assert.deepEqual(links(mail.html).map((link) => link.attrs.href), [url.href]);
    assert.deepEqual(mail.text.match(/https?:\/\/[^\s]+/g), [url.href]);
    assert.ok(!visibleText(mail.html).includes(validToken));
    assert.equal(url.search, '');
    assert.equal(url.hash, '');
    if (url.hostname.includes("'")) {
      assert.ok(mail.html.includes('&#39;'));
      assert.ok(!mail.html.includes(url.href));
    }
    if (origin.includes('café')) assert.match(url.hostname, /^xn--/);
  }
});

test('预约确认：拒绝不安全管理链接、凭据、查询、片段、错误路径及 token', () => {
  const invalidUrls = [
    new URL(`javascript:alert(1)`), new URL('data:text/plain,test'), new URL(`ftp://app.example.test/r/${token}`),
    new URL(`file:///r/${token}`), new URL(`https://app.example.test/r/${token}?`), new URL(`https://app.example.test/r/${token}#`),
  ];
  for (const [field, value] of [
    ['username', 'user'], ['password', 'secret'], ['search', '?tracking=1'], ['search', `?token=${token}`],
    ['hash', `#token=${token}`], ['pathname', '/'], ['pathname', `/auth/verify/${token}`],
    ['pathname', `/r/${token}/cancel`], ['pathname', `/r/${token}/`], ['pathname', `/R/${token}`],
    ['pathname', `/%72/${token}`], ['pathname', '/r/'], ['pathname', `/r/${'a'.repeat(42)}`],
    ['pathname', `/r/${'a'.repeat(44)}`], ['pathname', `/r/${'a'.repeat(42)}+`],
    ['pathname', `/r/${'a'.repeat(42)}/`], ['pathname', `/r/%61${'a'.repeat(42)}`], ['pathname', `/r/${token}%0A`],
  ] as const) {
    const url = managementUrl();
    url[field] = value;
    invalidUrls.push(url);
  }
  for (const url of [...invalidUrls, undefined, managementUrl().href, {}]) {
    assert.throws(() => renderReservationConfirmedMail(reservation, url as URL), /Invalid reservation management link/);
  }
});

test('预约确认：拒绝缺失字段、错误类型、空名称、越界人数及不存在的日历日期', () => {
  const invalidPayloads: unknown[] = [null, undefined, {}, 'reservation'];
  for (const field of Object.keys(reservation)) {
    const payload: Record<string, unknown> = { ...reservation };
    delete payload[field];
    invalidPayloads.push(payload);
  }
  for (const [field, values] of [
    ['restaurant_name', ['', ' \r\n ', null, 123, 'a'.repeat(151), 'Maison\u0000', 'Maison\t', 'Maison\u007f']],
    ['reference', ['', null, 123, 'a'.repeat(8), 'ABCDE', 'A'.repeat(17), '<MAIL2026>', 'MAIL2026\n', 'MAIL\r\n2026']],
    ['party_size', [0, -1, 21, 1.5, NaN, Infinity, '4', null, undefined]],
    ['local_date', ['', null, 20261217, '2026-2-17', '2026-02-29', '1900-02-29', '2026-04-31', '2026-02-30',
      '0000-01-01', '2026-00-01', '2026-13-01', '2026-12-00', '2026-12-32', '2026-12-17\n',
      '2026-12-17T00:00:00Z', '2026-12-17<script>']],
    ['local_time', ['', null, 1905, '7:05', '19:5', '24:00', '12:60', '19:05:00', '19:05Z', '19:05\n',
      ' 19:05', '19:05+08:00', '19:05<script>']],
  ] as const) {
    for (const value of values) invalidPayloads.push({ ...reservation, [field]: value });
  }
  for (const payload of invalidPayloads) {
    assert.throws(() => renderReservationConfirmedMail(payload as ReservationMailPayload, null), /Invalid reservation confirmation payload/);
  }
  for (const reference of ['ABC123', 'A'.repeat(16), 'MAIL2026']) {
    assert.ok(renderReservationConfirmedMail({ ...reservation, reference }, null).text.includes(`Reference: ${reference}`));
  }
  assert.ok(renderReservationConfirmedMail({ ...reservation, restaurant_name: 'a'.repeat(150) }, null));
  assert.ok(renderReservationConfirmedMail({ ...reservation, restaurant_name: '餐'.repeat(150) }, null));
  assert.ok(renderReservationConfirmedMail({ ...reservation, restaurant_name: '\u{1D49C}'.repeat(150) }, null));
});

test('预约确认：渲染确定、无网络且不修改 payload 或已有私密 URL', (context) => {
  const fetchMock = context.mock.method(globalThis, 'fetch', () => { throw new Error('渲染不允许网络请求'); });
  const url = managementUrl();
  const beforeUrl = url.href;
  const beforePayload = { ...reservation };
  for (const link of [url, null]) {
    assert.deepEqual(renderReservationConfirmedMail(reservation, link), renderReservationConfirmedMail(reservation, link));
  }
  assert.equal(fetchMock.mock.calls.length, 0);
  assert.deepEqual(reservation, beforePayload);
  assert.equal(url.href, beforeUrl);
});
