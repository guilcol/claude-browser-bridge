// Reads and changes the page. Runs in every frame, in the extension's isolated world.
// Entry point: await jobAgent.run({ do: 'snapshot' }). Never decides anything, never submits by itself.
// Element ids here are numbers within one frame. The panel adds the frame number: 12 -> "0-12".
(() => {
  if (globalThis.jobAgent) return;

  const FIELD = 'input:not([type=hidden]),select,textarea,[contenteditable=""],[contenteditable=true],[role=combobox],[role=radio],[role=checkbox]';
  const FIELD_KINDS = ['text', 'date', 'richtext', 'dropdown', 'combobox', 'radio', 'checkbox', 'file'];
  const POPUP_KINDS = ['dialog', 'list', 'option'];
  const SCROLLS = /auto|scroll/;
  const DATE_TYPES = ['date', 'month', 'week', 'time', 'datetime-local'];
  const DATE_HINT = /\b(m{1,4}|d{1,2}|y{2,4})\s*[\/.\-]\s*(m{1,4}|d{1,2}|y{2,4})\b/i;
  const PLACEHOLDER = /^((please )?(select|choose|pick|search|start typing|type to)\b.*|-+.*-*|none selected|0 items selected)$/i;
  const CAPTCHA = /captcha|challenges\.cloudflare\.com|arkoselabs/i;

  const ids = new WeakMap();      // element -> id, kept for as long as the element exists
  const elements = new Map();     // id -> element
  const secrets = new WeakSet();  // password fields, even after "show password"
  const before = new Map();       // id -> state before fill, used by cleanup
  let lastId = 0;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clean = s => (s || '').replace(/[\s\u200b\ufeff]+/g, ' ').trim();
  const norm = s => clean(String(s ?? '')).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const words = s => clean(String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' '));
  const role = el => el.getAttribute('role');

  // ---------- walking the page ----------

  function shadow(el) {
    if (el.openOrClosedShadowRoot !== undefined) return el.openOrClosedShadowRoot;  // Firefox
    try { if (globalThis.chrome?.dom?.openOrClosedShadowRoot && el instanceof HTMLElement) return chrome.dom.openOrClosedShadowRoot(el); } catch {}
    return el.shadowRoot;
  }
  function kids(el) {
    const root = shadow(el);
    if (root) return root.children;
    if (el.localName === 'slot' && el.assignedElements().length) return el.assignedElements();
    return el.children;
  }
  const parent = el => el.assignedSlot || el.parentElement || el.getRootNode().host || null;
  function closest(el, selector) {
    for (let p = el; p; p = parent(p)) if (p.matches(selector)) return p;
    return null;
  }
  function visible(el) {
    if (!el.checkVisibility({ visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width > 1 && r.height > 1) return true;
    return [...el.children].some(c => { const q = c.getBoundingClientRect(); return q.width > 1 && q.height > 1; });
  }

  // ---------- text and labels ----------

  // Text of a node without the contents of any field inside it.
  function textOf(node) {
    const out = [];
    (function walk(n) {
      if (n.nodeType === 3) return void out.push(n.data);
      if (n.nodeType !== 1) return;
      if (n !== node && (n.matches('script,style,noscript,select,textarea,input,[role=listbox],[role=combobox]') || !n.checkVisibility())) return;
      n.childNodes.forEach(walk);
    })(node);
    return clean(out.join(' '));
  }
  const byIds = (el, attr) => (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean)
    .map(id => el.getRootNode().getElementById?.(id)).filter(e => e && e !== el);

  // Text just before the element, for fields with no real label.
  // Climbs as far as needed, but never past an earlier field: that text would be its label, not ours.
  function nearby(el) {
    for (let p = el; p && p !== document.body; p = parent(p)) {
      for (let s = p.previousSibling; s; s = s.previousSibling) {
        if (s.nodeType === 1 && (s.matches(FIELD) || s.querySelector(FIELD))) return '';
        const t = s.nodeType === 3 ? clean(s.data) : s.nodeType === 1 && s.checkVisibility() ? textOf(s) : '';
        if (t) return t.slice(0, 300);
      }
    }
    return '';
  }
  function ownLabel(el) {
    return clean([...(el.labels || [])].map(textOf).join(' ')) ||
      clean(byIds(el, 'aria-labelledby').map(textOf).join(' ')) ||
      clean(el.getAttribute('aria-label'));
  }
  const fallbackLabel = el => clean(el.getAttribute('placeholder') || el.title || el.getAttribute('name'));
  const tidy = label => clean(label.replace(/\s*(\*|✱|\(required\))\s*/gi, ' '));
  const starred = label => /\*|✱|\(required\)/i.test(label);

  function groupLabel(el) {
    const g = parent(el) && closest(parent(el), 'fieldset,[role=group],[role=radiogroup]');
    if (!g) return '';
    const legend = g.localName === 'fieldset' && [...g.children].find(c => c.localName === 'legend');
    return (legend && textOf(legend)) || ownLabel(g);
  }
  function optionLabel(el) {
    if (ownLabel(el)) return ownLabel(el);
    if (el.localName !== 'input' && textOf(el)) return textOf(el);
    for (let s = el.nextSibling; s; s = s.nextSibling) {
      const t = s.nodeType === 3 ? clean(s.data) : s.nodeType === 1 && !s.matches(FIELD) ? textOf(s) : '';
      if (t) return t;
    }
    return clean(el.value);
  }

  function errorOf(el) {
    const invalid = el.getAttribute('aria-invalid') === 'true';
    const named = byIds(el, 'aria-errormessage').concat(invalid ? byIds(el, 'aria-describedby') : []);
    const text = clean(named.filter(e => e.checkVisibility()).map(textOf).join(' '));
    if (text) return text.slice(0, 200);
    for (let p = parent(el), i = 0; p && i < 4 && p.querySelectorAll(FIELD).length <= 1; p = parent(p), i++) {
      const e = [...p.querySelectorAll('[role=alert],[class*=error i]')].find(x => !x.contains(el) && x.checkVisibility() && textOf(x));
      if (e) return textOf(e).slice(0, 200);
    }
    return invalid ? 'invalid' : '';
  }

  // ---------- what each element is ----------

  function kindOf(el) {
    const tag = el.localName, r = role(el);
    if (tag === 'select') return 'dropdown';
    if (tag === 'textarea') return 'text';
    if (tag === 'input') {
      const type = el.type;
      if (type === 'hidden') return null;
      if (type === 'password' || /password/i.test(el.autocomplete)) secrets.add(el);
      if (secrets.has(el)) return 'password';
      if (['submit', 'button', 'image', 'reset'].includes(type)) return 'button';
      if (['file', 'radio', 'checkbox'].includes(type)) return type;
      if (DATE_TYPES.includes(type)) return 'date';
      if (r === 'combobox' || el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('aria-autocomplete') === 'list' || closest(el, '[role=combobox]')) return 'combobox';
      if (DATE_HINT.test(el.placeholder)) return 'date';
      return 'text';
    }
    if (r === 'combobox') return el.querySelector('input:not([type=hidden])') ? null : 'combobox';
    if (r === 'radio') return 'radio';
    if (r === 'checkbox' || r === 'switch') return 'checkbox';
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'richtext';
    if (['option', 'menuitem', 'menuitemradio', 'treeitem', 'gridcell'].includes(r)) return 'option';
    if (tag === 'button' || r === 'button') return el.getAttribute('aria-haspopup') === 'listbox' ? 'combobox' : 'button';
    if (r === 'dialog' || r === 'alertdialog' || (tag === 'dialog' && el.open)) return 'dialog';
    if (r === 'listbox') return 'list';
    if (r === 'tab') return 'tab';
    if ((tag === 'a' && el.href) || r === 'link') return 'link';
    if (['label', 'option', 'body', 'html', 'iframe'].includes(tag)) return null;
    if (scrolls(el)) return 'scroller';
    const pointer = getComputedStyle(el).cursor === 'pointer' && (!parent(el) || getComputedStyle(parent(el)).cursor !== 'pointer');
    if ((el.hasAttribute('onclick') || el.tabIndex >= 0 && el.hasAttribute('tabindex') || pointer) && !el.querySelector(FIELD + ',button,a[href]')) return 'clickable';
    return null;
  }

  // Hidden native inputs are common behind styled ones. They count when the user can see something for them.
  function shown(el, kind) {
    if (el.closest('[inert]')) return false;
    if (el.localName === 'input' && ['radio', 'checkbox'].includes(kind)) {
      if (el.getAttribute('aria-hidden') === 'true') return false;
      return visible(el) || [...(el.labels || [])].some(visible);
    }
    if (kind === 'file') {
      let p = el;
      while (p && !visible(p)) p = parent(p);
      return !!p && p !== document.body && p !== document.documentElement;
    }
    if (!visible(el)) return false;
    if (kind === 'text' && (el.getAttribute('aria-hidden') === 'true' || getComputedStyle(el).opacity === '0')) return false;
    return true;
  }

  // A box with its own vertical scrollbar, such as a scroll wheel picker or a long list without ARIA.
  const scrolls = el => el.scrollHeight > el.clientHeight + 4 && SCROLLS.test(getComputedStyle(el).overflowY);

  // Text of the children the box shows now, and of the one in its middle.
  function inView(box) {
    const b = box.getBoundingClientRect(), mid = b.top + b.height / 2;
    const shows = [];
    let middle = '';
    for (const c of box.children) {
      const r = c.getBoundingClientRect(), t = textOf(c);
      if (!t || r.bottom <= b.top + 1 || r.top >= b.bottom - 1) continue;
      shows.push(t.slice(0, 60));
      if (r.top <= mid && r.bottom > mid) middle = t.slice(0, 60);
    }
    return { shows: shows.slice(0, 20), middle };
  }

  const isOn = el => el.localName === 'input' ? el.checked : el.getAttribute('aria-checked') === 'true';

  function comboValue(el) {
    const real = t => PLACEHOLDER.test(t) ? '' : t;
    if (el.localName !== 'input') {
      const t = clean(el.innerText);
      return t === clean(el.getAttribute('aria-placeholder')) ? '' : real(t);
    }
    if (el.value) return clean(el.value);
    // Libraries often show the picked option in an element next to an empty input.
    for (let p = parent(el), i = 0; p && i < 4; p = parent(p), i++) {
      if (p.querySelectorAll(FIELD).length > 1 || p.querySelector('label,[role=alert],[role=listbox],[class*=error i]') || p.localName === 'label') return '';
      const t = textOf(p);
      if (t && norm(t).replaceAll(norm(ownLabel(el)) || ' ', '') === '') return '';  // a floating label, not a value
      if (t) return p.querySelector('[class*=placeholder i]') ? '' : real(t);
    }
    return '';
  }
  function valueOf(el, kind, group) {
    if (kind === 'radio') { const on = group.find(isOn); return on ? tidy(optionLabel(on)) : ''; }
    if (kind === 'checkbox') return el.indeterminate ? 'mixed' : isOn(el) ? 'checked' : 'unchecked';
    if (kind === 'dropdown') return [...el.selectedOptions].filter(o => o.value !== '' && !PLACEHOLDER.test(clean(o.text))).map(o => clean(o.text)).join(', ');
    if (kind === 'file') return [...el.files].map(f => f.name).join(', ');
    if (kind === 'richtext') return el.innerText.trim();
    if (kind === 'combobox') return comboValue(el);
    return el.value ?? '';
  }

  function radioGroup(el) {
    if (el.localName === 'input') {
      if (!el.name) return [el];
      return [...el.getRootNode().querySelectorAll('input[type=radio]')].filter(r => r.name === el.name && r.form === el.form);
    }
    const g = closest(el, '[role=radiogroup]');
    return g ? [...g.querySelectorAll('[role=radio]')] : [el];
  }
  function radioLabel(group) {
    const named = groupLabel(group[0]);
    if (named) return named;
    let child = group[0], p = parent(child);
    while (p && group.length > 1 && !group.every(r => p.contains(r))) { child = p; p = parent(p); }
    return nearby(group.length > 1 ? child : closest(child, 'label') || child) || clean(group[0].name);
  }

  // The question over a set of toggle buttons: all the text between them and the field before.
  function textAbove(el) {
    for (let p = el, i = 0; p && i < 3; p = parent(p), i++) {
      const texts = [];
      let s = p.previousElementSibling;
      for (; s && !s.matches(FIELD + ',[aria-pressed]') && !s.querySelector(FIELD + ',[aria-pressed]'); s = s.previousElementSibling) {
        if (s.checkVisibility()) texts.unshift(textOf(s));
      }
      const text = clean(texts.join(' '));
      if (text || s) return text;
    }
    return '';
  }

  function idOf(el) {
    if (!ids.has(el)) ids.set(el, ++lastId);
    elements.set(ids.get(el), el);
    return ids.get(el);
  }

  // ---------- snapshot ----------

  function describe(el, kind, heading) {
    const group = kind === 'radio' ? radioGroup(el) : null;
    let raw;
    if (kind === 'radio') raw = radioLabel(group);
    else if (kind === 'checkbox') raw = optionLabel(el);
    else if (FIELD_KINDS.includes(kind)) raw = ownLabel(el) || nearby(el) || fallbackLabel(el);
    else if (kind === 'scroller') raw = ownLabel(el) || nearby(el);
    else if (kind === 'dialog' || kind === 'list') raw = ownLabel(el) || clean(el.querySelector('h1,h2,h3,[role=heading]')?.textContent);
    else raw = clean(el.getAttribute('aria-label')) || clean(el.innerText) || (el.localName === 'input' ? el.value || el.alt : '') || ownLabel(el) || clean(el.title || el.querySelector('title,img[alt]')?.textContent || el.querySelector('img')?.alt);
    raw = clean(raw).slice(0, 300);

    const item = { id: idOf(el), kind, label: FIELD_KINDS.includes(kind) ? tidy(raw) : raw };
    const section = tidy((kind !== 'radio' && groupLabel(el)) || heading);
    if (section && section !== item.label) item.section = section.slice(0, 200);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;

    if (FIELD_KINDS.includes(kind)) {
      item.value = valueOf(el, kind, group);
      const name = el.getAttribute('name') || el.id;
      if (name) item.name = name;
      if (el.required || el.getAttribute('aria-required') === 'true' || starred(raw) ||
        (group && closest(el, '[role=radiogroup]')?.getAttribute('aria-required') === 'true')) item.required = true;
      if (el.readOnly) item.readonly = true;
      const error = errorOf(el);
      if (error) item.error = error;
      if (kind === 'dropdown') item.options = [...el.options].filter(o => !o.disabled && o.value !== '').map(o => clean(o.text));
      if (group) item.options = group.map(r => tidy(optionLabel(r)));
      if (group) item.optionIds = group.map(idOf);
      if (kind === 'date') item.format = DATE_TYPES.includes(el.type) ? el.type : el.placeholder;
      if (kind === 'file' && el.accept) item.accept = el.accept;
      if (el.maxLength > 0) item.maxLength = el.maxLength;
    } else if (kind === 'scroller') {
      const { shows, middle } = inView(el);
      item.shows = shows;
      if (middle) item.middle = middle;
    } else {
      if (kind === 'button' && ['submit', 'image'].includes(el.type) && el.form) item.submit = true;
      if (kind === 'option' && el.getAttribute('aria-selected') === 'true') item.selected = true;
      // Toggle buttons, such as Yes and No: without the question they all look alike.
      if (kind === 'button' && el.hasAttribute('aria-pressed')) {
        item.pressed = el.getAttribute('aria-pressed') === 'true';
        const box = parent(el);
        const question = clean(ownLabel(box) || textAbove(box) || groupLabel(el)).slice(0, 300);
        if (question) item.question = tidy(question);
        if (starred(question)) item.required = true;
      }
    }
    return item;
  }

  function collect() {
    for (const [id, el] of elements) if (!el.isConnected) elements.delete(id);
    const page = { items: [], login: false, captcha: false };
    const seenRadios = new Set();
    let heading = '';
    if (innerWidth < 2 || innerHeight < 2 || !document.body) return page;
    if (window !== top && CAPTCHA.test(location.href)) return page;

    (function walk(el) {
      if (['script', 'style', 'noscript', 'template', 'svg', 'head'].includes(el.localName)) return;
      if (/^h[1-6]$/.test(el.localName) || role(el) === 'heading') { if (visible(el)) heading = textOf(el) || heading; }
      if (el.localName === 'iframe') {
        // Many pages carry an invisible CAPTCHA, so only a frame the user can see counts.
        const r = el.getBoundingClientRect();
        if (CAPTCHA.test(el.src) && visible(el) && r.height > 65 && r.bottom + scrollY > 0 && r.right + scrollX > 0) page.captcha = true;
        return;
      }
      const kind = kindOf(el);
      let leaf = false;
      if (kind === 'password') { if (visible(el)) page.login = true; }
      else if (kind && !seenRadios.has(el) && shown(el, kind)) {
        const item = describe(el, kind, heading);
        if (kind === 'radio') radioGroup(el).forEach(r => seenRadios.add(r));
        if (kind !== 'clickable' || item.label) page.items.push(item);
        leaf = !['dialog', 'list', 'scroller'].includes(kind);
      } else if (seenRadios.has(el)) leaf = true;
      if (leaf && !['option', 'clickable', 'link'].includes(kind)) return;
      for (const c of kids(el)) walk(c);
    })(document.body);
    return page;
  }

  function pageText() {
    const parts = [document.body?.innerText || ''];
    (function walk(el) {
      const root = shadow(el);
      if (root) for (const c of root.children) if (!['style', 'script'].includes(c.localName) && c.innerText) parts.push(c.innerText);
      for (const c of root ? [...root.children, ...el.children] : el.children) walk(c);
    })(document.documentElement);
    return parts.join('\n').replace(/\n\s*\n+/g, '\n\n').trim();
  }

  // ---------- text blocks ----------

  // The page's readable text as blocks in reading order: headings, paragraphs, lists, tables.
  // Each has an id, so Claude can skim previews and read only the blocks it needs. Fields are not text.
  const BLOCK_SKIP = 'script,style,noscript,template,svg,head,iframe,nav,footer,[role=navigation],[aria-hidden=true],label,button,select,textarea,input,[role=listbox],[role=combobox],[role=button]';
  const TEXT_TAGS = ['p', 'pre', 'blockquote', 'dd', 'dt', 'figcaption', 'caption', 'summary', 'address'];
  const HAS_BLOCKS = 'h1,h2,h3,h4,h5,h6,[role=heading],p,table,ul,ol,pre,blockquote,dl';
  const MAX_BLOCK = 20000, MAX_ROWS = 200;

  function textBlocks() {
    const out = [];
    const push = (el, kind, text, extra) => { text = text.trim().slice(0, MAX_BLOCK); if (text) out.push({ id: idOf(el), kind, text, ...extra }); };
    const cells = row => [...row.children].filter(c => c.matches('td,th,[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]')).map(textOf);
    if (!document.body || innerWidth < 2 || innerHeight < 2) return out;
    (function walk(el) {
      if (el.matches(BLOCK_SKIP)) return;
      if (!el.checkVisibility() && getComputedStyle(el).display !== 'contents') return;
      const tag = el.localName, r = role(el);
      if (/^h[1-6]$/.test(tag) || r === 'heading') return push(el, 'heading', textOf(el), { level: tag[0] === 'h' && tag.length === 2 ? +tag[1] : +el.getAttribute('aria-level') || 2 });
      if (tag === 'table' || r === 'table' || r === 'grid') {
        const rows = [...el.querySelectorAll('tr,[role=row]')].map(cells).filter(c => c.some(Boolean));
        return push(el, 'table', rows.slice(0, MAX_ROWS).map(c => `| ${c.join(' | ')} |`).join('\n'), { count: rows.length });
      }
      if (tag === 'ul' || tag === 'ol' || r === 'list') {
        const items = [...el.children].filter(c => c.localName === 'li' || role(c) === 'listitem').map(textOf).filter(Boolean);
        return push(el, 'list', items.map(i => `- ${i}`).join('\n'), { count: items.length });
      }
      if (TEXT_TAGS.includes(tag)) return push(el, 'text', textOf(el));
      // Any other element with its own text is a paragraph, unless it holds real blocks too: then only its loose text is.
      const loose = [...(shadow(el) ? [] : el.childNodes)].filter(n => n.nodeType === 3 && n.data.trim());
      if (loose.length && !el.querySelector(HAS_BLOCKS)) return push(el, 'text', textOf(el));
      if (loose.length) push(el, 'text', clean(loose.map(n => n.data).join(' ')));
      for (const c of kids(el)) walk(c);
    })(document.body);
    return out;
  }

  const snapshot = ({ text, blocks } = {}) => {
    const page = { url: location.href, title: document.title, ...collect() };
    if (text && !page.captcha) page.text = pageText();
    if (blocks && !page.captcha) page.blocks = textBlocks();
    return page;
  };

  // ---------- comparing values ----------

  const pad = n => String(n).padStart(2, '0');
  function iso(value) {
    const s = clean(String(value));
    const m = s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/);
    if (m) return m[1] + '-' + pad(m[2]) + (m[3] ? '-' + pad(m[3]) : '');
    if (!/[a-z]{3}/i.test(s) || !/\d{4}/.test(s)) return '';  // 03/04/2026 is ambiguous
    const d = new Date(s);
    return isNaN(d) ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function formatDate(day, pattern) {
    const [y, m, d] = day.split('-');
    if (!d && /d/i.test(pattern)) return '';
    const month = new Date(2000, m - 1, 1).toLocaleString('en', { month: 'long' });
    return pattern.match(/[mdy].*[mdy]/i)[0].replace(/y+|m+|d+/gi, t => {
      if (/y/i.test(t)) return t.length > 2 ? y : y.slice(2);
      if (/d/i.test(t)) return t.length > 1 ? d : String(+d);
      return t.length > 3 ? month : t.length === 3 ? month.slice(0, 3) : t.length === 2 ? m : String(+m);
    });
  }
  // The value as this date field wants it, or '' if we can't tell.
  function dateFor(el, value) {
    const day = iso(value);
    if (['time', 'week', 'datetime-local'].includes(el.type)) return String(value);
    if (el.type === 'date') return day.length === 10 ? day : '';
    if (el.type === 'month') return day.slice(0, 7);
    return day && DATE_HINT.test(el.placeholder) ? formatDate(day, el.placeholder) : String(value);
  }

  const WRITTEN_DATE = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(st|nd|rd|th)?,? \d{4}$/i;
  // A whole date, ISO or written out, as YYYY-MM-DD. '' for anything else.
  function fullDate(value) {
    const s = clean(String(value));
    if (/^\d{4}-\d\d-\d\d$/.test(s)) return s;
    return WRITTEN_DATE.test(s) ? iso(s.replace(/(\d)(st|nd|rd|th)/i, '$1')) : '';
  }

  // Many date pickers show no format and drop anything they can't read, so there are a few to try.
  function dateTries(el, kind, value) {
    const day = fullDate(value);
    if (kind !== 'text' || el.localName !== 'input' || !day) return [];
    return [formatDate(day, 'mm/dd/yyyy'), formatDate(day, 'mmmm d, yyyy'), value].filter(t => !(el.maxLength > 0 && t.length > el.maxLength));
  }

  const wantsOn = (value, label) => {
    if (typeof value === 'boolean') return value;
    const v = norm(value);
    if (['true', 'yes', 'checked', 'on', '1'].includes(v)) return true;
    if (['false', 'no', 'unchecked', 'off', '0', ''].includes(v)) return false;
    return v === norm(label) ? true : null;
  };
  const startsWord = (a, b) => !!a && !!b && ((a + ' ').startsWith(b + ' ') || (b + ' ').startsWith(a + ' '));

  function matches(item, el, value) {
    const now = item.value, want = String(value ?? '');
    if (item.kind === 'checkbox') return wantsOn(value, item.label) === (now === 'checked');
    if (!clean(want)) return !clean(now);
    if (!clean(now)) return false;
    if (clean(now) === clean(want)) return true;
    if (norm(now) && norm(now) === norm(want)) return true;
    if (item.kind === 'date') {
      const f = dateFor(el, value);
      return !!f && norm(f) === norm(now) || !!iso(want) && iso(want) === iso(now);
    }
    if (['dropdown', 'combobox', 'radio'].includes(item.kind)) return startsWord(words(now), words(want));
    if (item.kind === 'text') {
      const dates = dateTries(el, 'text', want);
      if (dates.length) return dates.some(d => norm(d) === norm(now)) || iso(now) === fullDate(want);
      const number = s => /^[^\p{L}]*$/u.test(s) ? s.replace(/\.0+$/, '').replace(/\D/g, '') : '';
      const a = number(now), b = number(want);
      if (a && a === b) return true;
      // Phone fields may add or drop a country code.
      return el.type === 'tel' && Math.min(a.length, b.length) >= 8 && (a.endsWith(b) || b.endsWith(a));
    }
    return false;
  }

  // Index of the one option that fits, or -1.
  function pick(labels, value) {
    const tests = [l => clean(l).toLowerCase() === clean(String(value)).toLowerCase(), l => !!norm(l) && norm(l) === norm(value), l => startsWord(words(l), words(value))];
    for (const test of tests) {
      const hits = labels.map((l, i) => test(l) ? i : -1).filter(i => i >= 0);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return new Set(hits.map(i => norm(labels[i]))).size === 1 ? hits[0] : -1;
    }
    return -1;
  }

  // ---------- events ----------

  const fire = (el, Type, name, init = {}) => el.dispatchEvent(new Type(name, { bubbles: true, cancelable: true, composed: true, view: window, ...init }));

  // Chrome sends no focus events while the side panel has the focus, so send them ourselves.
  function focusEvents(el, act, name, bubbling) {
    let real = false;
    const seen = () => { real = true; };
    el.addEventListener(name, seen, { once: true });
    act();
    el.removeEventListener(name, seen);
    if (real) return;
    el.dispatchEvent(new FocusEvent(name, { composed: true }));
    el.dispatchEvent(new FocusEvent(bubbling, { bubbles: true, composed: true }));
  }
  const focus = el => { if (el.getRootNode().activeElement !== el) focusEvents(el, () => el.focus({ preventScroll: true }), 'focus', 'focusin'); };
  const blur = el => focusEvents(el, () => el.blur(), 'blur', 'focusout');

  function press(el, key) {
    const codes = { Enter: 13, Escape: 27, Tab: 9, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Backspace: 8, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32 };
    const char = key.length === 1;
    const keyCode = codes[key] || (char ? key.toUpperCase().charCodeAt(0) : 0);
    const code = key === ' ' ? 'Space' : /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : /^\d$/.test(key) ? 'Digit' + key : char ? '' : key;
    const init = { key, code, keyCode, which: keyCode };
    const go = fire(el, KeyboardEvent, 'keydown', init);
    if (go && (char || key === 'Enter')) fire(el, KeyboardEvent, 'keypress', { ...init, charCode: char ? key.charCodeAt(0) : 13 });
    return { go, up: () => fire(el, KeyboardEvent, 'keyup', init) };
  }

  function mouse(el) {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const at = { clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0, detail: 1 };
    const pointer = { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    fire(el, PointerEvent, 'pointerover', pointer);
    fire(el, PointerEvent, 'pointerenter', { ...pointer, bubbles: false });
    fire(el, MouseEvent, 'mouseover', at);
    fire(el, MouseEvent, 'mouseenter', { ...at, bubbles: false });
    fire(el, PointerEvent, 'pointermove', pointer);
    fire(el, MouseEvent, 'mousemove', at);
    fire(el, PointerEvent, 'pointerdown', { ...pointer, buttons: 1 });
    if (fire(el, MouseEvent, 'mousedown', { ...at, buttons: 1 })) {
      const target = closest(el, 'input,select,textarea,button,a[href],[tabindex],[contenteditable=true]');
      const active = document.activeElement;
      if (target) focus(target);
      else if (active && active !== document.body) blur(active);
    }
    fire(el, PointerEvent, 'pointerup', pointer);
    fire(el, MouseEvent, 'mouseup', at);
    fire(el, MouseEvent, 'click', at);
  }

  // ---------- setting values ----------

  // The prototype setter, so frameworks that watch the value property notice the change.
  function setRaw(el, value) {
    const proto = el.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
  }
  function setRich(el, value) {
    focus(el);
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    if (!document.execCommand(value ? 'insertText' : 'delete', false, value)) {
      el.textContent = value;
      fire(el, InputEvent, 'input', { inputType: 'insertText', data: value });
    }
  }
  function setText(el, value) {
    if (el.isContentEditable) setRich(el, value);
    else { focus(el); setRaw(el, value); fire(el, Event, 'change'); }
    blur(el);
  }

  async function typeText(el, text) {
    focus(el);
    if (el.isContentEditable) return setRich(el, text);
    if (el.value) { el.select?.(); if (!document.execCommand('delete')) setRaw(el, ''); }
    for (const key of text) {
      const { go, up } = press(el, key);
      if (go) {
        const old = el.value;
        document.execCommand('insertText', false, key);
        if (el.value === old && !(el.maxLength > 0 && old.length >= el.maxLength)) setRaw(el, old + key);
      }
      up();
      await sleep(15);
    }
  }

  // ---------- popups ----------

  const newItems = known => collect().items.filter(i => !known.has(i.id));
  const openPopups = known => newItems(known).filter(i => POPUP_KINDS.includes(i.kind));

  async function closePopups(el, known) {
    const open = () => openPopups(known).length > 0;
    if (!open()) return;
    blur(el); await sleep(150);
    if (!open() || !el.isConnected) return;
    if (el.localName !== 'input') { mouse(el); await sleep(150); if (!open()) return; }
    press(el, 'Escape').up(); await sleep(150);
    if (open()) { fire(document.body, PointerEvent, 'pointerdown'); fire(document.body, MouseEvent, 'mousedown'); fire(document.body, MouseEvent, 'mouseup'); await sleep(150); }
  }

  // Options on offer: those in the field's own list, else whatever appeared since it opened.
  function offered(el, known) {
    const lists = byIds(el, 'aria-controls').concat(byIds(el, 'aria-owns'));
    const all = collect().items.filter(i => !i.disabled && ['option', 'clickable', 'button'].includes(i.kind) && !i.submit);
    const own = all.filter(i => i.kind === 'option' && lists.some(l => l.contains(elements.get(i.id))));
    if (own.length) return own;
    const fresh = all.filter(i => !known.has(i.id));
    const options = fresh.filter(i => i.kind === 'option');
    return options.length ? options : fresh.filter(i => i.kind === 'clickable');
  }
  async function waitForOption(el, known, value, ms) {
    let list = [];
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      list = offered(el, known);
      const i = pick(list.map(o => o.label), value);
      if (i >= 0) return { hit: elements.get(list[i].id), list };
    }
    return { list };
  }
  // A dropdown that opened since `known` but shows no options yet, because the site is still loading them.
  const stillLoading = (el, known, wasOpen) => !offered(el, known).length && collect().items.some(i =>
    i.kind === 'list' && !known.has(i.id) || i.kind === 'combobox' && !wasOpen.has(i.id) && isOpen(i));
  const isOpen = i => elements.get(i.id).getAttribute('aria-expanded') === 'true';

  async function pickFromPopup(el, known, value) {
    const input = el.localName === 'input';
    mouse(el);
    let { hit, list } = await waitForOption(el, known, value, 800);
    if (!hit && stillLoading(el, known, new Set())) ({ hit, list } = await waitForOption(el, known, value, 2000));
    const all = list;
    if (!hit && input && !el.readOnly) {
      focus(el);
      setRaw(el, String(value));
      ({ hit, list } = await waitForOption(el, known, value, 2500));
    }
    if (hit) { mouse(hit); return ''; }
    if (!list.length) list = all;
    if (list.length) return 'no single option matches. Options: ' + list.slice(0, 30).map(o => o.label).join(' | ');
    // Typed text counts only when the field has no list of choices at all.
    const hasList = byIds(el, 'aria-controls').concat(byIds(el, 'aria-owns')).some(l => l.matches('[role=listbox]'));
    if (input && !el.readOnly && !hasList) { fire(el, Event, 'change'); blur(el); return ''; }  // free text with no suggestions
    if (hasList) return 'no option picked, typing is not enough';
    return 'no options appeared';
  }

  // ---------- actions ----------

  function find(id) {
    const el = elements.get(id);
    if (!el || !el.isConnected) throw Error('element is gone');
    const kind = kindOf(el);
    if (kind === 'password') throw Error('password fields are off limits');
    return { el, kind };
  }
  const read = (el, kind) => describe(el, kind, '');

  async function fill({ id, value }) {
    const { el, kind } = find(id);
    if (!FIELD_KINDS.includes(kind)) throw Error('not a field');
    if (kind === 'file') throw Error('use upload for files');
    const item = read(el, kind);
    before.set(id, { value: item.value, known: new Set(collect().items.map(i => i.id)) });
    if (item.disabled) throw Error('field is disabled');
    if (matches(item, el, value)) return { ok: true, shown: item.value };

    const { known } = before.get(id);
    let reason = '', typedDate = false;
    if (kind === 'text' || kind === 'date' || kind === 'richtext') {
      const text = kind === 'date' && value ? dateFor(el, value) : String(value ?? '');
      if (el.readOnly) reason = 'read-only, needs its popup';
      else if (el.maxLength > 0 && text.length > el.maxLength) reason = `too long, the limit is ${el.maxLength} characters`;
      else if (kind === 'date' && value && !text) reason = 'date not understood, use YYYY-MM-DD';
      else {
        const tries = dateTries(el, kind, text);
        if (!tries.length) setText(el, text);
        for (const t of tries) {
          setText(el, t);
          await settle();
          if (!el.isConnected || matches(read(el, kind), el, value)) break;
        }
        typedDate = tries.length > 0;
      }
    } else if (kind === 'dropdown') {
      const options = [...el.options], i = value ? pick(options.map(o => o.text), value) : options.findIndex(o => o.value === '');
      if (i < 0 || options[i].disabled) reason = 'no single option matches';
      else {
        focus(el);
        if (el.multiple) options[i].selected = true; else el.selectedIndex = i;
        fire(el, Event, 'input'); fire(el, Event, 'change'); blur(el);
      }
    } else if (kind === 'radio') {
      const i = pick(item.options, value), target = i >= 0 && elements.get(item.optionIds[i]);
      if (!target) reason = 'no single option matches';
      else await toggle(target, true);
    } else if (kind === 'checkbox') {
      const on = wantsOn(value, item.label);
      if (on === null) reason = 'value must be checked or unchecked';
      else await toggle(el, on);
    } else reason = value ? await pickFromPopup(el, known, value) : 'cannot be cleared the simple way';

    await settle();
    if (!reason && el.isConnected && (typedDate || ['date', 'combobox'].includes(kind))) { await closePopups(el, known); await settle(); }
    return check({ id, value }, reason);
  }

  async function toggle(el, on) {
    if (isOn(el) === on) return;
    if (visible(el)) mouse(el); else el.click();
    await sleep(50);
    const label = el.labels?.[0];
    if (el.isConnected && isOn(el) !== on && label) { label.click(); await sleep(50); }
  }

  function check({ id, value }, reason = '') {
    const { el, kind } = find(id);
    const item = read(el, kind);
    if (!FIELD_KINDS.includes(kind)) item.value = item.label;  // a dropdown without ARIA shows its value as text
    if (!reason && !matches(item, el, value)) reason = 'the page shows a different value';
    return { ok: !reason, shown: item.value, ...(reason && { reason }), ...(item.error && { error: item.error }) };
  }

  // Undo a failed fill: close what it opened, put the old value back.
  async function cleanup({ id }) {
    const old = before.get(id);
    if (!old) return { ok: true };
    before.delete(id);
    const { el, kind } = find(id);
    await closePopups(el, old.known);
    const now = read(el, kind);
    if (now.value !== old.value) {
      if (['text', 'date', 'richtext'].includes(kind)) { if (!el.readOnly) setText(el, old.value); }
      else if (kind === 'combobox') { if (el.localName === 'input' && el.value) setText(el, old.value); }
      else if (kind === 'checkbox') await toggle(el, old.value === 'checked');
      else if (kind === 'dropdown') { el.selectedIndex = Math.max(0, [...el.options].findIndex(o => clean(o.text) === old.value)); fire(el, Event, 'input'); fire(el, Event, 'change'); }
      else if (kind === 'radio' && old.value) await toggle(elements.get(now.optionIds[now.options.indexOf(old.value)]), true);
      await settle();
    }
    const shownNow = read(el, kind).value;
    return { ok: shownNow === old.value, shown: shownNow };
  }

  async function click({ id }) {
    const { el, kind } = find(id);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw Error('element is disabled');
    if (kind === 'file') throw Error('use upload for files');
    const items = collect().items, known = new Set(items.map(i => i.id));
    const wasOpen = new Set(items.filter(i => i.kind === 'combobox' && isOpen(i)).map(i => i.id));
    if (visible(el)) mouse(el); else el.click();
    await settle();
    for (const end = Date.now() + 5000; Date.now() < end && stillLoading(el, known, wasOpen);) await sleep(100);
    return { ok: true };
  }
  async function type({ id, text }) {
    const { el } = find(id);
    if (!('value' in el && el.matches('input,textarea')) && !el.isContentEditable) throw Error('cannot type here');
    if (el.readOnly || el.disabled) throw Error('field is read-only or disabled');
    await typeText(el, String(text));
    await settle();
    return { ok: true, shown: el.value ?? el.innerText };
  }
  async function pressKey({ id, key }) {
    const { el } = find(id);
    focus(el);
    press(el, key).up();
    if (key === 'Tab') blur(el);
    await settle();
    return { ok: true };
  }
  // `to`: text of a child of the box to bring to its middle. Scroll wheel pickers take that one as the value.
  async function scroll({ id, up, to }) {
    let el = id ? find(id).el : null;
    while (el && !scrolls(el)) el = parent(el);
    el ||= document.scrollingElement;
    const top = el.scrollTop;
    if (to != null) {
      if (el === document.scrollingElement) throw Error('to needs a scrolling box');
      const children = [...el.children].filter(c => textOf(c));
      const i = pick(children.map(textOf), to);
      if (i < 0) return { ok: false, reason: 'no single item matches. Items: ' + children.slice(0, 30).map(textOf).join(' | ') };
      const b = el.getBoundingClientRect(), r = children[i].getBoundingClientRect();
      el.scrollBy({ top: r.top + r.height / 2 - (b.top + b.height / 2), behavior: 'instant' });
    } else el.scrollBy({ top: el.clientHeight * 0.8 * (up ? -1 : 1), behavior: 'instant' });
    await settle();
    return { ok: true, moved: el.scrollTop !== top, ...(to != null && { middle: inView(el).middle }) };
  }

  // files: [{ name, type, base64 }]
  async function upload({ id, files }) {
    const { el, kind } = find(id);
    if (kind !== 'file') throw Error('not a file field');
    const data = new DataTransfer();
    for (const f of files) data.items.add(new File([Uint8Array.from(atob(f.base64), c => c.charCodeAt(0))], f.name, { type: f.type || '' }));
    const box = parent(el);
    el.files = data.files;
    fire(el, Event, 'input'); fire(el, Event, 'change');
    await settle({ quiet: 1500, max: 15000 });  // sites read the resume and fill fields from it
    // Some sites take the file, then clear or replace the input and just show its name.
    const names = files.map(f => f.name);
    const has = el.isConnected && names.every((n, i) => el.files[i]?.name === n);
    const near = box?.isConnected ? box : document.body;
    if (has || names.every(n => near.innerText.includes(n) || document.body.innerText.includes(n))) return { ok: true, shown: names.join(', ') };
    return { ok: false, shown: '', reason: 'the page did not keep the file' };
  }

  // Wait until the page has been quiet for a moment.
  function settle({ quiet = 300, max = 5000 } = {}) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); clearTimeout(limit); observer.disconnect(); resolve({ ok: true }); };
      let timer = setTimeout(done, quiet);
      const limit = setTimeout(done, max);
      const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, quiet); });
      // No style changes: animations would never let it finish.
      const options = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'disabled', 'value', 'aria-expanded', 'aria-hidden', 'aria-invalid', 'aria-busy'] };
      (function watch(root) {
        observer.observe(root, options);
        for (const el of root.querySelectorAll('*')) { const s = shadow(el); if (s) watch(s); }
      })(document);
    });
  }

  // ---------- screenshot ----------

  // Before a screenshot: bring an element into view.
  async function reveal({ id }) {
    const { el } = find(id);
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    return { ok: true };
  }
  // Hides password fields while the panel captures the tab, then shows them again.
  const masked = new Map();  // element -> its inline visibility before
  function mask({ on }) {
    if (on) {
      (function walk(el) {
        if (el.localName === 'input' && kindOf(el) === 'password' && !masked.has(el)) {
          masked.set(el, [el.style.getPropertyValue('visibility'), el.style.getPropertyPriority('visibility')]);
          el.style.setProperty('visibility', 'hidden', 'important');
        }
        for (const c of kids(el)) walk(c);
      })(document.documentElement);
    } else {
      for (const [el, [value, priority]] of masked) {
        if (value) el.style.setProperty('visibility', value, priority); else el.style.removeProperty('visibility');
      }
      masked.clear();
    }
    return { ok: true };
  }

  // ---------- probe (dev tool) ----------

  // While on, each real click or key the user makes becomes a step: the DOM before and 1s after, and what we make of it.
  let probing = null;  // { step, records, observer, timer }
  const cut = (s, n) => s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s;
  const nameOf = el => el.localName + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : '');
  const isSecret = el => el.localName === 'input' && kindOf(el) === 'password';

  function html(el, n) {
    const copy = el.cloneNode(true);
    for (const i of copy.localName === 'input' ? [copy] : copy.querySelectorAll('input')) {
      if (i.type === 'password' || /password/i.test(i.autocomplete)) i.removeAttribute('value');
    }
    return cut(copy.outerHTML, n);
  }
  function facts(el) {
    const kind = kindOf(el), r = el.getBoundingClientRect(), s = getComputedStyle(el), attrs = {};
    for (const a of el.attributes) if (!(kind === 'password' && a.name === 'value')) attrs[a.name] = cut(a.value, 200);
    return { tag: el.localName, attrs, cursor: s.cursor, display: s.display, opacity: s.opacity, size: `${Math.round(r.width)}x${Math.round(r.height)}`, visible: visible(el), kind, ...(kind && kind !== 'password' && { shown: shown(el, kind) }) };
  }
  function inspect(el, around = false) {
    const kind = kindOf(el), out = facts(el);
    out.html = kind === 'password' ? '(password field)' : html(el, 4000);
    if (kind && kind !== 'password') out.item = describe(el, kind, '');
    out.ancestors = [];
    let p = parent(el);
    for (let i = 0; p && p !== document.body && i < 6; p = parent(p), i++) {
      out.ancestors.push(facts(p));
      if (around && i === 2) out.around = html(p, 6000);  // the box the element sits in, with its siblings
    }
    return out;
  }

  function onEvent(e) {
    const target = e.composedPath()[0];
    if (!e.isTrusted || !(target instanceof Element) || isSecret(target)) return;
    const p = probing, event = { type: e.type, ...(e.type === 'keydown' && { key: e.key }), on: nameOf(target) };
    if (p.step) p.step.events.push(event);
    else {
      p.records = [];
      p.step = { url: location.href, events: [event], target, before: inspect(target, true), known: new Set(collect().items.map(i => i.id)) };
      p.observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true });
    }
    clearTimeout(p.timer);
    p.timer = setTimeout(endStep, 1000);
  }

  function endStep() {
    const p = probing, step = p?.step;
    if (!step) return;
    p.step = null;
    const records = p.records.concat(p.observer.takeRecords());
    p.observer.disconnect();
    let added = [];
    const removed = [], attributes = [];
    for (const r of records) {
      if (r.type === 'childList') {
        for (const n of r.addedNodes) if (n.nodeType === 1 && n.isConnected) added.push(n);
        for (const n of r.removedNodes) if (n.nodeType === 1) removed.push(nameOf(n));
      } else if (r.attributeName !== 'style' && !(r.attributeName === 'value' && isSecret(r.target))) {
        attributes.push({ on: nameOf(r.target), attr: r.attributeName, was: r.oldValue && cut(r.oldValue, 200), now: cut(r.target.getAttribute(r.attributeName) ?? '(removed)', 200) });
      }
    }
    added = [...new Set(added)].filter(n => !added.some(o => o !== n && o.contains(n)));  // only the outermost
    chrome.runtime.sendMessage({ probe: {
      time: new Date().toISOString(),
      url: step.url,
      events: step.events,
      before: step.before,
      after: step.target.isConnected ? inspect(step.target, true) : '(gone)',
      added: added.slice(0, 20).map(n => inspect(n)),
      addedCount: added.length,
      removed: removed.slice(0, 30),
      removedCount: removed.length,
      attributes: attributes.slice(0, 50),
      attributeCount: attributes.length,
      newItems: collect().items.filter(i => !step.known.has(i.id)),  // what our snapshot sees now that it did not before
    } }).catch(() => {});
  }

  function probe({ on }) {
    if (on && !probing) {
      probing = { step: null, records: [], timer: 0 };
      probing.observer = new MutationObserver(list => { if (probing.records.length < 5000) probing.records.push(...list); });
      for (const t of ['pointerdown', 'keydown']) addEventListener(t, onEvent, true);
    } else if (!on && probing) {
      for (const t of ['pointerdown', 'keydown']) removeEventListener(t, onEvent, true);
      clearTimeout(probing.timer);
      endStep();
      probing = null;
    }
    return { ok: true };
  }

  const actions = { snapshot, fill, check, cleanup, click, type, press: pressKey, scroll, upload, settle, probe, reveal, mask };

  globalThis.jobAgent = {
    async run(message) {
      try {
        if (!Object.hasOwn(actions, message.do)) throw Error('unknown action ' + message.do);
        return await actions[message.do](message);
      } catch (e) {
        return { ok: false, reason: e.message };
      }
    },
  };
})();
