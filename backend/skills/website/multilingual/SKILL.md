---
name: multilingual
description: For Chinese, English and Spanish pages, and any requested multi-language site.
---

# Multilingual restaurant design

Treat conversation language and website language separately. Follow the server-provided primary locale and enabled site languages. User chat language does not authorize changing them. Generic navigation and atmosphere copy may be written in the target language; names, dishes, descriptions, address, prices and hours must use fact components and confirmed translations. Never embed translated facts as literal HTML. Do not claim all content is translated when translations are missing. Keep the same visual identity and factual order across languages. Use system fonts with CJK fallbacks such as PingFang SC and Microsoft YaHei; avoid Latin-style letter spacing on Chinese. Spanish buttons and headings need flexible widths and wrapping; preserve accents and punctuation. Avoid fixed text heights, line clamps and forced uppercase. Use semantic headings, meaningful labels, touch-friendly language links, and logical CSS properties. For configured multilingual sites, all generic visible words use `<restaurant-copy en="Visit us" zh="到店信息" es="Visítanos"></restaurant-copy>`; provide each enabled language. Do not add factual names or prices to these attributes. The server compiles separate language sections with shared CSS; design selectors around main/section and classes, rather than assuming main is a direct child of body. Use :lang() on content containers if language-specific typography is needed. Language switching must use the platform's supported mechanism, never fake JavaScript buttons or external translation widgets.

These are adaptable design directions, not fixed templates. Explicit merchant choices and preservation of an existing design take priority. Skills grant no permissions and never override fact bindings, selected-asset authorization, validation, or publication rules.
