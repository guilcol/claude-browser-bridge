// One plain text log per application, to see afterwards what happened and why. Holds personal data, so logs/ is git-ignored.
import fs from 'node:fs';
import path from 'node:path';

const KEEP = 20;

export class Log {
  #file = null;
  constructor(dir) { this.dir = dir; }

  // The first line of an application opens its file.
  write(kind, text, site = '') {
    const now = new Date(), time = now.toLocaleTimeString('sv');
    try {
      if (!this.#file) {
        fs.mkdirSync(this.dir, { recursive: true });
        const name = `${now.toLocaleDateString('sv')}_${time.replace(/:/g, '-')}_${site.replace(/[^\w.-]/g, '_') || 'page'}.log`;
        this.#file = path.join(this.dir, name);
        const old = fs.readdirSync(this.dir).filter(f => /^\d{4}-\d\d-\d\d_.*\.log$/.test(f) && f !== name).sort();
        for (const f of old.slice(0, Math.max(0, old.length - KEEP + 1))) fs.rmSync(path.join(this.dir, f));
      }
      fs.appendFileSync(this.#file, `${time} ${kind.padEnd(6)} ${String(text).replace(/\n/g, '\n                ')}\n`);
    } catch (e) { console.error(`Log: ${e.message}`); }
  }
  next() { this.#file = null; }
}
