import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { d1 } from './helpers/d1.mjs';
import worker from '../src/index.js';
import { generateKey, sha256Hex } from '../src/keys.js';
import { validateSkills, MAX_SKILLS } from '../src/skills.js';

function setup() {
  const DB = d1();
  const env = { DB, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '' };
  const call = async (key, body) => {
    const init = { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${key}` } };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await worker.fetch(new Request('http://api.test/v1/skills', init), env, { waitUntil: () => {} });
    return { status: res.status, body: await res.json() };
  };
  return { DB, call };
}
async function key(DB, scope) {
  const k = generateKey();
  DB.raw.prepare('INSERT INTO api_keys (key_hash, prefix, created_at, scope) VALUES (?, ?, ?, ?)').run(await sha256Hex(k), k.slice(0, 12), new Date().toISOString(), scope);
  return k;
}

test('skill lists are validated', () => {
  const ok = validateSkills({ skills: [{ id: 'a-1', name: 'Tutor\n"x"', instructions: ' Be brief. ' }, { id: 'b', name: 'B', instructions: 'y', enabled: false }] });
  assert.deepEqual(ok, [{ id: 'a-1', name: 'Tutor  x', instructions: 'Be brief.', enabled: true }, { id: 'b', name: 'B', instructions: 'y', enabled: false }]);
  assert.throws(() => validateSkills({}), { code: 'invalid_skills' });
  assert.throws(() => validateSkills({ skills: [{ id: 'bad id', name: 'a', instructions: 'b' }] }), { code: 'invalid_skills' });
  assert.throws(() => validateSkills({ skills: [{ id: 'a', name: 'a', instructions: 'b' }, { id: 'a', name: 'c', instructions: 'd' }] }), { code: 'invalid_skills' });
  assert.throws(() => validateSkills({ skills: [{ id: 'a', name: 'a', instructions: '' }] }), { code: 'invalid_skill' });
  assert.throws(() => validateSkills({ skills: [{ id: 'a', name: 'a', instructions: 'x'.repeat(4001) }] }), { code: 'skill_too_long' });
  assert.throws(() => validateSkills({ skills: Array.from({ length: MAX_SKILLS + 1 }, (_, i) => ({ id: 's' + i, name: 'n' + i, instructions: 'x' })) }), { code: 'invalid_skills' });
});

test('owner keys save and read skills; the list is replaced in order; public keys are refused', async () => {
  const { DB, call } = setup();
  const owner = await key(DB, 'owner');
  const pub = await key(DB, 'public');
  assert.deepEqual((await call(owner)).body, { skills: [] });
  const first = await call(owner, { skills: [{ id: 'one', name: 'Essay coach', instructions: 'Structure first.' }, { id: 'two', name: 'Spanish', instructions: 'Answer in Spanish.', enabled: false }] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.skills.map((s) => [s.id, s.name, s.enabled]), [['one', 'Essay coach', true], ['two', 'Spanish', false]]);
  const kept = first.body.skills[0].updated_at;
  await new Promise((r) => setTimeout(r, 5));
  const second = await call(owner, { skills: [{ id: 'two', name: 'Spanish', instructions: 'Answer in Spanish.', enabled: true }, { id: 'one', name: 'Essay coach', instructions: 'Structure first.' }] });
  assert.deepEqual(second.body.skills.map((s) => s.id), ['two', 'one']);
  assert.equal(second.body.skills.find((s) => s.id === 'one').updated_at, kept, 'unchanged skills keep their time');
  assert.deepEqual((await call(owner)).body.skills.map((s) => [s.id, s.enabled]), [['two', true], ['one', true]]);
  assert.equal((await call(owner, { skills: [] })).body.skills.length, 0);
  assert.equal((await call(pub)).status, 403);
  assert.equal((await call(pub, { skills: [] })).status, 403);
});

test('chat page: each rail icon opens its own panel view, and Skills sends the skill on /v1/ask', () => {
  const html = readFileSync(new URL('../../site/chat.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../../site/assets/chat.js', import.meta.url), 'utf8');
  const views = [...html.matchAll(/class="rail-btn" id="rail-\w+" data-view="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(views, ['search', 'chats', 'library', 'skills']);
  for (const v of views) assert.match(js, new RegExp(`${v}: '`), `view "${v}" has a title`);
  assert.match(js, /function chatsView/); assert.match(js, /function searchView/); assert.match(js, /function libraryView/); assert.match(js, /function skillsView/);
  assert.match(js, /api\('\/v1\/skills'/);
  assert.match(js, /\.\.\.\(skill \? \{ skill \} : \{\}\)/);
});
