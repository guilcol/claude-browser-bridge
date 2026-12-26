// Turns a snapshot into the lines Claude reads, and guards the submit button. The page diff and ledger go here too (step 4).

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
