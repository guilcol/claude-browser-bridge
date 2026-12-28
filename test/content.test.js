// Runs content.js against form.html: in headless Chrome in an isolated world like the extension's,
// in headless Firefox through the extension itself. npm test. Set CHROME or FIREFOX to use another browser binary.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import * as chrome from './chrome.js';
import * as firefox from './firefox.js';

const { until } = chrome;

const SOURCE = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');

// Each opens the form fresh with open(), and runs a message in a frame (0 = the page, 1 = its iframe).
async function inChrome() {
  const browser = await chrome.launch();
  const tab = browser.first;
  await tab.send('Page.enable');
  let contexts;
  const contextOf = async n => contexts[n] ??= await (async () => {
    const { frameTree } = await tab.send('Page.getFrameTree');
    const { frame } = n ? frameTree.childFrames[n - 1] : frameTree;
    const { executionContextId } = await tab.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'agent' });
    await tab.evaluate(SOURCE, executionContextId);
    return executionContextId;
  })();
  return {
    open: async () => { contexts = []; await tab.navigate(new URL('form.html', import.meta.url).href); },
    page: code => tab.evaluate(code),
    run: async (message, frame = 0) => tab.evaluate(`jobAgent.run(${JSON.stringify(message)})`, await contextOf(frame)),
    close: () => browser.close(),
  };
}
async function inFirefox() {
  // Extensions can't run on file: pages there, so the form is served.
  const site = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url === '/form' ? readFileSync(new URL('form.html', import.meta.url)) : '');
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const browser = await firefox.launch();
  const tab = browser.first;
  await tab.navigate(`http://127.0.0.1:${site.address().port}/form`);
  const origin = await browser.install(fileURLToPath(new URL('../extension', import.meta.url)));
  const panel = await browser.open(`${origin}/panel.html?port=1`);  // no bridge, only its inPage()
  return {
    open: () => tab.navigate(`http://127.0.0.1:${site.address().port}/form`),
    page: code => tab.evaluate(`window.wrappedJSObject.eval(${JSON.stringify(code)})`),
    run: async (message, frame = 0) => JSON.parse(await panel.evaluate(`(async () => {
      const w = window.wrappedJSObject, [message, all] = ${JSON.stringify([JSON.stringify(message), '{"allFrames":true}'])};
      const target = w.JSON.parse(all);
      target.tabId = (await w.targetTab()).id;
      if (${frame} === 0) delete target.allFrames;
      const results = await w.inPage(target, w.JSON.parse(message));
      return w.JSON.stringify(${frame} ? Array.from(results).filter(r => r.frameId !== 0)[${frame} - 1].result : results[0].result);
    })()`)),
    close: async () => { await browser.close(); site.close(); site.closeAllConnections(); },
  };
}

// Both browsers at once, the tests in each one by one.
describe('content.js', { concurrency: 2 }, () => { for (const [name, start, installed] of [['chrome', inChrome, true], ['firefox', inFirefox, firefox.installed]]) describe(name, { concurrency: 1, skip: !installed && 'not installed' }, () => {
  let browser, snap;

  const page = code => browser.page(code);
  const run = (message, frame) => browser.run(message, frame);
  const look = async () => (snap = await run({ do: 'snapshot' }));
  const get = label => snap.items.find(i => i.label === label);
  const fill = async (label, value) => { await look(); return run({ do: 'fill', id: get(label).id, value }); };

  before(async () => { browser = await start(); });
  after(() => browser?.close());
  beforeEach(async () => {
    await browser.open();
    await until(() => page('document.readyState === "complete" && !!customElements.get("shadow-field")'), 'the form');
    await look();
  });

  test('text blocks: headings, paragraphs, lists, tables, no fields or nav', async () => {
    await page(`document.body.insertAdjacentHTML('beforeend', '<nav><p>Menu link</p></nav><article><h2>About the team</h2><p>We build <b>tools</b> for people.</p><div>Loose text <span>here</span></div><ul><li>Remote</li><li>Lunch</li></ul><table><tr><th>Level</th><th>Pay</th></tr><tr><td>L3</td><td>120k</td></tr></table><p style="display:none">Hidden</p></article>')`);
    const { blocks } = await run({ do: 'snapshot', blocks: true });
    const text = blocks.map(b => `${b.kind}: ${b.text}`).join('\n');
    assert.match(text, /heading: About the team\ntext: We build tools for people\.\ntext: Loose text here\nlist: - Remote\n- Lunch\ntable: \| Level \| Pay \|\n\| L3 \| 120k \|/);
    assert.equal(blocks.find(b => b.text === 'About the team').level, 2);
    assert.equal(blocks.find(b => b.kind === 'table').count, 2);
    assert.ok(blocks.some(b => b.text === 'Product Designer'));
    assert.doesNotMatch(text, /Menu link|Hidden|old@example\.com/);
    assert.ok(blocks.every(b => typeof b.id === 'number'));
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

  test('toggle buttons carry their question and state', async () => {
    const buttons = () => snap.items.filter(i => i.question);
    const check = 'Are you willing to take a background check? Note: it may cover past jobs.';
    assert.deepEqual(buttons().map(i => [i.label, i.question, i.pressed]), [
      ['Yes', check, false], ['No', check, false],
      ['Yes', 'Have you worked here before?', false], ['No', 'Have you worked here before?', false],
    ]);
    assert.equal(buttons()[0].required, true);
    await run({ do: 'click', id: buttons()[3].id });
    await look();
    assert.deepEqual(buttons().map(i => i.pressed), [false, false, false, true]);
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
    ['Earliest start', '2027-01-02', '01/02/2027'],
    ['Graduation', '2027-01-02', 'January 2, 2027'],
    ['Earliest start', 'January 2, 2027', '01/02/2027'],
    ['Earliest start', 'Mar 26th, 2027', '03/26/2027'],
    ['Graduation', 'March 26, 2027', 'March 26, 2027'],
    ['Degree', "Master's", "Master's"],
    ['City', 'Portland, Oregon', 'Portland, Oregon'],
    ['Statements that apply to you', 'Not a contractor', 'Not a contractor'],
    ['Portfolio', 'sam.example.com', 'sam.example.com'],
  ]) test(`fill ${label} with ${value}`, async () => {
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
      ['Statements that apply to you', 'I was never one', /Options: Not a contractor \| Former contractor/],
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

  test('click waits for a slow list', async () => {
    await run({ do: 'click', id: get('Open the list for Statements that apply to you').id });
    await look();
    assert.deepEqual(snap.items.filter(i => i.kind === 'option').map(i => i.label), ['Not a contractor', 'Former contractor']);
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

  test('scroll wheel: listed with what it shows, scrolls an item to the middle', async () => {
    const wheel = get('Shift starts at');
    assert.equal(wheel.kind, 'scroller');
    assert.deepEqual(wheel.shows, ['6 am', '7 am']);
    assert.equal(wheel.middle, '6 am');
    const r = await run({ do: 'scroll', id: wheel.id, to: '8 am' });
    assert.deepEqual(r, { ok: true, moved: true, middle: '8 am' });
    await look();
    assert.equal(get('Shift starts at').middle, '8 am');
    assert.match((await run({ do: 'scroll', id: wheel.id, to: 'noon' })).reason, /no single item matches/);
  });

  test('upload waits for the site autofill', async () => {
    const r = await run({ do: 'upload', id: get('Resume').id, files: [{ name: 'resume.pdf', type: 'application/pdf', base64: 'JVBERg==' }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    await look();
    assert.equal(get('Resume').value, 'resume.pdf');
    assert.equal(get('Full name').value, 'S. Rivera (from resume)');
  });

  test('iframes run their own copy', async () => {
    const inner = await run({ do: 'snapshot' }, 1);
    assert.equal(inner.items[0].label, 'LinkedIn');
    assert.equal((await run({ do: 'fill', id: inner.items[0].id, value: 'in/sam' }, 1)).ok, true);
  });

  test('bad ids and actions return a reason', async () => {
    assert.deepEqual(await run({ do: 'click', id: 9999 }), { ok: false, reason: 'element is gone' });
    assert.equal((await run({ do: 'nope' })).ok, false);
    assert.equal((await run({ do: 'fill', id: get('Continue').id, value: 'x' })).reason, 'not a field');
  });
}); });
