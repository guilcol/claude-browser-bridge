// The real extension in headless Chrome and Firefox, talking to the real bridge connection.
// Uses its own port, so it runs next to a live bridge on 8787.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import * as chrome from './chrome.js';
import * as firefox from './firefox.js';
import { Panel, ORIGIN } from '../bridge/server.js';
import { format } from '../bridge/page.js';

const { until } = chrome;
const PORT = 8788;

for (const [name, { launch, installed = true }] of Object.entries({ chrome, firefox })) describe(name, { skip: !installed && 'not installed' }, () => {
  const chats = [], logged = [];
  let browser, origin, site, base, bridge, form, panelTab, page;

  const look = async () => (page = await bridge.snapshot({ text: true }));
  const get = label => page.items.find(i => i.label === label);
  const openPanel = async () => {
    const tab = await browser.open(`${origin}/panel.html?port=${PORT}`);
    await until(() => tab.evaluate('document.getElementById("status").className === "ok"'), 'the panel to connect');
    return tab;
  };
  const chat = async text => {
    const count = chats.length;
    await panelTab.evaluate(`document.getElementById('text').value = ${JSON.stringify(text)}; document.getElementById('send').requestSubmit()`);
    await until(() => chats.length > count, 'the chat message');
  };

  before(async () => {
    site = http.createServer((req, res) => {
      const port = site.address().port;
      const pages = {
        '/form': () => readFileSync(new URL('form.html', import.meta.url), 'utf8'),
        '/frames': () => `<title>Frames</title><h1>Outer</h1><iframe src="http://localhost:${port}/inner" width="400" height="200"></iframe><a href="/form">Go to form</a> <a href="/inner" target="_blank">New tab</a><iframe src="/recaptcha" style="visibility:hidden" height="400"></iframe>`,
        '/inner': () => '<title>Inner</title><label>City <input name="city"></label>',
        '/recaptcha': () => '<label><input type="checkbox"> I am not a robot</label>',
      };
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(pages[req.url]?.() ?? '');
    });
    await new Promise(r => site.listen(0, r));
    base = `http://127.0.0.1:${site.address().port}`;
    bridge = new Panel({ chat: text => chats.push(text), stop: () => chats.push('(stop)'), log: (kind, text) => logged.push(`${kind} ${text}`) }, PORT);
    await new Promise((resolve, reject) => { bridge.server.once('listening', resolve); bridge.server.once('error', reject); });
    browser = await launch();
    origin = await browser.install(fileURLToPath(new URL('../extension', import.meta.url)));
    if (name === 'chrome') assert.equal(origin, ORIGIN);
    form = browser.first;
    await form.navigate(base + '/form');
    panelTab = await openPanel();
  });
  after(async () => { await browser?.close(); await bridge?.close(); site?.close(); site?.closeAllConnections(); });

  test('refuses anyone but the extension', async () => {
    for (const origin of [undefined, 'https://evil.example', 'chrome-extension://' + 'a'.repeat(32), 'moz-extension://95b0d4fe-d430-4b5d-ae6f-16d04c34b5e0']) {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin });
      assert.equal(await new Promise(r => { ws.onopen = () => r('open'); ws.onerror = () => r('refused'); }), 'refused');
    }
  });

  test('the first message starts on the tab and reads the page', async () => {
    assert.equal(await panelTab.evaluate(`document.getElementById('send').hidden`), true);
    await panelTab.evaluate(`{ const p = document.getElementById('prompt'); p.value = 'Fill this out'; p.dispatchEvent(new Event('input')); document.getElementById('startPrompt').click(); }`);
    await until(() => chats.length, 'the first message');
    assert.equal(chats.at(-1), 'Fill this out');
    assert.equal(bridge.chat.length, 1);
    assert.equal(await panelTab.evaluate(`document.getElementById('send').hidden`), false);
    assert.equal(bridge.app.title, 'Product Designer, Example Co');
    await look();
    assert.equal(get('Full name').id.split('-')[0], '0');
    assert.match(get('LinkedIn').id, /^1-/);
    assert.match(format(page), /\[0-\d+\] text "Full name", in "About you", required, value ""/);
    assert.ok(page.text.includes('Why this role?'));
    assert.ok(!JSON.stringify(page).includes('hunter2'));
  });

  test('fills the main page and an iframe', async () => {
    assert.equal((await bridge.act({ do: 'fill', id: get('Full name').id, value: 'Sam Rivera' })).ok, true);
    assert.equal((await bridge.act({ do: 'fill', id: get('Degree').id, value: 'PhD' })).ok, true);
    assert.equal((await bridge.act({ do: 'fill', id: get('LinkedIn').id, value: 'in/sam' })).ok, true);
    assert.equal(await form.evaluate('document.getElementById("name").value'), 'Sam Rivera');
    assert.ok(logged.some(l => /^page fill 0-\d+ "Full name" = "Sam Rivera" → ok, shows "Sam Rivera" \(\d+ ms\)$/.test(l)), logged.join('\n'));
    await look();
    assert.equal(get('Degree').value, 'PhD');
    assert.equal(get('LinkedIn').value, 'in/sam');
  });

  test('screenshot of the visible tab, password fields shown again after', async () => {
    const r = await bridge.act({ do: 'screenshot', id: get('Full name').id });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.mimeType, 'image/jpeg');
    assert.ok(Buffer.from(r.data, 'base64').subarray(0, 2).equals(Buffer.from([0xff, 0xd8])));
    assert.ok(r.width > 0 && r.width <= 1280 && r.height <= 1280);
    assert.equal(await form.evaluate('document.getElementById("pw").style.visibility'), '');
    assert.ok(logged.some(l => /^page screenshot 0-\d+ "Full name" → ok \(\d+ ms\)$/.test(l)), logged.join('\n'));
    assert.ok(!logged.some(l => l.includes(r.data.slice(0, 40))));
  });

  test('Stop reaches the bridge', async () => {
    bridge.status(true);
    await until(async () => (await panelTab.evaluate(`document.getElementById('go').textContent`)) === '■ Stop', 'the panel to update');
    await chat('');
    assert.equal(chats.at(-1), '(stop)');
    bridge.status(false);
  });

  test('model and effort reach the bridge', async () => {
    const pick = (id, value) => panelTab.evaluate(`{ const s = document.getElementById('${id}'); s.value = '${value}'; s.dispatchEvent(new Event('change')); }`);
    assert.deepEqual(bridge.settings, { model: 'sonnet', effort: 'medium' });
    await pick('model', 'opus'); await pick('effort', 'high');
    await until(() => bridge.settings.model === 'opus' && bridge.settings.effort === 'high', 'the settings');
  });

  test('reopened panel continues the application', async () => {
    bridge.say('Hi there');
    const app = bridge.app;
    await panelTab.close();
    await until(() => bridge.act({ do: 'snapshot' }).then(() => false, e => /not open/.test(e.message)), 'the panel to close');
    panelTab = await openPanel();
    await look();
    assert.equal(bridge.app.tabId, app.tabId);
    assert.equal(get('Full name').value, 'Sam Rivera');
  });

  test('cross-origin iframes, navigation and old ids', async () => {
    await form.navigate(base + '/frames');
    await until(async () => (await look()).title === 'Frames' && get('City'), 'the frames page');
    assert.equal(page.captcha, false);
    assert.ok(!page.items.some(i => /robot/.test(i.label)));
    assert.equal((await bridge.act({ do: 'fill', id: get('City').id, value: 'Boston' })).ok, true);
    await look();
    assert.equal(get('City').value, 'Boston');
    const old = get('Go to form').id;
    assert.equal((await bridge.act({ do: 'click', id: old })).ok, true);
    assert.deepEqual(await bridge.act({ do: 'click', id: old }), { ok: false, reason: 'the page changed, read it again' });
    await look();
    assert.equal(page.title, 'Product Designer, Example Co');
  });

  test('follows a tab the page opens', async () => {
    await form.navigate(base + '/frames');
    await until(async () => (await look()).title === 'Frames' && get('New tab'), 'the frames page');
    const r = await bridge.act({ do: 'click', id: get('New tab').id });
    await look();
    assert.equal(page.title, 'Inner', JSON.stringify(r));
  });
});
