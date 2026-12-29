import type { WebsiteGenerateInput, WebsiteVersion } from './website-types';
import type { AgentSnapshot } from './AgentInfoPanel';
import type { Asset } from './assets-types';

export type PhotoLayout = NonNullable<WebsiteGenerateInput['photo_layout']>;

export function defaultLayout(asset?: Asset): PhotoLayout | undefined {
  if (!asset || asset.origin === 'ai_illustration') return;
  if (asset.kind === 'restaurant_photo') return 'cover';
  if (asset.kind === 'dish_photo') return 'inline';
}

export function latestDesign(versions: WebsiteVersion[]) {
  return [...versions].sort((a,b) => b.version_number - a.version_number)[0];
}

export function placementInput(snapshot: AgentSnapshot, assetId: string, replacedId?: string | null, layout?: PhotoLayout): WebsiteGenerateInput {
  const base = latestDesign(snapshot.website.versions);
  const keep = (base?.asset_ids ?? []).filter(id => id !== assetId && id !== replacedId);
  const direction = layout === 'cover'
    ? `Use the selected photo as the full-screen opening with <restaurant-image data-layout="cover" data-asset-id="${assetId}"></restaurant-image>. Follow the photo-cover skill. Adapt the typography and menu link to the restaurant's identity.`
    : `Display <restaurant-image data-asset-id="${assetId}"></restaurant-image> inline in a generous space, with natural proportions, no cropping or viewport height caps. Do not use this image as a cover.`;
  return {
    ...(layout ? { photo_layout: layout } : {}),
    asset_ids: [...keep, assetId], required_asset_id: assetId,
    ...(base ? { base_version_id: base.id } : {}),
    public_assets_confirmed: true, expected_restaurant_revision: snapshot.restaurant.data.revision,
    expected_menu_revision: snapshot.menu.draft?.revision ?? 0,
    // Placement needs only the approved dimensions and asset references. No pixel-sharing opt-in here.
    brief: `Use the selected image once on the website in a new draft. ${direction} Preserve other approved imagery and the brand. Omit empty sections and links. Keep facts bound to components, preserve demo labels and keep the site unpublished.`,
  };
}
