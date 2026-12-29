import type { PhotoLayout } from './photo-placement';

export default function PhotoLayoutSelect({ layout, disabled, onChange }: {
  layout: PhotoLayout; disabled: boolean; onChange: (next: PhotoLayout) => void;
}) {
  return <label className="photo-layout-select">
    Website layout
    <select value={layout} disabled={disabled} onChange={event => onChange(event.target.value === 'cover' ? 'cover' : 'inline')}>
      <option value="cover">Full-screen cover</option>
      <option value="inline">In page · original ratio</option>
    </select>
    {layout === 'cover' && <small>Edges may crop to fit the screen.</small>}
  </label>;
}
