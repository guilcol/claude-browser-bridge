// The knowledge folder: files read as text, attachments that are only uploaded, the user's instructions,
// saved answers and notes. The user adds and deletes in the panel's Context tab; Claude can only add answers and notes.
import fs from 'node:fs';
import path from 'node:path';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';

const TYPES = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
};
const INSTRUCTIONS = 'instructions.md';
const ATTACHMENTS = 'attachments';
const same = s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const oneLine = s => s.replace(/\s+/g, ' ').trim();
const typeOf = name => TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';

export class Knowledge {
  #changes = [];  // what the user changed in the panel since Claude last heard, see changes()

  constructor(dir) {
    this.dir = dir;
    this.attachmentDir = path.join(dir, ATTACHMENTS);
    fs.mkdirSync(this.attachmentDir, { recursive: true });
  }

  // Files read into the prompt.
  files() {
    return fs.readdirSync(this.dir, { withFileTypes: true })
      .filter(f => f.isFile() && path.extname(f.name).toLowerCase() in TYPES && f.name !== INSTRUCTIONS).map(f => f.name);
  }
  // Files only uploaded, never read.
  attachments() {
    return fs.readdirSync(this.attachmentDir, { withFileTypes: true }).filter(f => f.isFile() && !f.name.startsWith('.')).map(f => f.name);
  }
  instructions() {
    const file = path.join(this.dir, INSTRUCTIONS);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  }

  // What the panel's Context tab shows.
  list() {
    const sized = (dir, names) => names.map(name => ({ name, size: fs.statSync(path.join(dir, name)).size }));
    return { instructions: this.instructions(), knowledge: sized(this.dir, this.files()), attachments: sized(this.attachmentDir, this.attachments()) };
  }

  // Everything for the system prompt, plus the files that gave no text.
  async load() {
    this.#changes = [];
    const parts = [], unreadable = [];
    for (const name of this.files()) {
      const text = await this.#read(name);
      if (text) parts.push(`<file name="${name}">\n${text}\n</file>`);
      else if (!['answers.md', 'notes.md'].includes(name)) { unreadable.push(name); parts.push(`<file name="${name}">(no readable text, can still be uploaded)</file>`); }
    }
    return { text: parts.join('\n\n'), instructions: this.instructions(), attachments: this.attachments(), unreadable };
  }
  async #read(name) {
    try {
      const data = fs.readFileSync(path.join(this.dir, name));
      const type = path.extname(name).toLowerCase();
      if (type === '.docx') return (await mammoth.extractRawText({ buffer: data })).value.trim();
      if (type !== '.pdf') return data.toString('utf8').trim();
      const parser = new PDFParse({ data: new Uint8Array(data) });
      try { return (await parser.getText({ pageJoiner: '' })).text.trim(); } finally { await parser.destroy(); }
    } catch (e) { console.error(`${name}: ${e.message}`); return ''; }
  }

  // A file as the page needs it, from either folder. Only names from the folders, never a path.
  upload(name) {
    const dir = this.files().includes(name) ? this.dir : this.attachments().includes(name) ? this.attachmentDir : null;
    if (!dir) throw Error(`no file "${name}". Files: ${[...this.files(), ...this.attachments()].join(', ') || 'none'}`);
    return { name, type: typeOf(name), base64: fs.readFileSync(path.join(dir, name)).toString('base64') };
  }

  // ---------- changes from the panel ----------

  #where(section) {
    if (section === 'knowledge') return this.dir;
    if (section === 'attachments') return this.attachmentDir;
    throw Error(`unknown section "${section}"`);
  }
  add(section, name, base64) {
    const dir = this.#where(section);
    if (typeof name !== 'string' || !name.trim() || name !== path.basename(name) || /[<>:"/\\|?*\x00-\x1f]/.test(name) || name.startsWith('.')) throw Error(`"${name}" is not a usable file name`);
    if (section === 'knowledge' && !(path.extname(name).toLowerCase() in TYPES)) throw Error(`${name}: knowledge takes PDF, DOCX, TXT or MD. Add it to attachments instead`);
    if (name === INSTRUCTIONS) throw Error(`${name} is reserved for the instructions`);
    if (fs.existsSync(path.join(dir, name))) throw Error(`${name} already exists. Delete it first`);
    fs.writeFileSync(path.join(dir, name), Buffer.from(base64, 'base64'));
    this.#changes.push({ did: 'added', section, name });
  }
  delete(section, name) {
    const dir = this.#where(section);
    if (!(section === 'knowledge' ? this.files() : this.attachments()).includes(name)) throw Error(`no file "${name}"`);
    fs.rmSync(path.join(dir, name));
    this.#changes.push({ did: 'deleted', section, name });
  }
  setInstructions(text) {
    const old = this.instructions();
    text = String(text).trim();
    if (text === old) return;
    fs.writeFileSync(path.join(this.dir, INSTRUCTIONS), text ? `${text}\n` : '');
    this.#changes.push({ did: 'instructions' });
  }

  // The user's changes since the session started or Claude last heard, as text for the next message. Empties the list.
  async changes() {
    const all = this.#changes;
    this.#changes = [];
    if (!all.length) return '';
    const lines = [];
    // Only the last change to each file counts, and the instructions once, as they are now.
    const last = new Map(all.filter(c => c.name).map(c => [`${c.section}/${c.name}`, c]));
    for (const { did, section, name } of last.values()) {
      if (did === 'deleted') lines.push(`Deleted ${section === 'knowledge' ? 'knowledge file' : 'attachment'} ${name}. Don't use it any more.`);
      else if (section === 'attachments') lines.push(`New attachment ${name}, for uploading only.`);
      else if (fs.existsSync(path.join(this.dir, name))) {
        const text = await this.#read(name);
        lines.push(text ? `New knowledge file:\n<file name="${name}">\n${text}\n</file>` : `New knowledge file ${name}, no readable text, can still be uploaded.`);
      }
    }
    if (all.some(c => c.did === 'instructions')) lines.push(`New instructions, replacing the old ones:\n${this.instructions() || '(none)'}`);
    return `The user changed their knowledge in the panel:\n\n${lines.join('\n\n')}`;
  }

  saveAnswer({ question, answer, scope, site }) {
    const file = path.join(this.dir, 'answers.md');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
    const title = oneLine(question) + (scope ? ` (${oneLine(scope)} only)` : '');
    // A line starting with "## " would read as the next question.
    const entry = `## ${title}\n${answer.trim().replace(/^## /gm, '### ')}\n_${[new Date().toLocaleDateString('sv'), site].filter(Boolean).join(', ')}_`;
    const entries = old.split(/^(?=## )/m).map(e => e.trim()).filter(Boolean);
    const i = entries.findIndex(e => e.startsWith('## ') && same(e.slice(3).split('\n')[0]) === same(title));
    if (i < 0) entries.push(entry); else entries[i] = entry;
    fs.writeFileSync(file, entries.join('\n\n') + '\n');
  }
  saveNote(text) { fs.appendFileSync(path.join(this.dir, 'notes.md'), `- ${oneLine(text)}\n`); }
}
