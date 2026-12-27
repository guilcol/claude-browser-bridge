// Turns a snapshot into the lines Claude reads, compares two snapshots, and formats the page text blocks. The ledger goes here too (step 4).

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

// ---------- text blocks ----------
// The page's text as blocks: { id, kind: heading | text | list | table, text, level?, count? }.
// Claude skims short previews, then reads whole blocks or sections, or searches.

const PREVIEW = 50, MAX_OUTLINE = 150, MAX_SECTION = 6000, MAX_READ = 20000;
const size = n => n < 1000 ? `${n} chars` : `${(n / 1000).toFixed(1)}k chars`;
const flat = s => s.replace(/\s+/g, ' ').trim();

function blockLine(b) {
  if (b.kind === 'heading') return `[${b.id}] ${'#'.repeat(b.level || 2)} ${flat(b.text).slice(0, 150)}`;
  const t = flat(b.text);
  const what = b.kind === 'table' ? `table, ${b.count} rows: ` : b.kind === 'list' ? `list, ${b.count} items: ` : '';
  return `[${b.id}] ${what}${t.length > PREVIEW ? `${t.slice(0, PREVIEW)}… (${size(t.length)})` : t}`;
}

// The blocks under the heading at index i, up to the next heading of the same or a higher level.
function sectionOf(blocks, i) {
  const level = blocks[i].level || 2;
  let end = i + 1;
  while (end < blocks.length && !(blocks[end].kind === 'heading' && (blocks[end].level || 2) <= level)) end++;
  return blocks.slice(i + 1, end);
}
const total = list => list.reduce((n, b) => n + b.text.length, 0);

// One preview line per block. A long page shows only its headings, with how much each section holds.
export function outline(blocks = []) {
  if (!blocks.length) return '(no text)';
  if (blocks.length <= MAX_OUTLINE) return blocks.map(blockLine).join('\n');
  const headings = blocks.map((b, i) => [b, i]).filter(([b]) => b.kind === 'heading');
  if (!headings.length) return `${blocks.slice(0, MAX_OUTLINE).map(blockLine).join('\n')}\nand ${blocks.length - MAX_OUTLINE} more blocks. Use find to search them.`;
  const lines = [`Long page, ${blocks.length} blocks: headings only. read_text a heading for its section, or use find.`];
  const first = blocks.findIndex(b => b.kind === 'heading');
  if (first > 0) lines.push(...blocks.slice(0, Math.min(first, 10)).map(blockLine), ...(first > 10 ? [`(and ${first - 10} more blocks before the first heading)`] : []));
  for (const [b, i] of headings) {
    const section = sectionOf(blocks, i);
    lines.push(`${blockLine(b)} (${section.length} blocks, ${size(total(section))})`);
  }
  return lines.join('\n');
}

// The full text of each block. A heading gives its whole section, or the section's previews if it is long.
export function readBlocks(blocks = [], ids) {
  const parts = [];
  for (const id of ids) {
    const i = blocks.findIndex(b => b.id === id);
    if (i < 0) { parts.push(`[${id}] not found. It may not be text, or the page changed: read_page again`); continue; }
    const b = blocks[i];
    if (b.kind !== 'heading') { parts.push(`[${id}] ${b.text}`); continue; }
    const section = sectionOf(blocks, i);
    if (total(section) <= MAX_SECTION) parts.push([blockLine(b), ...section.map(s => s.kind === 'heading' ? blockLine(s) : `[${s.id}] ${s.text}`)].join('\n'));
    else parts.push([`${blockLine(b)} (long section, previews only: read_text the blocks you need)`, ...section.map(blockLine)].join('\n'));
  }
  const out = parts.join('\n\n');
  return out.length > MAX_READ ? `${out.slice(0, MAX_READ)}\n(cut: read fewer blocks at a time)` : out;
}

// Blocks that contain the text, with a little around each match and the heading they sit under.
// Falls back to blocks that hold all the words, in any order.
export function search(blocks = [], query, max = 20) {
  const q = flat(query).toLowerCase();
  if (!q) return 'Nothing to search for';
  const words = q.split(' ');
  let heading = '';
  const hits = [], loose = [];
  for (const b of blocks) {
    if (b.kind === 'heading') heading = flat(b.text);
    const t = flat(b.text), low = t.toLowerCase();
    const where = heading && b.kind !== 'heading' ? ` in "${heading.slice(0, 60)}"` : '';
    const at = low.indexOf(q);
    if (at >= 0) {
      const from = Math.max(0, at - 60), to = Math.min(t.length, at + q.length + 60);
      hits.push(`[${b.id}]${where} ${from ? '…' : ''}${t.slice(from, to)}${to < t.length ? '…' : ''}`);
    } else if (words.length > 1 && words.every(w => low.includes(w))) loose.push(`[${b.id}]${where} ${t.length > 120 ? `${t.slice(0, 120)}…` : t}`);
  }
  const found = hits.length ? hits : loose;
  if (!found.length) return `No matches for "${query}"`;
  const head = hits.length ? '' : `No exact matches. Blocks with all the words:\n`;
  return head + found.slice(0, max).join('\n') + (found.length > max ? `\nand ${found.length - max} more matches` : '');
}
