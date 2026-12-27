// Knowledge files and tools, without Chrome or Claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Knowledge } from '../bridge/knowledge.js';
import { Log } from '../bridge/log.js';
import { diff, outline, readBlocks, search } from '../bridge/page.js';
import { createTools } from '../bridge/tools.js';

const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('answers replace older ones, scoped answers stay apart', t => {
  const dir = temp(t), k = new Knowledge(dir);
  k.saveAnswer({ question: 'Need a visa?', answer: 'Yes', site: 'a.com' });
  k.saveAnswer({ question: 'Why us?', answer: 'Tools\n## and more', scope: 'Example Co' });
  k.saveAnswer({ question: 'need a visa', answer: 'No', site: 'b.com' });
  k.saveAnswer({ question: 'Why us?', answer: 'General' });
  const text = fs.readFileSync(path.join(dir, 'answers.md'), 'utf8').replace(/\d{4}-\d\d-\d\d/g, 'DATE');
  assert.equal(text, '## need a visa\nNo\n_DATE, b.com_\n\n## Why us? (Example Co only)\nTools\n### and more\n_DATE_\n\n## Why us?\nGeneral\n_DATE_\n');
});

test('reads files as text and only uploads from the folder', async t => {
  const dir = temp(t), k = new Knowledge(dir);
  const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 10 50 Td (Sam Rivera CV) Tj ET \nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>';
  fs.writeFileSync(path.join(dir, 'resume.pdf'), pdf);
  fs.writeFileSync(path.join(dir, 'broken.docx'), 'nope');
  fs.writeFileSync(path.join(dir, 'photo.png'), 'x');
  k.saveNote('Lives in\nBoston');
  const { text, unreadable } = await k.load();
  assert.match(text, /<file name="resume.pdf">\s*Sam Rivera CV/);
  assert.match(text, /- Lives in Boston/);
  assert.deepEqual(unreadable, ['broken.docx']);
  assert.equal(k.upload('resume.pdf').type, 'application/pdf');
  assert.throws(() => k.upload('../package.json'), /no file/);
});

test('context tab: add, delete, attachments, instructions, changes for Claude', async t => {
  const dir = temp(t), k = new Knowledge(dir), b64 = s => Buffer.from(s).toString('base64');
  k.add('knowledge', 'bio.md', b64('Likes tea'));
  k.add('attachments', 'cv.pdf', b64('%PDF'));
  k.setInstructions('  Be brief  ');
  assert.throws(() => k.add('knowledge', 'photo.png', b64('x')), /attachments instead/);
  assert.throws(() => k.add('attachments', '../x.txt', b64('x')), /not a usable/);
  assert.throws(() => k.add('knowledge', 'bio.md', b64('x')), /already exists/);
  assert.throws(() => k.add('knowledge', 'instructions.md', b64('x')), /reserved/);
  const list = k.list();
  assert.deepEqual([list.instructions, list.knowledge.map(f => f.name), list.attachments.map(f => f.name)], ['Be brief', ['bio.md'], ['cv.pdf']]);
  const { text, instructions, attachments } = await k.load();
  assert.match(text, /Likes tea/);
  assert.doesNotMatch(text, /PDF|Be brief/);
  assert.deepEqual([instructions, attachments], ['Be brief', ['cv.pdf']]);
  assert.equal(k.upload('cv.pdf').base64, b64('%PDF'));
  assert.equal(await k.changes(), '');  // load starts fresh
  k.add('knowledge', 'more.txt', b64('Has a cat'));
  k.delete('attachments', 'cv.pdf');
  k.setInstructions('Be very brief');
  const changes = await k.changes();
  assert.match(changes, /Has a cat[\s\S]*Deleted attachment cv.pdf[\s\S]*Be very brief/);
  assert.equal(await k.changes(), '');
  assert.throws(() => k.delete('attachments', 'cv.pdf'), /no file/);
});

test('one log per application, oldest deleted', t => {
  const dir = temp(t), log = new Log(dir);
  for (let i = 10; i < 32; i++) fs.writeFileSync(path.join(dir, `2020-01-${i}_00-00-00_x.log`), '');
  fs.writeFileSync(path.join(dir, 'mine.txt'), '');
  log.write('user', 'fill this out', 'jobs.example.com:80');
  log.write('result', 'one\ntwo');
  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 21);  // 20 logs and mine.txt
  assert.ok(files.includes('mine.txt') && !files.includes('2020-01-12_00-00-00_x.log') && files.includes('2020-01-13_00-00-00_x.log'));
  const name = files.find(f => f.endsWith('_jobs.example.com_80.log'));
  assert.match(fs.readFileSync(path.join(dir, name), 'utf8'), /^\d\d:\d\d:\d\d user   fill this out\n\d\d:\d\d:\d\d result one\n +two\n$/);
});

test('tools report failures, check sources and stop', async t => {
  const k = new Knowledge(temp(t)), state = { stopped: false, stops: 0 }, acts = [];
  const panel = {
    text: 'Hello',
    statuses: [],
    status(working, text) { this.statuses.push(text); },
    app: { url: 'https://jobs.example.com/1' },
    async act(a) { acts.push(a); if (a.do === 'click') this.text = 'Hello\nEmail is invalid'; return a.id === '0-2' ? { ok: false, reason: 'no single option matches' } : { ok: true, shown: a.value }; },
    async snapshot() { return { title: 'Job', url: 'u', text: this.text, items: [{ id: '0-8', kind: 'button', label: 'Next' }, { id: '0-9', kind: 'button', label: 'Submit', submit: true }] }; },
  };
  const tools = Object.fromEntries(createTools(panel, k, state).map(x => [x.name, async args => (await x.handler(args)).content[0].text]));
  const out = await tools.fill({ fields: [{ id: '0-1', value: 'a', source: 'user' }, { id: '0-2', value: 'b', source: 'user' }, { id: '0-3', value: 'c', source: 'made up' }] });
  assert.match(out, /\[0-1\] filled, shows "a"\n\[0-2\] failed: no single option matches\n\[0-3\] failed: unknown source/);
  assert.deepEqual(panel.statuses, ['Filling 3 fields', 'Thinking']);
  assert.deepEqual(acts.map(a => `${a.do} ${a.id}`), ['fill 0-1', 'fill 0-2', 'cleanup 0-2']);
  assert.match(await tools.fill({ fields: [{ id: '0-6', value: 'd', source: 'guess' }] }), /\[0-6\] filled/);
  assert.match(await tools.click({ id: '0-8' }), /New page text[^\n]*\nEmail is invalid$/);
  // Stop, then a new message, while a field is being filled.
  const act = panel.act;
  panel.act = a => { state.stops++; return act.call(panel, a); };
  assert.match(await tools.fill({ fields: [{ id: '0-4', value: 'a', source: 'user' }, { id: '0-5', value: 'b', source: 'user' }] }), /\[0-4\] filled.*\n\[0-5\] not tried/);
  state.stopped = true;
  assert.match(await tools.read_page({}), /stopped/);
});

test('text blocks: previews, sections, long pages, search', () => {
  const long = 'The salary for this role is 120k to 150k a year, paid monthly, with a yearly bonus.';
  const blocks = [
    { id: '0-1', kind: 'heading', level: 1, text: 'Engineer' },
    { id: '0-2', kind: 'text', text: 'Short intro.' },
    { id: '0-3', kind: 'heading', level: 2, text: 'Pay' },
    { id: '0-4', kind: 'text', text: long },
    { id: '0-5', kind: 'table', count: 2, text: '| Level | Pay |\n| L3 | 120k |' },
    { id: '0-6', kind: 'heading', level: 2, text: 'Perks' },
    { id: '0-7', kind: 'list', count: 2, text: '- Remote work\n- Free lunch' },
  ];
  const o = outline(blocks);
  assert.match(o, /^\[0-1\] # Engineer\n\[0-2\] Short intro\.\n\[0-3\] ## Pay\n\[0-4\] The salary for this role is 120k to 150k a year, p… \(83 chars\)\n\[0-5\] table, 2 rows: /);
  assert.match(o, /\[0-7\] list, 2 items: - Remote work - Free lunch$/);
  assert.doesNotMatch(o, /monthly/);
  // A heading reads as its section, up to the next heading of its level.
  const pay = readBlocks(blocks, ['0-3']);
  assert.match(pay, /## Pay\n\[0-4\] .*yearly bonus\.\n\[0-5\] \| Level/);
  assert.doesNotMatch(pay, /Perks/);
  assert.match(readBlocks(blocks, ['0-1']), /Perks[\s\S]*Free lunch/);
  assert.match(readBlocks(blocks, ['0-4', '0-99']), /yearly bonus\.\n\n\[0-99\] not found/);
  // Search: exact first, with the heading it sits under, then all the words.
  assert.match(search(blocks, 'yearly BONUS'), /^\[0-4\] in "Pay" ….*yearly bonus\.$/);
  assert.match(search(blocks, 'lunch free'), /No exact matches[\s\S]*\[0-7\] in "Perks"/);
  assert.match(search(blocks, 'stock options'), /No matches/);
  // A long page shows its headings with how big each section is.
  const many = [{ id: '0-1', kind: 'heading', level: 1, text: 'Big' }, ...Array.from({ length: 200 }, (_, i) => ({ id: `0-${i + 2}`, kind: 'text', text: `Paragraph ${i} ${'x'.repeat(40)}` }))];
  assert.match(outline(many), /^Long page, 201 blocks[^\n]*\n\[0-1\] # Big \(200 blocks, \d+\.\dk chars\)$/);
  assert.match(readBlocks(many, ['0-1']), /long section, previews only/);
});

test('page diff lists what appeared, disappeared and changed', () => {
  const field = (id, value) => ({ id, kind: 'text', label: `Field ${id}`, value });
  const items = ['0-1', '0-2', '0-3', '0-4', '0-5', '0-6'].map(id => field(id, ''));
  const before = { title: 'Job', url: 'u', items };
  const after = { ...before, items: [...items.slice(1, 5).map((i, n) => n ? i : field(i.id, 'x')), field('0-6', ''), { id: '0-7', kind: 'dialog', label: 'Pick' }] };
  assert.equal(diff(before, after), 'Page changes:\nAppeared:\n[0-7] dialog "Pick"\nDisappeared:\n[0-1] text "Field 0-1"\nChanged:\n[0-2] "" → "x"');
  assert.equal(diff(before, before), 'Page: no changes');
  assert.equal(diff(before, { ...before, login: true }), 'Page changes:\nlogin form present');
  assert.match(diff(before, { ...before, url: 'v' }), /^Job \(v\)\n\[0-1\]/);
  assert.match(diff(null, before), /^Job \(u\)/);
  assert.match(diff(before, { ...before, items: items.map(i => field(i.id, 'y')) }), /^Job \(u\)/);  // most of it changed
});
