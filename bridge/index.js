import { Panel } from './server.js';
import { format } from './page.js';

// Until Claude is connected (step 3), chat takes plain commands for trying real pages.
const HELP = 'Claude is not connected yet. Commands:\nread\nfill 0-12 some value\nclick 0-12';

const panel = new Panel({
  async chat(text) {
    const [, command, id, value = ''] = text.match(/^(\w+)\s*(\d+-\d+)?\s*([\s\S]*)$/) || [];
    panel.status(true);
    try {
      if (command === 'read') panel.say(format(await panel.snapshot()));
      else if (command === 'click' && id) panel.say(JSON.stringify(await panel.act({ do: 'click', id })));
      else if (command === 'fill' && id) {
        const result = await panel.act({ do: 'fill', id, value });
        if (!result.ok) await panel.act({ do: 'cleanup', id });
        panel.say(JSON.stringify(result));
      } else panel.say(HELP);
    } catch (e) { panel.say(e.message); }
    panel.status(false);
  },
});

panel.server.on('listening', () => console.log('Bridge running. Open the side panel in Chrome.'));
panel.server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? 'Port 8787 is in use. Is the bridge already running?' : e.message);
  process.exit(1);
});
