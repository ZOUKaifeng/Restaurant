import { existsSync, readFileSync } from 'node:fs';

const ids = ['editorial','neighborhood','nocturne','graphic','gallery','photo-cover','market','garden','counter','multilingual'] as const;
const root = new URL('../skills/website/', import.meta.url);
const directory = existsSync(root) ? root : new URL('../../skills/website/', import.meta.url);
const entries = ids.map(id => {
  const source = readFileSync(new URL(`${id}/SKILL.md`, directory), 'utf8');
  const description = source.match(/^description: (.+)$/m)?.[1];
  if (!description || Buffer.byteLength(source) > 12000) throw new Error('Invalid packaged website skill');
  return { id, description, instructions: source.replace(/^---\n[\s\S]*?\n---\n/, '').trim() };
});
export const websiteSkillCatalog = entries.map(({ id, description }) => ({ id, description }));
export function readWebsiteSkill(id: unknown) {
  // Exact allowlist, never read an agent-supplied path or fetch remote instructions.
  const entry = entries.find(entry => entry.id === id);
  return entry ? { ...entry } : null;
}
