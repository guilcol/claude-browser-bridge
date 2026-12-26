// The knowledge folder: reading files as text, saving answers and notes.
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
const same = s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const oneLine = s => s.replace(/\s+/g, ' ').trim();

export class Knowledge {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  files() {
    return fs.readdirSync(this.dir, { withFileTypes: true }).filter(f => f.isFile() && path.extname(f.name).toLowerCase() in TYPES).map(f => f.name);
  }

  // Everything as text for the system prompt, plus the files that gave none.
  async load() {
    const parts = [], unreadable = [];
    for (const name of this.files()) {
      let text = '';
      try { text = (await this.#text(name)).trim(); } catch (e) { console.error(`${name}: ${e.message}`); }
      if (text) parts.push(`<file name="${name}">\n${text}\n</file>`);
      else if (!['answers.md', 'notes.md'].includes(name)) { unreadable.push(name); parts.push(`<file name="${name}">(no readable text, can still be uploaded)</file>`); }
    }
    return { text: parts.join('\n\n'), unreadable };
  }
  async #text(name) {
    const data = fs.readFileSync(path.join(this.dir, name));
    const type = path.extname(name).toLowerCase();
    if (type === '.docx') return (await mammoth.extractRawText({ buffer: data })).value;
    if (type !== '.pdf') return data.toString('utf8');
    const parser = new PDFParse({ data: new Uint8Array(data) });
    try { return (await parser.getText({ pageJoiner: '' })).text; } finally { await parser.destroy(); }
  }

  // A file as the page needs it. Only names from the folder, never a path.
  upload(name) {
    if (!this.files().includes(name)) throw Error(`no file "${name}". Files: ${this.files().join(', ') || 'none'}`);
    return { name, type: TYPES[path.extname(name).toLowerCase()], base64: fs.readFileSync(path.join(this.dir, name)).toString('base64') };
  }

  saveAnswer({ question, answer, company, site }) {
    const file = path.join(this.dir, 'answers.md');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
    const title = oneLine(question) + (company ? ` (${oneLine(company)} only)` : '');
    // A line starting with "## " would read as the next question.
    const entry = `## ${title}\n${answer.trim().replace(/^## /gm, '### ')}\n_${[new Date().toLocaleDateString('sv'), site].filter(Boolean).join(', ')}_`;
    const entries = old.split(/^(?=## )/m).map(e => e.trim()).filter(Boolean);
    const i = entries.findIndex(e => e.startsWith('## ') && same(e.slice(3).split('\n')[0]) === same(title));
    if (i < 0) entries.push(entry); else entries[i] = entry;
    fs.writeFileSync(file, entries.join('\n\n') + '\n');
  }
  saveNote(text) { fs.appendFileSync(path.join(this.dir, 'notes.md'), `- ${oneLine(text)}\n`); }
}
