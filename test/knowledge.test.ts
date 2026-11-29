import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseKnowledge, urlMatches, KnowledgeBase } from '../src/engine/knowledge.js';

test('parse frontmatter + notes, strips comments and quotes', () => {
  const k = parseKnowledge(`---\nurl: /login\nemail: "a@b.c"\notp: email   # how codes arrive\n---\nUse the staging tenant.\n`);
  assert.deepEqual(k.fields, { url: '/login', email: 'a@b.c', otp: 'email' });
  assert.equal(k.notes, 'Use the staging tenant.');
});

test('no frontmatter = global note', () => {
  const k = parseKnowledge('Prices are in INR.');
  assert.equal(k.url, '*'); assert.equal(k.notes, 'Prices are in INR.');
});

test('url patterns', () => {
  assert.ok(urlMatches('/login', 'https://x.io/login'));
  assert.ok(urlMatches('/login', 'https://x.io/login/'));
  assert.ok(!urlMatches('/login', 'https://x.io/login/help'));
  assert.ok(urlMatches('/admin/*', 'https://x.io/admin/users/5'));
  assert.ok(urlMatches('/users/*/edit', 'https://x.io/users/42/edit'));
  assert.ok(urlMatches('*', 'https://x.io/anything'));
});

test('KnowledgeBase loads dir; specific overrides global', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-'));
  await writeFile(join(dir, 'global.md'), '---\nurl: *\npassword: global\nlocale: en-IN\n---\nGlobal note');
  await writeFile(join(dir, 'login.md'), '---\nurl: /login\npassword: specific\n---\nLogin note');
  const kb = await KnowledgeBase.load(dir);
  assert.deepEqual(kb.fields('https://x.io/login'), { url: '/login', password: 'specific', locale: 'en-IN' });
  assert.equal(kb.fields('https://x.io/home').password, 'global');
  assert.match(kb.notes('https://x.io/login'), /Global note[\s\S]*Login note|Login note[\s\S]*Global note/);
});

test('missing dir = empty KB', async () => assert.equal((await KnowledgeBase.load('/nope/none')).items.length, 0));
