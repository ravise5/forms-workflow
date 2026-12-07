// File-backed store for local development: records in store.json, attachments in blobs/.
import {
  existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import MemoryStore from './store.js';

export default class FileStore extends MemoryStore {
  constructor(dir) {
    const file = join(dir, 'store.json');
    mkdirSync(join(dir, 'blobs'), { recursive: true });
    const records = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    super({ records, onChange: (store) => store.persist() });
    this.file = file;
    this.blobDir = join(dir, 'blobs');
  }

  persist() {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this, null, 2));
    renameSync(tmp, this.file);
  }

  blobPath(key) {
    return join(this.blobDir, encodeURIComponent(key));
  }

  async putBlob(key, bytes, meta) {
    const path = this.blobPath(key);
    await writeFile(path, bytes);
    await writeFile(`${path}.json`, JSON.stringify(meta));
  }

  async getBlob(key) {
    const path = this.blobPath(key);
    try {
      const [bytes, meta] = await Promise.all([readFile(path), readFile(`${path}.json`, 'utf8')]);
      return { bytes: new Uint8Array(bytes), meta: JSON.parse(meta) };
    } catch (e) {
      return null;
    }
  }
}
