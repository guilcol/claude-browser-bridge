// Starts the bridge and runs one Claude session per application.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, query } from '@anthropic-ai/claude-agent-sdk';
import { Knowledge } from './knowledge.js';
import { Log } from './log.js';
import { Panel } from './server.js';
import { createTools } from './tools.js';

const PROMPT = readFileSync(new URL('prompt.md', import.meta.url), 'utf8');
const knowledge = new Knowledge(process.env.KNOWLEDGE_DIR || fileURLToPath(new URL('../knowledge', import.meta.url)));
const logs = new Log(fileURLToPath(new URL('../logs', import.meta.url)));
const log = (kind, text) => {
  let site = '';
  try { site = new URL(panel.app.url).host; } catch {}
  logs.write(kind, text, site);
};

let session = null;

function fatal(message) {
  panel.say(message);
  console.error(message);
  setTimeout(() => process.exit(1), 200);
}

async function startSession() {
  const state = { stopped: false, stops: 0 };
  const tools = createTools(panel, knowledge, state, log);
  const allowedTools = tools.map(t => `mcp__page__${t.name}`);
  const { text, instructions, attachments, unreadable } = await knowledge.load();
  log('start', `${panel.app?.title} (${panel.app?.url})\nknowledge: ${knowledge.files().join(', ') || 'none'}\nattachments: ${attachments.join(', ') || 'none'}`);
  if (unreadable.length) panel.say(`No readable text in ${unreadable.join(', ')}.`);

  const queue = [];
  let wake = () => {};
  async function* messages() {
    while (true) {
      while (queue.length) yield { type: 'user', message: { role: 'user', content: queue.shift() }, parent_tool_use_id: null };
      await new Promise(r => { wake = r; });
    }
  }

  const env = { ...process.env };
  for (const name of Object.keys(env)) if (['ANTHROPIC_API_KEY', 'CLAUDE_CODE_EFFORT_LEVEL'].includes(name.toUpperCase())) delete env[name];  // the second would override the panel's choice

  const claude = query({
    prompt: messages(),
    options: {
      ...panel.settings,  // model and effort
      hooks: { Stop: [{ hooks: [async i => { log('model', `${i.model}, effort ${i.effort?.level}`); return {}; }] }] },
      systemPrompt: [
        PROMPT,
        `# Today\n\n${new Date().toLocaleDateString('sv')}`,
        `# The user's instructions\n\n${instructions || '(none)'}`,
        `# Knowledge files\n\n${text || '(none yet)'}`,
        `# Attachments (upload only, you can't read them)\n\n${attachments.map(a => `- ${a}`).join('\n') || '(none)'}`,
      ].join('\n\n'),
      mcpServers: { page: createSdkMcpServer({ name: 'page', tools, alwaysLoad: true }) },
      strictMcpConfig: true,  // keeps out connectors from the user's claude.ai account
      allowedTools,
      tools: [],
      settingSources: [],
      persistSession: false,
      env,
    },
  });
  let started = null;  // when the turn began, for "Worked for N seconds"
  const me = {
    send(text) { state.stopped = false; started ??= Date.now(); queue.push(text); wake(); },
    stop() { state.stopped = true; state.stops++; return claude.interrupt().catch(() => {}); },
    async set({ model, effort }) { await claude.setModel(model); await claude.applyFlagSettings({ effortLevel: effort }); },
    close() { state.stopped = true; state.stops++; claude.close(); },
  };

  let checking = false;  // one context check at a time
  const checkContext = () => {
    if (checking) return;
    checking = true;
    claude.getContextUsage({ detail: 'summary' })
      .then(u => { if (session === me) panel.context(u.percentage); }, e => log('context', `failed: ${e.message}`))
      .finally(() => { checking = false; });
  };

  (async () => {
    let failed = false;  // an error was already shown this turn
    try {
      for await (const m of claude) {
        if (session !== me) return;
        if (m.type === 'system' && m.subtype === 'init') {
          const extra = m.tools.filter(t => !allowedTools.includes(t));
          if (extra.length) return fatal(`Stopped: Claude has tools it should not have (${extra.join(', ')}).`);
          if (m.apiKeySource !== 'none') return fatal('Stopped: an API key is in use. Log in to Claude Code with your subscription.');
        } else if (m.type === 'assistant') {
          failed ||= !!m.error;
          checkContext();
          if (m.error === 'authentication_failed') panel.say('Log in to Claude Code, then restart the bridge');
          else for (const block of m.message.content) if (block.type === 'text' && block.text.trim()) panel.say(block.text.trim());
        } else if (m.type === 'result') {
          if (m.is_error && !failed && !state.stopped) panel.say(m.errors?.join('\n') || m.result || 'Something went wrong.');
          const n = started == null ? 0 : Math.round((Date.now() - started) / 1000);
          if (n) panel.note(`Worked for ${n} second${n === 1 ? '' : 's'}`);
          started = null;
          log('turn', `ended${state.stopped ? ', stopped' : ''}${m.is_error ? `, ${m.subtype}` : ''}`);
          failed = false;
          panel.status(false, state.stopped || m.is_error ? '' : 'Your turn');
          checkContext();
        }
      }
    } catch (e) {
      if (session === me) panel.say(`Claude stopped: ${e.message}`);
    }
    if (session === me) { session = null; panel.status(false); }
  })();
  return me;
}

const panel = new Panel({
  async chat(text) {
    panel.status(true, 'Thinking');
    try {
      session ??= await startSession();
      const changes = await knowledge.changes();  // made in the Context tab since Claude last heard
      if (changes) log('knowledge', changes);
      session.send(changes ? `${changes}\n\n---\n\n${text}` : text);
    } catch (e) { panel.say(e.message); panel.status(false); }
  },
  stop() { log('stop', 'Stop pressed'); session?.stop(); },
  settings(settings) { session?.set(settings).catch(e => panel.say(`Could not switch: ${e.message}`)); },
  closed() { if (panel.working) { log('stop', 'panel closed'); session?.stop(); } },
  fresh() { session?.close(); session = null; panel.working = false; panel.statusText = ''; panel.context(null); logs.next(); },
  probe: m => logs.probe(m),
  // The Context tab: list, add, delete, instructions. Only the user does these.
  knowledge(m) {
    let error;
    try {
      if (m.type === 'add_knowledge') knowledge.add(m.section, m.name, m.base64);
      else if (m.type === 'delete_knowledge') knowledge.delete(m.section, m.name);
      else if (m.type === 'instructions') knowledge.setInstructions(m.text);
    } catch (e) { error = e.message; }
    panel.knowledge({ ...knowledge.list(), ...(error && { error }) });
  },
  log,
});

panel.server.on('listening', () => console.log('Bridge running. Open the side panel in Chrome or Firefox.'));
panel.server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? 'Port 8787 is in use. Is the bridge already running?' : e.message);
  process.exit(1);
});
