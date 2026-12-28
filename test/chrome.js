// Starts headless Chrome and talks to it over a pipe. No packages needed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

export async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'job-agent-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--user-data-dir=' + profile, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { chrome.once('spawn', resolve); chrome.once('error', reject); });
  const waiting = new Map();
  let lastId = 0, buffer = '';
  chrome.stdio[3].on('error', () => {});
  chrome.stdio[4].setEncoding('utf8').on('data', data => {
    const parts = (buffer + data).split('\0');
    buffer = parts.pop();
    for (const part of parts) {
      const m = JSON.parse(part), w = waiting.get(m.id);
      if (!w) continue;
      waiting.delete(m.id);
      m.error ? w.reject(Error(m.error.message)) : w.resolve(m.result);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++lastId, { resolve, reject });
    chrome.stdio[3].write(JSON.stringify({ id: lastId, method, params, sessionId }) + '\0');
  });

  // A page or worker: { send(method, params), evaluate(code, contextId?) }
  async function attach(targetId) {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const target = { targetId, send: (method, params) => send(method, params, sessionId) };
    target.evaluate = async (expression, contextId) => {
      const r = await target.send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    return target;
  }
  const targets = async () => (await send('Target.getTargets')).targetInfos;
  // The same tab interface as firefox.js.
  async function tabOf(targetId) {
    const target = await attach(targetId);
    return Object.assign(target, {
      navigate: url => target.send('Page.navigate', { url }),
      close: () => send('Target.closeTarget', { targetId }),
    });
  }
  const open = async url => tabOf((await send('Target.createTarget', { url, background: true })).targetId);
  // Installs an extension folder for this run. Returns its origin.
  const install = async folder => `chrome-extension://${(await send('Extensions.loadUnpacked', { path: folder })).id}`;
  async function close() {
    const exited = new Promise(r => chrome.once('exit', r));
    send('Browser.close').catch(() => {});
    await exited;
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
  const first = await tabOf((await until(async () => (await targets()).find(t => t.type === 'page'), 'a tab')).targetId);
  return { first, open, install, send, attach, targets, close };
}

export async function until(check, what, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
  }
  throw Error('timed out waiting for ' + what);
}
