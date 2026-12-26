// Runs content.js against form.html in headless Chrome, in an isolated world like the extension's.
// npm test. Set CHROME to use another browser binary.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { pathToFileURL } = require('node:url');

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SOURCE = fs.readFileSync(path.join(__dirname, '../extension/content.js'), 'utf8');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'job-agent-'));
let chrome, ws, session, context, main, snap;
let n = 0;
const waiting = new Map();

const send = (method, params = {}) => new Promise((resolve, reject) => {
  waiting.set(++n, { resolve, reject });
  ws.send(JSON.stringify({ id: n, method, params, sessionId: session }));
});
async function evaluate(expression, contextId) {
  const r = await send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
const page = code => evaluate(code);
const run = (message, ctx = context) => evaluate(`jobAgent.run(${JSON.stringify(message)})`, ctx);
const look = async () => (snap = await run({ do: 'snapshot' }));
const get = label => snap.items.find(i => i.label === label);
const fill = async (label, value) => { await look(); return run({ do: 'fill', id: get(label).id, value }); };
async function inject(frameId) {
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'agent' });
  await evaluate(SOURCE, executionContextId);
  return executionContextId;
}

before(async () => {
  chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--user-data-dir=' + profile, 'about:blank']);
  const url = await new Promise((resolve, reject) => {
    let log = '';
    chrome.on('error', reject);
    chrome.stderr.on('data', d => { log += d; const m = log.match(/ws:\/\/\S+/); if (m) resolve(m[0]); });
  });
  ws = new WebSocket(url);
  await new Promise(r => { ws.onopen = r; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data), w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    m.error ? w.reject(Error(m.error.message)) : w.resolve(m.result);
  };
  const { targetInfos } = await send('Target.getTargets');
  const { sessionId } = await send('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'page').targetId, flatten: true });
  session = sessionId;
  await send('Page.enable');
});
after(async () => {
  session = undefined;
  await send('Browser.close').catch(() => {});
  await new Promise(r => chrome.exitCode === null ? chrome.once('exit', r) : r());
  ws.close();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});
beforeEach(async () => {
  await send('Page.navigate', { url: pathToFileURL(path.join(__dirname, 'form.html')).href });
  for (let i = 0; i < 50 && !(await page('document.readyState === "complete" && !!window.customElements?.get("shadow-field")').catch(() => false)); i++) await new Promise(r => setTimeout(r, 50));
  main = (await send('Page.getFrameTree')).frameTree;
  context = await inject(main.frame.id);
  await look();
});

test('snapshot reads labels, kinds, values and sections', () => {
  const kind = l => get(l)?.kind;
  assert.equal(kind('Full name'), 'text');
  assert.equal(get('Full name').required, true);
  assert.equal(get('Full name').section, 'About you');
  assert.equal(get('Email').value, 'old@example.com');
  assert.equal(kind('Nickname'), 'text');
  assert.equal(kind('Resume'), 'file');
  assert.equal(kind('Country'), 'dropdown');
  assert.equal(get('Country').value, '');
  assert.deepEqual(get('Do you need sponsorship?').options, ['Yes', 'No']);
  assert.equal(get('Do you need sponsorship?').required, true);
  assert.deepEqual(get('Preferred office').options, ['North', 'South']);
  assert.equal(get('I am a veteran').value, 'unchecked');
  assert.equal(kind('Open to travel'), 'checkbox');
  assert.equal(kind('Why this role?'), 'richtext');
  assert.equal(kind('Start date'), 'date');
  assert.equal(kind('Degree'), 'combobox');
  assert.equal(get('Degree').value, '');
  assert.equal(kind('City'), 'combobox');
  assert.equal(get('Team').value, '');
  assert.equal(kind('Portfolio'), 'text');
  assert.equal(get('Continue').submit, true);
  assert.equal(get('Add employer').submit, undefined);
});

test('passwords are never read', async () => {
  const all = JSON.stringify(await run({ do: 'snapshot', text: true }));
  assert.ok(!all.includes('hunter2'));
  assert.equal(snap.login, true);
  assert.equal(get('Password'), undefined);
  await page('document.getElementById("pw").type = "text"');
  await look();
  assert.ok(!JSON.stringify(snap).includes('hunter2'));
});

test('ids stay with their element', async () => {
  const id = get('Phone').id;
  await run({ do: 'click', id: get('Add employer').id });
  await look();
  assert.equal(get('Phone').id, id);
  assert.ok(snap.items.some(i => i.kind === 'dialog' && i.label === 'Add employer'));
  assert.equal((await fill('Employer', 'Acme')).ok, true);
});

for (const [label, value, shown] of [
  ['Full name', 'Sam Rivera', 'Sam Rivera'],
  ['Email', 'sam@example.com', 'sam@example.com'],
  ['Phone', '555-201-3344', '(555) 201-3344'],
  ['Country', 'United States', 'United States'],
  ['Do you need sponsorship?', 'No', 'No'],
  ['Preferred office', 'South', 'South'],
  ['I am a veteran', true, 'checked'],
  ['Open to travel', 'yes', 'checked'],
  ['Why this role?', 'I like tools.\nReally.', undefined],
  ['Available from', '2026-03-14', '2026-03-14'],
  ['Start date', '2026-03-14', '03/14/2026'],
  ['Degree', "Master's", "Master's"],
  ['City', 'Portland, Oregon', 'Portland, Oregon'],
  ['Portfolio', 'sam.example.com', 'sam.example.com'],
]) test(`fill ${label}`, async () => {
  const r = await fill(label, value);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (shown) assert.equal(r.shown, shown);
  await look();
  assert.deepEqual(snap.items.filter(i => ['dialog', 'list', 'option'].includes(i.kind)), [], 'popup left open');
  assert.equal(await page('submitted'), 0);
});

test('failed fills say why and clean up', async () => {
  for (const [label, value, reason] of [
    ['Country', 'France', /no single option/],
    ['Degree', 'Diploma', /Options: Bachelor's/],
    ['City', 'Portland', /no single option/],
    ['Interview date', '2026-03-14', /read-only/],
    ['Initials', 'ABCDE', /limit is 3/],
    ['Available from', '03/04/2026', /YYYY-MM-DD/],
  ]) {
    const r = await fill(label, value);
    assert.equal(r.ok, false, label);
    assert.match(r.reason, reason);
    const c = await run({ do: 'cleanup', id: get(label).id });
    assert.deepEqual(c, { ok: true, shown: '' }, label);
    await look();
    assert.deepEqual(snap.items.filter(i => ['dialog', 'list', 'option'].includes(i.kind)), [], label);
  }
});

test('helper steps: open a popup, click a day, check', async () => {
  const id = get('Interview date').id;
  await run({ do: 'click', id });
  await look();
  assert.equal(get('Choose date').kind, 'dialog');
  await run({ do: 'click', id: get('14').id });
  assert.equal((await run({ do: 'check', id, value: '03/14/2026' })).ok, true);
});

test('helper steps: dropdown without ARIA', async () => {
  const id = get('Choose a level').id;
  assert.equal((await run({ do: 'check', id, value: 'Senior' })).ok, false);
  await run({ do: 'click', id });
  await look();
  await run({ do: 'click', id: get('Senior').id });
  assert.equal((await run({ do: 'check', id, value: 'Senior' })).ok, true);
});

test('type and press', async () => {
  const id = get('City').id;
  await run({ do: 'type', id, text: 'port' });
  await look();
  assert.equal(snap.items.filter(i => i.kind === 'option').length, 2);
  await run({ do: 'type', id: get('Full name').id, text: 'Sam' });
  await run({ do: 'type', id: get('Full name').id, text: 'Lee' });
  await look();
  assert.equal(get('Full name').value, 'Lee');
  await run({ do: 'press', id: get('Full name').id, key: 'Enter' });
  assert.equal(await page('submitted'), 0);
});

test('upload waits for the site autofill', async () => {
  const r = await run({ do: 'upload', id: get('Resume').id, files: [{ name: 'resume.pdf', type: 'application/pdf', base64: 'JVBERg==' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  await look();
  assert.equal(get('Resume').value, 'resume.pdf');
  assert.equal(get('Full name').value, 'S. Rivera (from resume)');
});

test('iframes run their own copy', async () => {
  const ctx = await inject(main.childFrames[0].frame.id);
  const inner = await run({ do: 'snapshot' }, ctx);
  assert.equal(inner.items[0].label, 'LinkedIn');
  assert.equal((await run({ do: 'fill', id: inner.items[0].id, value: 'in/sam' }, ctx)).ok, true);
});

test('bad ids and actions return a reason', async () => {
  assert.deepEqual(await run({ do: 'click', id: 9999 }), { ok: false, reason: 'element is gone' });
  assert.equal((await run({ do: 'nope' })).ok, false);
  assert.equal((await run({ do: 'fill', id: get('Continue').id, value: 'x' })).reason, 'not a field');
});
