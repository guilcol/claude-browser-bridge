// Turns a snapshot into the lines Claude reads, and compares two snapshots and guards the submit button. The ledger goes here too (step 4).

export function line(item) {
  const parts = [`[${item.id}] ${item.kind} ${JSON.stringify(item.label)}`];
  if (item.section) parts.push(`in ${JSON.stringify(item.section)}`);
  if (item.question) parts.push(`question ${JSON.stringify(item.question)}`);
  if (item.required) parts.push('required');
  if (item.disabled) parts.push('disabled');
  if (item.readonly) parts.push('read-only');
  if (item.selected || item.pressed) parts.push('selected');
  if (item.pressed === false) parts.push('not selected');
  if (item.kind === 'checkbox') parts.push(item.value);
  else if ('value' in item) parts.push(`value ${JSON.stringify(item.value)}`);
  if (item.options) {
    const shown = item.options.slice(0, 60).map((o, i) => item.optionIds ? `[${item.optionIds[i]}] ${o}` : o);
    parts.push(`options: ${shown.join(' | ')}${item.options.length > 60 ? ` | and ${item.options.length - 60} more` : ''}`);
  }
  if (item.shows) parts.push(`shows: ${item.shows.join(' | ') || '(nothing)'}`);
  if (item.middle) parts.push(`middle ${JSON.stringify(item.middle)}`);
  if (item.format) parts.push(`format ${item.format}`);
  if (item.accept) parts.push(`accepts ${item.accept}`);
  if (item.maxLength) parts.push(`max ${item.maxLength} characters`);
  if (item.error) parts.push(`error ${JSON.stringify(item.error)}`);
  return parts.join(', ');
}

export function format(page) {
  const lines = [`${page.title} (${page.url})`, ...page.items.map(line)];
  if (page.login) lines.push('login form present');
  if (page.captcha) lines.push('CAPTCHA present');
  return lines.join('\n');
}

// What changed between two snapshots, or the full page when there is no useful diff.
export function diff(before, after) {
  if (!before || before.url !== after.url || before.title !== after.title) return format(after);
  const old = new Map(before.items.map(i => [i.id, i]));
  const now = new Set(after.items.map(i => i.id));
  const appeared = [], changed = [];
  for (const item of after.items) {
    const was = old.get(item.id);
    if (!was) appeared.push(line(item));
    else if (line(was) !== line(item)) {
      const same = line({ ...was, value: item.value }) === line(item);
      changed.push(same ? `[${item.id}] ${JSON.stringify(was.value)} → ${JSON.stringify(item.value)}` : line(item));
    }
  }
  const disappeared = before.items.filter(i => !now.has(i.id)).map(i => `[${i.id}] ${i.kind} ${JSON.stringify(i.label)}`);
  const count = appeared.length + disappeared.length + changed.length;
  if (count > Math.max(before.items.length, after.items.length) / 2) return format(after);
  const flags = ['login', 'captcha'].filter(f => before[f] !== after[f]).map(f => `${f === 'login' ? 'login form' : 'CAPTCHA'} ${after[f] ? 'present' : 'gone'}`);
  if (!count && !flags.length) return 'Page: no changes';
  const part = (name, list) => list.length ? [`${name}:`, ...list] : [];
  return ['Page changes:', ...part('Appeared', appeared), ...part('Disappeared', disappeared), ...part('Changed', changed), ...flags].join('\n');
}

// Why this click is refused, or '' if it is fine. Only the user submits.
export function refusal(item, page, hasFilled) {
  if (!['button', 'link', 'clickable', 'tab'].includes(item.kind)) return '';
  // "Check all that apply" and "statements that apply to you" are questions, not an Apply button.
  const label = item.label.toLowerCase().replace(/\bthat apply\b|\bapply to (you|me)\b/g, '');
  if (/\b(submit|send|finish)\b|\bcomplete (my |the |your )?application\b/.test(label)) return 'it submits the application';
  if (/\b(apply|start application)\b/.test(label)) return hasFilled ? 'it may submit the application' : '';
  if (!item.submit) return '';
  const step = page.text?.match(/\b(?:step|page)\s+(\d+)\s*(?:of|\/)\s*(\d+)/i);
  if (step) return +step[1] < +step[2] ? '' : 'this is the last step';
  return /\b(next|continue|proceed)\b/.test(label) ? '' : 'it may submit the application';
}
