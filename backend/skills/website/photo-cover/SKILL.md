---
name: photo-cover
description: Full-screen opening photo, responsive crop and gentle motion for an approved real storefront or dish.
---

# Photo cover

Use this direction for an immersive opening with one photo approved for display. It controls the opening composition. Pair it with the restaurant's existing identity or one style from the catalog. Preserve any explicit inline, original-ratio or menu-first preference. If the only assets are logos, illustrations or menu files, choose a typographic opening and keep artwork inline.

## Compose around the photograph

Use the merchant's brief and confirmed facts. Only inspect visual details when the request includes authorized pixels. With dimensions alone, use the platform crop and the brand palette. Keep an existing crop when editing the same image unless asked to change it. Remove the previous image's crop when replacing it.

- For a storefront, leave the sign and entrance readable. Anchor the name on the darker side below the subject. The default for a portrait storefront favors the top.
- For a dish, keep the focal detail clear of the name. If cropping would obscure the dish and the layout is open, choose a generous inline photograph.
- If a known subject needs reframing, set `--cover-focus` on the section to two percentages, X then Y. A tall photo loses top and bottom on a wide screen. A wide photo loses the sides on a phone. Adjust the relevant axis independently at the mobile breakpoint. Avoid guessing a focal point or stretching the photo.

## Give the restaurant an identity

Choose one visible detail to carry from the opening into the menu. Let a neighborhood kitchen use a warm serif name, a cream menu link and the same serif on dish groups. An evening dining room could use a centered title, a finely ruled link and an ink-colored menu with generous spacing. For a lively counter, try a bold left-aligned name, a saturated rectangular link and the same accent on category rules. Adapt alignment to the subject and palette to the brand. Avoid generic slogans, decorative badges and a wall of equal cards.

## Build the opening

Begin the body with this section. Replace SELECTED_ID with the approved asset ID. Keep the image and div as its only direct children. Move other navigation, description and details below it.

```html
<section class="opening">
  <restaurant-image data-layout="cover" data-asset-id="SELECTED_ID"></restaurant-image>
  <div>
    <h1><restaurant-name></restaurant-name></h1>
    <a class="menu-jump" href="#menu"><restaurant-copy en="View menu" zh="查看菜单" es="Ver menú"></restaurant-copy></a>
  </div>
</section>
```

Only include the link when a menu is available. Match its anchor to the section containing restaurant-menu. Adapt these example colors to the brand. Preserve contrast and visible keyboard focus. Hide this duplicate on phones when the platform provides its fixed menu action.

```css
.opening .menu-jump {
  color: #182e25;
  background: #fff4dc;
  font: 600 1rem/1.4 system-ui, sans-serif;
  padding: .8rem 1.5rem;
  text-decoration: none;
}
.opening .menu-jump:is(:hover, :focus-visible) { text-decoration: underline }
@media (max-width:700px) {
  [data-site-cover] a.menu-jump { display:none }
}
```

The renderer supplies full-height framing, bottom shading, white type, gentle zoom, title entrance, hover feedback and reduced-motion handling. Leave the frame geometry and animation to it. Style the typeface, alignment, link and transition to the next section. Keep the name legible at 320px with natural wrapping in every enabled language. Avoid fixed text heights, duplicate overlays, scroll traps and looping motion.
