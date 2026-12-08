// Saved skills (owner keys only), synced between the chat page and the Chrome extension.
// A skill is { id, name, instructions, enabled }. The client always sends the whole list
// (POST /v1/skills), so the last save wins; GET /v1/skills reads it back.
// Skills are only used when a client sends one as the optional "skill" on /v1/ask.
import { HttpError } from './http.js';
import { validateSkill } from './qa.js';

export const MAX_SKILLS = 30;
export const SKILLS_BODY_BYTES = 160 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const bad = (msg) => new HttpError(400, 'invalid_skills', msg);

export function validateSkills(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.skills)) throw bad('Send { "skills": [ … ] }.');
  if (body.skills.length > MAX_SKILLS) throw bad(`You can save up to ${MAX_SKILLS} skills.`);
  const seen = new Set();
  return body.skills.map((s, i) => {
    if (!s || typeof s !== 'object') throw bad(`skills[${i}] must be an object.`);
    const id = typeof s.id === 'string' ? s.id : '';
    if (!ID_RE.test(id)) throw bad(`skills[${i}].id must be 1-64 letters, digits, "-" or "_".`);
    if (seen.has(id)) throw bad(`Duplicate skill id "${id}".`);
    seen.add(id);
    const { name, instructions } = validateSkill({ name: s.name, instructions: s.instructions });
    return { id, name, instructions, enabled: s.enabled !== false };
  });
}

const shape = (r) => ({ id: r.id, name: r.name, instructions: r.instructions, enabled: Boolean(r.enabled), updated_at: r.updated_at });

export async function listSkills(db) {
  const { results } = await db.prepare('SELECT * FROM skills ORDER BY position, updated_at').all();
  return (results || []).map(shape);
}

export async function saveSkills(db, skills) {
  const now = new Date().toISOString();
  const old = new Map((await listSkills(db)).map((s) => [s.id, s]));
  const stmts = [db.prepare('DELETE FROM skills')];
  skills.forEach((s, i) => {
    const prev = old.get(s.id);
    const same = prev && prev.name === s.name && prev.instructions === s.instructions && prev.enabled === s.enabled;
    stmts.push(db.prepare('INSERT INTO skills (id, name, instructions, enabled, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(s.id, s.name, s.instructions, s.enabled ? 1 : 0, i, same ? prev.updated_at : now));
  });
  await db.batch(stmts);
  return listSkills(db);
}
