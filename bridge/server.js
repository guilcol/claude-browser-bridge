// The connection to the side panel: one panel at a time, one application at a time.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';

// Chrome derives the extension's id from the key in its manifest.
const { key } = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const extensionId = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
  .replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
export const ORIGIN = `chrome-extension://${extensionId}`;

// Firefox picks a random id per install, so there the panel proves itself with a token from its own folder,
// which web pages and other add-ons can't read. Git-ignored, made on first run.
const tokenFile = new URL('../extension/firefox-token.txt', import.meta.url);
function firefoxToken() {
  try { const token = readFileSync(tokenFile, 'utf8').trim(); if (token) return token; } catch {}
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenFile, token);
  return token;
}
const TOKEN = firefoxToken();
function allowed({ origin, req }) {
  if (origin === ORIGIN) return true;
  return /^moz-extension:\/\/[\w-]+$/.test(origin ?? '') && new URL(req.url, 'ws://127.0.0.1').searchParams.get('token') === TOKEN;
}

const MODELS = ['haiku', 'sonnet', 'opus'], EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export class Panel {
  app = null;       // { tabId, title, url }
  chat = [];        // [{ text, me, note, tool, failed, image }], replayed when the panel reopens
  working = false;
  statusText = '';
  contextPercent = null;  // share of Claude's context window in use  // what Claude is doing, shown in the panel's status bar
  settings = { model: 'sonnet', effort: 'medium' };
  #socket = null;
  #pending = new Map();
  #lastId = 0;
  #labels = new Map();  // element id -> label, to make the log readable

  // on: { chat(text), stop(), fresh(), closed(), settings({ model, effort }), probe(message), knowledge(message), log(kind, text) }
  constructor(on, port = 8787) {
    this.on = on;
    this.server = new WebSocketServer({ host: '127.0.0.1', port, verifyClient: allowed });
    this.server.on('connection', socket => this.#connect(socket));
  }

  #connect(socket) {
    this.#drop();
    this.#socket?.close(4000, 'replaced');
    this.#socket = socket;
    socket.on('error', () => {});
    socket.on('message', data => { if (socket === this.#socket) this.#receive(JSON.parse(data)); });
    socket.on('close', () => {
      if (socket !== this.#socket) return;
      this.#socket = null;
      this.#drop();
      this.on.closed?.();
    });
  }
  #drop() {
    for (const { reject } of this.#pending.values()) reject(Error('the panel was closed'));
    this.#pending.clear();
  }

  #receive(m) {
    if (m.type === 'start') {
      if (m.fresh) { this.app = null; this.chat = []; this.on.fresh?.(); }
      this.#send({ type: 'status', working: this.working, text: this.statusText, app: this.app, chat: this.chat, context: this.contextPercent });
      this.on.knowledge?.({ type: 'knowledge_list' });
    } else if (m.type === 'chat') {
      this.app = m.tab;
      this.say(m.text, true);
      this.on.chat?.(m.text);
    } else if (m.type === 'begin') {
      this.app = m.tab;
      if (typeof m.text !== 'string' || !m.text.trim()) return;
      this.say(m.text.trim(), true);
      this.on.chat?.(m.text.trim());
    } else if (m.type === 'settings') {
      if (!MODELS.includes(m.model) || !EFFORTS.includes(m.effort)) return;
      this.settings = { model: m.model, effort: m.effort };
      this.on.settings?.(this.settings);
    } else if (['knowledge_list', 'add_knowledge', 'delete_knowledge', 'instructions'].includes(m.type)) {
      this.on.knowledge?.(m);
    } else if (m.type === 'probe') {
      this.on.probe?.(m);
    } else if (m.type === 'stop') {
      this.on.stop?.();
    } else if (m.type === 'result') {
      const waiting = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (waiting && m.tab) this.app = m.tab;
      waiting?.resolve(m.result);
    }
  }
  #send(message) { this.#socket?.send(JSON.stringify(message)); }

  say(text, me = false) { this.on.log?.(me ? 'user' : 'claude', text); this.chat.push({ text, me }); this.#send({ type: 'say', text, me }); }
  status(working, text = '') { this.working = working; this.statusText = text; this.#send({ type: 'status', working, text }); }
  note(text) { this.on.log?.('note', text); this.chat.push({ text, note: true }); this.#send({ type: 'say', text, note: true }); }
  // A tool call, shown as a pill. Returns its index in the chat, for toolFailed.
  tool(text) { this.chat.push({ text, tool: true }); this.#send({ type: 'say', text, tool: true }); return this.chat.length - 1; }
  // What a screenshot captured, shown on its pill. Kept so a reopened panel shows it too.
  toolImage(n, image) { const c = this.chat[n]; if (!c?.tool) return; c.image = image; this.#send({ type: 'tool_image', n, image }); }
  toolFailed(n) { const c = this.chat[n]; if (!c?.tool) return; c.failed = true; this.#send({ type: 'tool_failed', n }); }
  knowledge(list) { this.#send({ type: 'knowledge', ...list }); }
  context(percent) { this.contextPercent = percent; this.#send({ type: 'context', percent }); }
  filled(label) { this.#send({ type: 'filled', text: label }); }

  // Runs one content.js action, e.g. { do: 'fill', id: '0-12', value: 'x' }.
  // Resolves to its result, { ok, reason?, ... }. Rejects only if the panel is gone or silent.
  async act(action, ms = 60000) {
    const start = Date.now();
    const done = text => this.on.log?.('page', `${this.#describe(action)} → ${text} (${Date.now() - start} ms)`);
    try {
      const r = await this.#request(action, ms);
      if (r?.items) {
        this.#labels = new Map(r.items.map(i => [i.id, i.label]));
        done(`${r.items.length} elements, ${r.url}`);
      } else {
        if (r?.ok && ['fill', 'upload'].includes(action.do)) this.filled(this.#labels.get(action.id) || action.id);
        done([r?.ok ? 'ok' : `failed: ${r?.reason}`, r?.shown !== undefined && `shows ${JSON.stringify(r.shown)}`, r?.navigated && 'page changed', r?.newTab && 'new tab'].filter(Boolean).join(', '));
      }
      return r;
    } catch (e) { done(`error: ${e.message}`); throw e; }
  }
  // Files by name only.
  #describe({ do: name, id, value, files }) {
    return [name, id, id && this.#labels.has(id) && JSON.stringify(this.#labels.get(id)), value !== undefined && `= ${JSON.stringify(value)}`, files?.map(f => f.name).join(', ')].filter(Boolean).join(' ');
  }
  #request(action, ms) {
    if (!this.#socket) return Promise.reject(Error('the panel is not open'));
    const id = ++this.#lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(Error('the page did not answer')); }, ms);
      this.#pending.set(id, {
        resolve: r => { clearTimeout(timer); resolve(r); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      this.#send({ type: 'action', id, action });
    });
  }
  // options: { text?, blocks? } for the page text and its text blocks.
  async snapshot(options = {}) {
    const page = await this.act({ do: 'snapshot', ...options });
    if (!page?.items) throw Error(page?.reason || 'the page could not be read');
    return page;
  }

  close() {
    this.#socket?.terminate();
    return new Promise(r => this.server.close(r));
  }
}
