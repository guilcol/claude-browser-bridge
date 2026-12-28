// Side panel (Firefox: sidebar): chat, plus running content.js in the page for the bridge.
const BRIDGE = `ws://127.0.0.1:${new URLSearchParams(location.search).get('port') || 8787}`;  // tests pass their own port
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let ws = null, connected = false, working = false, elsewhere = false, statusText = '';
let slow = false;                // an action has run over a second: the page is busy
let app = null;                  // { tabId, title, url } once an application has started
let acting = false;              // an action is running, so a new tab is the page's doing
const frameNumbers = new Map();  // Chrome's frame id -> our short number
const documents = new Map();     // our number -> { frameId, documentId } at the last snapshot

// ---------- the tab ----------

const about = tab => ({ tabId: tab.id, title: tab.title || '', url: tab.url || '' });

// The application's tab, or the one in front if none has started or it was closed.
async function targetTab() {
  if (app) try { return await chrome.tabs.get(app.tabId); } catch {}
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}
async function showTab() {
  const tab = await targetTab();
  const title = $('title');
  title.replaceChildren();
  title.title = tab?.url || '';
  $('site').textContent = tab?.title || '';
  let host = '', rest = '';
  try { const u = new URL(tab.url); host = u.host; rest = u.href.slice(u.href.indexOf(u.host) + u.host.length); } catch {}
  if (!host) { title.textContent = tab?.url || 'No page'; return; }
  // Host in full color, path and after grayed. CSS truncates to the space left by the buttons.
  title.append(host, Object.assign(document.createElement('span'), { className: 'path', textContent: rest }));
}
async function waitLoaded(tabId) {
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(100)) {
    if ((await chrome.tabs.get(tabId)).status === 'complete') return;
  }
}
chrome.tabs.onActivated.addListener(showTab);
chrome.tabs.onUpdated.addListener((id, change) => { if (change.title || change.url) showTab(); });
chrome.tabs.onCreated.addListener(tab => {
  if (acting && app && tab.openerTabId === app.tabId) { app.tabId = tab.id; showTab(); }
});

// ---------- running content.js ----------

// Runs one message in every frame of `target`. Loads content.js first; it ignores a second load.
async function inPage(target, message) {
  await chrome.scripting.executeScript({ target, injectImmediately: true, files: ['content.js'] });
  return chrome.scripting.executeScript({ target, injectImmediately: true, func: m => globalThis.jobAgent?.run(m), args: [message] });
}

function numberOf(frameId) {
  if (!frameNumbers.has(frameId)) frameNumbers.set(frameId, frameId === 0 ? 0 : Math.max(0, ...frameNumbers.values()) + 1);
  return frameNumbers.get(frameId);
}

async function snapshot(tabId, message) {
  await waitLoaded(tabId);
  const frames = (await inPage({ tabId, allFrames: true }, message)).filter(f => f.result?.items);
  const main = frames.find(f => f.frameId === 0);
  if (!main) throw Error('the page could not be read');
  frames.sort((a, b) => numberOf(a.frameId) - numberOf(b.frameId));
  documents.clear();
  const page = { url: main.result.url, title: main.result.title, document: main.documentId, items: [], login: false, captcha: false };
  const text = [], blocks = [];
  for (const { frameId, documentId, result } of frames) {
    const n = numberOf(frameId);
    documents.set(n, { frameId, documentId });
    for (const item of result.items) {
      page.items.push({ ...item, id: `${n}-${item.id}`, frame: n, ...(item.optionIds && { optionIds: item.optionIds.map(o => `${n}-${o}`) }) });
    }
    page.login ||= result.login;
    page.captcha ||= result.captcha;
    if (result.text) text.push(result.text);
    for (const b of result.blocks || []) blocks.push({ ...b, id: `${n}-${b.id}` });
  }
  if (message.text) page.text = text.join('\n\n');
  if (message.blocks) page.blocks = blocks;
  return page;
}

async function isLive(tabId, { frameId, documentId }) {
  try {
    const [now] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, injectImmediately: true, func: () => true });
    return now.documentId === documentId;
  } catch { return false; }
}

// The visible part of the tab as a JPEG, password fields hidden, shrunk to keep Claude's token cost down.
const SHOT_EDGE = 1280;
async function screenshot(message) {
  const { tabId } = app;
  if (message.id) {
    const r = await act({ do: 'reveal', id: message.id });
    if (!r.ok) return r;
  }
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) return { ok: false, reason: 'the tab is not in front, ask the user to switch to it' };
  await waitLoaded(tabId);
  const masking = on => inPage({ tabId, allFrames: true }, { do: 'mask', on }).catch(() => {});
  let url;
  try {
    await masking(true);
    await sleep(50);  // let the page repaint
    url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
  } finally { await masking(false); }
  const image = await createImageBitmap(await (await fetch(url)).blob());
  const scale = Math.min(1, SHOT_EDGE / Math.max(image.width, image.height));
  const canvas = new OffscreenCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  const data = await readBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.7 }));
  return { ok: true, data, mimeType: 'image/jpeg', width: canvas.width, height: canvas.height };
}

async function act(message) {
  const { tabId } = app;
  if (message.do === 'screenshot') return screenshot(message);
  if (message.do === 'snapshot') {
    try { return await snapshot(tabId, message); }
    catch { await sleep(500); return snapshot(tabId, message); }  // it may have navigated halfway
  }
  const [frame, id] = message.id ? message.id.split('-').map(Number) : [0];
  const doc = documents.get(frame);
  if (!doc) return { ok: false, reason: 'element is gone' };
  // Only the document we last read, so an old id can never hit something on a new page.
  if (!await isLive(tabId, doc)) return { ok: false, reason: 'the page changed, read it again' };
  let done = false;
  const running = inPage({ tabId, documentIds: [doc.documentId] }, { ...message, ...(id && { id }) }).then(r => r[0]?.result, () => null);
  // A page that navigates may be frozen by Chrome and never answer, so watch for that too.
  const left = (async () => { while (!done && await isLive(tabId, doc)) await sleep(250); return null; })();
  const result = await Promise.race([running, left]);
  done = true;
  if (app.tabId !== tabId) return { ok: true, newTab: true };
  if (result) return result;
  // No answer means the document went away under the action.
  await waitLoaded(tabId);
  await inPage({ tabId }, { do: 'settle' }).catch(() => {});
  return ['click', 'press'].includes(message.do) ? { ok: true, navigated: true } : { ok: false, reason: 'the page changed' };
}

// ---------- the bridge ----------

const send = message => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };

const handlers = {
  async action({ id, action }) {
    let result;
    acting = true;
    const timer = setTimeout(() => { slow = true; render(); }, 1000);
    try {
      if (!app) throw Error('no application has started');
      await chrome.tabs.get(app.tabId).catch(() => { throw Error('the application tab is closed'); });
      result = await act(action);
    } catch (e) { result = { ok: false, reason: e.message }; }
    acting = false;
    clearTimeout(timer);
    if (slow) { slow = false; render(); }
    const tab = app && await chrome.tabs.get(app.tabId).catch(() => null);
    send({ type: 'result', id, result, ...(tab && { tab: about(tab) }) });
  },
  say(m) { addEntry(m); },
  tool_image({ n, image }) { const p = pills.get(n); if (p) addThumb(p, image); },
  tool_failed({ n }) { const p = pills.get(n); p?.classList.add('failed'); p?.closest('.tools').classList.add('failed'); },
  filled({ text }) { tick(`✓ ${text}`); },
  context({ percent }) { showContext(percent); },
  status(m) {
    working = m.working;
    statusText = m.text || '';
    if ('app' in m) app = m.app;
    if ('context' in m) showContext(m.context);
    if (m.chat) { $('chat').replaceChildren(); entries = 0; pills.clear(); m.chat.forEach(addEntry); }
    render();
    showTab();
  },
};

// Firefox gives the extension a random origin, so the bridge knows it by a token it writes into this folder.
async function bridgeUrl() {
  if (location.protocol !== 'moz-extension:') return BRIDGE;
  const token = await fetch('firefox-token.txt', { cache: 'no-store' }).then(r => r.text()).catch(() => '');
  return `${BRIDGE}/?token=${encodeURIComponent(token)}`;
}
async function connect() {
  ws = new WebSocket(await bridgeUrl());
  ws.onopen = () => { connected = true; statusText = ''; sendSettings(); send({ type: 'start' }); render(); };
  ws.onmessage = e => { const m = JSON.parse(e.data); handlers[m.type]?.(m); };
  ws.onclose = e => {
    connected = false; working = false; elsewhere = e.code === 4000;
    statusText = e.code === 4000 ? 'Open in another window' : 'Bridge not running';
    render();
    if (e.code !== 4000) setTimeout(connect, 2000);
  };
}

// ---------- the interface ----------

let tickTimer;
function tick(text) {
  const t = $('ticker');
  t.textContent = text; t.className = '';
  clearTimeout(tickTimer);
  tickTimer = setTimeout(() => { t.className = 'gone'; }, 2000);
}
// One entry per item of the bridge's chat, in order. Tool calls in a row share one group of pills,
// folded under "Made N tool calls" past MAX_PILLS.
const MAX_PILLS = 4;
let entries = 0;
const pills = new Map();  // chat index -> pill, to mark failures
// What Claude saw, as a thumbnail on the pill. Click to view it large.
function addThumb(pill, { data, mimeType }) {
  const src = `data:${mimeType};base64,${data}`;
  pill.classList.add('shot');
  pill.prepend(Object.assign(document.createElement('img'), { src, alt: '' }));
  pill.title = 'Show what Claude saw';
  pill.onclick = () => { $('viewerImg').src = src; $('viewer').hidden = false; };
}
$('viewer').onclick = () => { $('viewer').hidden = true; };
function addEntry({ text, me, note, tool, failed, image }) {
  const n = entries++;
  let div;
  if (tool) {
    let group = $('chat').lastElementChild;
    if (!group?.classList.contains('tools')) {
      group = Object.assign(document.createElement('details'), { className: 'tools', open: true });
      group.append(document.createElement('summary'), Object.assign(document.createElement('div'), { className: 'pills' }));
      $('chat').append(group);
    }
    const list = group.lastElementChild;
    div = Object.assign(document.createElement('span'), { className: 'pill' + (failed ? ' failed' : ''), textContent: text });
    if (image) addThumb(div, image);
    list.append(div);
    pills.set(n, div);
    if (failed) group.classList.add('failed');
    const count = list.children.length;
    if (count > MAX_PILLS) {
      if (!group.classList.contains('many')) { group.classList.add('many'); group.open = false; }
      group.firstElementChild.textContent = `Made ${count} tool calls`;
    }
    if (!group.open) div = group;  // folded: scroll to the summary
  } else {
    div = Object.assign(document.createElement('div'), { className: note ? 'note' : 'msg' + (me ? ' me' : ''), textContent: text });
    $('chat').append(div);
  }
  div.scrollIntoView({ block: 'nearest' });
}
function showContext(percent) {
  percent ??= 0;
  $('contextFill').style.width = `${Math.min(percent, 100)}%`;
  $('contextFill').className = percent >= 80 ? 'high' : '';
  $('contextPct').textContent = `${percent}%`;
}
function render() {
  $('status').textContent = [statusText || 'Connected', connected && slow && 'waiting for page'].filter(Boolean).join(' · ');
  $('status').className = connected ? 'ok' : elsewhere ? 'elsewhere' : 'off';
  $('go').textContent = working ? '■ Stop' : 'Send';
  $('go').disabled = $('new').disabled = $('text').disabled = $('prompt').disabled = !connected;
  $('probe').textContent = probing ? `Finish · ${probeSteps}` : 'Probe';
  $('probe').className = probing ? 'main' : '';
  $('probe').disabled = !connected || (working && !probing);
  $('startPrompt').disabled = !connected || !$('prompt').value.trim();
  document.body.classList.toggle('offline', !connected);
  $('begin').hidden = !!app;
  $('send').hidden = !app;
}
$('send').onsubmit = async e => {
  e.preventDefault();
  if (!connected) return;
  if (working) return send({ type: 'stop' });
  const text = $('text').value.trim();
  if (!text) return;
  $('text').value = '';
  const tab = await targetTab();
  if (!tab) return;
  app = about(tab);
  send({ type: 'chat', text, tab: app });
};
// The first message, tied to the tab in front.
async function begin(text) {
  if (!connected) return;
  const tab = await targetTab();
  if (!tab) return;
  app = about(tab);
  $('prompt').value = '';
  render();
  $('text').focus();
  send({ type: 'begin', tab: app, text });
}
$('startPrompt').onclick = () => { const text = $('prompt').value.trim(); if (text) begin(text); };
$('prompt').oninput = render;
$('prompt').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('startPrompt').click(); } };
$('new').onclick = () => { send({ type: 'start', fresh: true }); };

// ---------- probe ----------

// Dev tool: content.js records each click or key on the tab, the panel passes it to the bridge, which writes logs/probe-*.json.
let probing = false, probeSteps = 0, probeTab = null;
const probeFrames = on => inPage({ tabId: probeTab, allFrames: true }, { do: 'probe', on }).catch(() => {});
$('probe').onclick = async () => {
  if (!probing) {
    const tab = await targetTab();
    if (!tab) return;
    probing = true; probeSteps = 0; probeTab = tab.id;
    send({ type: 'probe', start: true, url: tab.url });
    render();
    await probeFrames(true);
  } else {
    await probeFrames(false);
    probing = false;
    send({ type: 'probe', end: true });
    render();
  }
};
chrome.runtime.onMessage.addListener((m, sender) => {
  if (!m.probe || !probing || sender.tab?.id !== probeTab) return;
  probeSteps++;
  send({ type: 'probe', step: m.probe });
  render();
});
// A new page loses the old content.js, so start probing again in the new one.
chrome.tabs.onUpdated.addListener((id, change) => { if (probing && id === probeTab && change.status === 'complete') probeFrames(true); });

// ---------- tabs ----------

function showView(context) {
  document.body.classList.toggle('tab-context', context);
  $('tabChat').setAttribute('aria-selected', !context);
  $('tabContext').setAttribute('aria-selected', context);
}
$('tabChat').onclick = () => showView(false);
$('tabContext').onclick = () => { showView(true); send({ type: 'knowledge_list' }); };  // files may have been dropped into the folder

// ---------- context ----------

// The bridge owns the files; this shows its list and sends the user's changes.
const sizeText = n => n < 1024 ? `${n} B` : `${Math.ceil(n / 1024)} KB`;
function showFiles(section, files) {
  $(section).querySelector('.files').replaceChildren(...files.map(({ name, size }) => {
    const li = document.createElement('li');
    const label = Object.assign(document.createElement('span'), { textContent: name, title: name });
    const bytes = Object.assign(document.createElement('span'), { className: 'muted size', textContent: sizeText(size) });
    const del = Object.assign(document.createElement('button'), { textContent: 'delete', title: `Delete ${name}` });
    // Two clicks: the first asks, the second deletes.
    del.onclick = () => {
      if (del.textContent === 'sure?') return send({ type: 'delete_knowledge', section, name });
      del.textContent = 'sure?';
      setTimeout(() => { del.textContent = 'delete'; }, 3000);
    };
    li.append(label, bytes, del);
    return li;
  }));
}
handlers.knowledge = m => {
  showFiles('knowledge', m.knowledge);
  showFiles('attachments', m.attachments);
  if (document.activeElement !== $('instructionsText')) $('instructionsText').value = m.instructions;
  $('contextError').textContent = m.error || '';
};

const readBase64 = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});
for (const section of ['knowledge', 'attachments']) {
  const drop = $(section).querySelector('.drop'), input = drop.querySelector('input');
  const add = async files => {
    for (const file of files) {
      try { send({ type: 'add_knowledge', section, name: file.name, base64: await readBase64(file) }); }
      catch (e) { $('contextError').textContent = `${file.name}: ${e.message}`; }
    }
  };
  input.onchange = () => { add([...input.files]); input.value = ''; };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); add([...e.dataTransfer.files]); };
}

// Saved a moment after typing stops, and when the box loses focus.
let instructionsTimer;
const saveInstructions = () => { clearTimeout(instructionsTimer); send({ type: 'instructions', text: $('instructionsText').value }); };
$('instructionsText').oninput = () => { clearTimeout(instructionsTimer); instructionsTimer = setTimeout(saveInstructions, 800); };
$('instructionsText').onblur = saveInstructions;

const sendSettings = () => send({ type: 'settings', model: $('model').value, effort: $('effort').value });
for (const name of ['model', 'effort']) {
  const saved = localStorage.getItem(name);
  if ([...$(name).options].some(o => o.value === saved)) $(name).value = saved;
  $(name).onchange = () => { localStorage.setItem(name, $(name).value); sendSettings(); };
}

render();
showTab();
connect();
