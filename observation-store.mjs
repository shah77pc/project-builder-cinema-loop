import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, opendir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const compress = promisify(gzip);
const schema = 'beast-rendered-observations-v1';
const kinds = ['layout', 'interaction'];

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function observationFingerprint(project) {
  return digest(project.files);
}

function layoutIndex(snapshots) {
  const distinct = new Map();
  for (const { viewport, nodes, truncated } of snapshots) {
    if (!viewport || !nodes?.length) continue;
    const id = digest([viewport.width, viewport.height, nodes, Boolean(truncated)]);
    distinct.set(id, { id, boxes: nodes.length, truncated: Boolean(truncated) });
  }
  return [...distinct.values()];
}

function captureCounts(kind, capture) {
  const actions = kind === 'interaction' ? capture.flatMap(report => report.outcomes) : [];
  const layouts = kind === 'layout' ? capture.views : actions.flatMap(action => action.layout ? [action.layout] : []);
  return {
    layoutSamples: layouts.length,
    layouts: layoutIndex(layouts),
    interactionSamples: actions.filter(action => action.action !== 'idle').length,
    trajectorySamples: actions.reduce((total, action) => total + action.changes.reduce((count, change) =>
      count + (change.animation?.trajectory?.samples?.length ?? 0), 0), 0),
  };
}

async function readMetadata(directory) {
  try {
    const metadata = JSON.parse(await readFile(join(directory, 'metadata.json'), 'utf8'));
    return metadata.schema === schema ? metadata : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function observationStore(root) {
  const directory = join(root, '.observations', schema);
  const existing = (fingerprint, kind) => readMetadata(join(directory, `${fingerprint}-${kind}`));

  async function save(project, kind, capture) {
    const fingerprint = observationFingerprint(project);
    const prior = await existing(fingerprint, kind);
    if (prior) return { written: false, metadata: prior };
    const metadata = {
      schema, fingerprint, kind, projectId: project.id, revision: project.revision,
      capturedAt: new Date().toISOString(), ...captureCounts(kind, capture),
    };
    const destination = join(directory, `${fingerprint}-${kind}`);
    await mkdir(directory, { recursive: true });
    const temporary = await mkdtemp(join(directory, '.capture-'));
    try {
      const content = await compress(JSON.stringify(capture));
      await writeFile(join(temporary, 'observations.json.gz'), content);
      await writeFile(join(temporary, 'metadata.json'), JSON.stringify(metadata));
      try {
        await rename(temporary, destination);
      } catch (error) {
        const concurrent = await existing(fingerprint, kind);
        if (concurrent) return { written: false, metadata: concurrent };
        throw error;
      }
      return { written: true, metadata };
    } finally {
      await unlink(join(temporary, 'observations.json.gz')).catch(() => {});
      await unlink(join(temporary, 'metadata.json')).catch(() => {});
      await rmdir(temporary).catch(() => {});
    }
  }

  async function summary() {
    const projects = new Map();
    const totals = {
      captures: 0, layoutSamples: 0, distinctLayouts: 0, boxes: 0, truncatedLayouts: 0,
      interactionSamples: 0, trajectorySamples: 0,
    };
    let pairs = 0n;
    let entries;
    try {
      entries = await opendir(directory);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (entries) for await (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const metadata = await readMetadata(join(directory, entry.name));
      if (!metadata || !kinds.includes(metadata.kind)) continue;
      let recorded = projects.get(metadata.fingerprint);
      if (!recorded) {
        recorded = new Set();
        projects.set(metadata.fingerprint, recorded);
      }
      totals.captures++;
      totals.layoutSamples += metadata.layoutSamples;
      totals.interactionSamples += metadata.interactionSamples;
      totals.trajectorySamples += metadata.trajectorySamples;
      for (const layout of metadata.layouts) {
        if (recorded.has(layout.id)) continue;
        recorded.add(layout.id);
        totals.distinctLayouts++;
        totals.boxes += layout.boxes;
        totals.truncatedLayouts += Number(layout.truncated);
        const boxes = BigInt(layout.boxes);
        pairs += boxes * (boxes - 1n) / 2n;
      }
    }
    return { schema, projectVersions: projects.size, ...totals, representedBoxPairs: String(pairs) };
  }

  return { existing, save, summary };
}
