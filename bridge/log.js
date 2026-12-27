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

  // A probe session from the panel: one JSON file, rewritten after each step so a crash loses nothing.
  #probe = null;
  probe({ start, end, url, step }) {
    try {
      if (start) {
        let site = 'page';
        try { site = new URL(url).host.replace(/[^\w.-]/g, '_'); } catch {}
        const now = new Date();
        this.#probe = { file: path.join(this.dir, `probe-${site}-${now.toLocaleDateString('sv')}_${now.toLocaleTimeString('sv').replace(/:/g, '-')}.json`), steps: [] };
      } else if (end) this.#probe = null;
      else if (step && this.#probe) {
        this.#probe.steps.push(step);
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.#probe.file, JSON.stringify(this.#probe.steps, null, 1));
      }
    } catch (e) { console.error(`Probe: ${e.message}`); }
  }
}
