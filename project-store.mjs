import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';

const EXTENSIONS = new Set([
  'html', 'css', 'js', 'mjs', 'json', 'md', 'txt', 'svg', 'ts', 'tsx', 'jsx', 'vue', 'xml', 'webmanifest',
]);
const MAX_FILES = 64;
const MAX_FILE_BYTES = 160 * 1024;
const MAX_PROJECT_BYTES = 768 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function checkPath(path, seen) {
  if (typeof path !== 'string' || path.length > 240) {
    throw new TypeError('File paths must have at most 240 characters.');
  }
  const parts = path.split('/');
  let prefix = '';
  for (const [index, part] of parts.entries()) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part) || part.endsWith('.') || DEVICE.test(part)) {
      throw new TypeError(`Invalid relative file path: ${path}`);
    }
    prefix = prefix ? `${prefix}/${part}` : part;
    const key = prefix.toLowerCase();
    const file = index === parts.length - 1;
    const previous = seen.get(key);
    if (previous && (previous.prefix !== prefix || previous.file || file)) {
      throw new TypeError(`Conflicting file path: ${path}`);
    }
    seen.set(key, { prefix, file });
  }
  const extension = /\.([A-Za-z]+)$/.exec(parts.at(-1))?.[1].toLowerCase();
  if (!EXTENSIONS.has(extension)) throw new TypeError(`Unsupported file type: ${path}`);
}

export function normalizeFiles(files, { requireEntry = true } = {}) {
  if (!Array.isArray(files) || files.length > MAX_FILES) {
    throw new TypeError(`Provide an array with at most ${MAX_FILES} files.`);
  }
  const seen = new Map();
  let total = 0;
  const normalized = Array.from(files, file => {
    const { path, content } = file ?? {};
    checkPath(path, seen);
    if (typeof content !== 'string' || content.includes('\0')) {
      throw new TypeError(`File content must be text: ${path}`);
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw new TypeError(`File exceeds 160 KiB: ${path}`);
    total += bytes;
    if (total > MAX_PROJECT_BYTES) throw new TypeError('Files exceed the combined 768 KiB limit.');
    return { path, content };
  });
  if (requireEntry && !normalized.some(file => file.path === 'index.html')) {
    throw new TypeError('The project must contain index.html at its root.');
  }
  return normalized.sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
}

function date(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError('Project timestamps must contain a valid date.');
  }
  return new Date(value).toISOString();
}

function normalizeProject(project) {
  const { id, title, revision, createdAt, updatedAt, files, components = [], messages = [] } = project ?? {};
  if (typeof id !== 'string' || !UUID.test(id)) throw new TypeError('Invalid project ID.');
  if (typeof title !== 'string' || !title.trim() || title.length > 120 || /[\u0000-\u001f\u007f]/.test(title)) {
    throw new TypeError('Project titles must be one line and at most 120 characters.');
  }
  if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError('Invalid project revision.');
  if (!Array.isArray(messages)) throw new TypeError('Project messages must be an array.');
  const history = messages.map(message => {
    const { role, text } = message ?? {};
    if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string' || !text.trim()) {
      throw new TypeError('Project messages must contain a speaker and nonempty text.');
    }
    return { role, text };
  });
  return {
    id, title: title.trim(), revision, createdAt: date(createdAt), updatedAt: date(updatedAt),
    files: normalizeFiles(files), components: normalizeFiles(components, { requireEntry: false }), messages: history,
  };
}

export function projectStore(directory) {
  const root = resolve(directory);

  async function get(id) {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    let data;
    try {
      data = await readFile(join(root, `${id}.json`), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
    const project = normalizeProject(JSON.parse(data));
    if (project.id !== id) throw new TypeError('Saved project ID does not match its filename.');
    return project;
  }

  return {
    get,

    async list() {
      let entries;
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [];
      }
      const ids = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
        .map(entry => entry.name.slice(0, -5)).filter(id => UUID.test(id));
      const projects = (await Promise.all(ids.map(get))).filter(Boolean);
      return projects.map(({ id, title, revision, createdAt, updatedAt }) => ({ id, title, revision, createdAt, updatedAt }))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    },

    async save(project) {
      const normalized = normalizeProject(project);
      await mkdir(root, { recursive: true });
      const destination = join(root, `${normalized.id}.json`);
      const temporary = join(root, `.project-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(normalized), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await rename(temporary, destination);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      return normalized;
    },
  };
}

export function zipFiles(files) {
  const normalized = normalizeFiles(files, { requireEntry: false });
  const sections = [];
  const directory = [];
  let offset = 0;
  let directoryBytes = 0;
  for (const file of normalized) {
    const name = Buffer.from(file.path, 'utf8');
    const content = Buffer.from(file.content, 'utf8');
    const checksum = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names, stored without compression.
    local.writeUInt16LE(0x21, 12); // 1980-01-01, the earliest DOS date.
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    sections.push(local, name, content);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(content.length, 20);
    entry.writeUInt32LE(content.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += local.length + name.length + content.length;
    directoryBytes += entry.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(normalized.length, 8);
  end.writeUInt16LE(normalized.length, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...sections, ...directory, end]);
}
