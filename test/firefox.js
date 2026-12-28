// Starts headless Firefox and talks to it over Marionette. No packages needed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { until } from './chrome.js';

const FIREFOX = process.env.FIREFOX || 'C:/Program Files/Mozilla Firefox/firefox.exe';
export const installed = fs.existsSync(FIREFOX);

export async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'job-agent-'));
  fs.writeFileSync(path.join(profile, 'user.js'), 'user_pref("marionette.port", 0);\n');
  const firefox = spawn(FIREFOX, ['--headless', '--no-remote', '--marionette', '--profile', profile, 'about:blank'],
    { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  await new Promise((resolve, reject) => { firefox.once('spawn', resolve); firefox.once('error', reject); });
  const port = await until(() => Number(fs.readFileSync(path.join(profile, 'MarionetteActivePort'), 'utf8')), 'Firefox to start', 30000);
  const socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });

  // Messages are `length:json`. The first one is a greeting.
  const waiting = new Map();
  let lastId = 0, buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', data => {
    buffer = Buffer.concat([buffer, data]);
    for (let colon; (colon = buffer.indexOf(':')) > 0;) {
      const end = colon + 1 + Number(buffer.subarray(0, colon));
      if (buffer.length < end) return;
      const m = JSON.parse(buffer.subarray(colon + 1, end));
      buffer = buffer.subarray(end);
      if (!Array.isArray(m)) continue;
      const [, id, error, result] = m, w = waiting.get(id);
      waiting.delete(id);
      error ? w?.reject(Error(error.message)) : w?.resolve(result);
    }
  });
  const send = (name, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++lastId, { resolve, reject });
    const text = JSON.stringify([0, lastId, name, params]);
    socket.write(`${Buffer.byteLength(text)}:${text}`);
  });

  // Marionette has one current tab, so everything that depends on it takes turns.
  let turn = Promise.resolve();
  const inTurn = work => { const p = turn.then(work); turn = p.catch(() => {}); return p; };
  const script = async (code, args = []) => (await send('WebDriver:ExecuteScript', { script: code, args, sandbox: 'default' })).value;
  const inBrowser = (code, args) => inTurn(async () => {
    await send('Marionette:SetContext', { value: 'chrome' });
    try { return await script(code, args); } finally { await send('Marionette:SetContext', { value: 'content' }); }
  });

  function tabOf(handle) {
    const here = work => inTurn(async () => { await send('WebDriver:SwitchToWindow', { handle, focus: false }); return work(); });
    return {
      navigate: url => here(() => send('WebDriver:Navigate', { url })),
      // The value of the last expression, like in a console.
      evaluate: code => here(() => script('return (0, eval)(arguments[0])', [code])),
      close: () => here(() => send('WebDriver:CloseWindow')),
    };
  }
  await send('WebDriver:NewSession', {});
  const firstHandle = (await send('WebDriver:GetWindowHandle')).value;
  const first = tabOf(firstHandle);
  async function open(url) {
    const { handle } = await inTurn(async () => {
      await send('WebDriver:SwitchToWindow', { handle: firstHandle, focus: false });  // the current tab may be closed
      return send('WebDriver:NewWindow', { type: 'tab', focus: false });
    });
    const tab = tabOf(handle);
    await tab.navigate(url);
    return tab;
  }
  // Installs an extension folder for this run. Returns its origin.
  async function install(folder) {
    const { value: id } = await inTurn(() => send('Addon:Install', { path: folder, temporary: true }));
    return `moz-extension://${await inBrowser('return WebExtensionPolicy.getByID(arguments[0]).mozExtensionHostname', [id])}`;
  }
  async function close() {
    const exited = new Promise(r => firefox.once('exit', r));
    send('Marionette:Quit', { flags: ['eForceQuit'] }).catch(() => {});
    await exited;
    socket.destroy();
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
  return { first, open, install, inBrowser, close };
}
