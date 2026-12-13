import { runBeast } from './beast-process.mjs';
import { auditStateMotion } from './state-motion-browser.mjs';

const beastEntry = new URL('../../reconstruction/beast_state_motion.py', import.meta.url);
const viewports = [
  { name: 'Phone', width: 390, height: 844 },
  { name: 'Desktop', width: 1280, height: 900 },
];
const changeLabels = {
  appeared: 'appeared', disappeared: 'disappeared', added: 'was added', removed: 'was removed',
  appearance: 'changed appearance', layout: 'changed layout', text: 'changed text', value: 'changed value',
  state: 'changed state', canvas: 'redrew',
};
const changePriority = new Set(['appeared', 'disappeared', 'added', 'removed', 'text', 'value', 'state']);
const motionTypes = ['animated', 'immediate', 'canvas', 'undetermined', 'incidental'];

function describeChange({ label, target, kind, motion, animation, samples }) {
  const action = changeLabels[kind] ?? 'changed';
  const motionLabel = motion === 'animated'
    ? animation?.durationMs ? ` with ${animation.durationMs}ms of motion` : ' with observed motion'
    : motion === 'immediate' ? ' immediately'
      : motion === 'incidental' ? ' during both the interaction and the idle sample'
        : motion === 'canvas' ? ' as canvas activity' : ' with motion undetermined';
  const sampling = samples > 1 ? ` (${samples} observations)` : '';
  return `${label || target} ${action}${motionLabel}${sampling}`;
}

function describeScenario(scenario) {
  const { trigger, status, changes, reason, omittedChanges, viewport, recorded } = scenario;
  const descriptions = new Map();
  for (const change of changes) {
    const description = describeChange(change);
    descriptions.set(description, (descriptions.get(description) ?? 0) + 1);
  }
  const details = [...descriptions].map(([description, count]) => count > 1
    ? `${description} (${count} times).` : `${description}.`);
  if (omittedChanges) details.push(`${omittedChanges} additional changes have totals only.`);
  const statusText = {
    'no-change': 'No visible change was observed during this sample.',
    'baseline-overlap': 'The outcome also occurred during the idle sample.',
    unverified: 'The browser sample left this outcome unverified.',
    skipped: 'This interaction was skipped.',
    failed: 'This interaction could not be run.',
  };
  const view = viewports.find(item => item.width === viewport?.width && item.height === viewport?.height);
  const label = recorded || !view ? trigger : `${trigger} · ${view.name}`;
  return { kind: 'stateMotion', label,
    detail: details.join(' ') || reason || statusText[status] || 'A visible outcome was observed.' };
}

function compactScenarios(scenarios) {
  const groups = new Map();
  for (const scenario of scenarios) {
    const dimensions = `${scenario.viewport?.width}x${scenario.viewport?.height}`;
    if (!groups.has(dimensions)) groups.set(dimensions, []);
    groups.get(dimensions).push(scenario);
  }
  const priority = scenario => Number(scenario.action === 'sequence') * 2 + Number(scenario.changes.some(change =>
    changePriority.has(change.kind)));
  const buckets = [...groups.values()].map(items => [...items].sort((left, right) => priority(right) - priority(left)));
  const selected = [];
  const rounds = Math.max(0, ...buckets.map(items => items.length));
  for (let index = 0; index < rounds && selected.length < 28; index++) {
    for (const items of buckets) if (items[index] && selected.length < 28) selected.push(items[index]);
  }
  const retained = new Set(selected);
  return scenarios.filter(scenario => retained.has(scenario)).map(scenario => {
    const changes = [...scenario.changes].sort((left, right) =>
      Number(changePriority.has(right.kind)) - Number(changePriority.has(left.kind))).slice(0, 12);
    return { ...scenario, changes, additionalChangeDetails: scenario.changes.length - changes.length };
  });
}

async function analyzeReports(reports, progress, scope) {
  progress('Beast is comparing observed outcomes with their motion evidence.');
  const analyzed = reports.map(report => ({
    ...report, outcomes: report.outcomes.map(({ layout, ...outcome }) => outcome),
  }));
  const report = await runBeast(beastEntry, { reports: analyzed });
  if (report.engine !== 'beast-observed-state-motion-v1' || typeof report.summary !== 'string' ||
      !Array.isArray(report.groups) || !Array.isArray(report.scenarios) || !Array.isArray(report.relationships)) {
    throw new Error('Beast returned an incomplete state-change report.');
  }
  progress(report.summary);
  const valueAudit = {
    summary: report.summary,
    groups: [...report.groups, ...report.scenarios.map(describeScenario)],
    unresolvedDetail: [report.unresolvedDetail, scope].filter(Boolean).join(' '),
  };
  const sampledScenarios = compactScenarios(report.scenarios);
  const guide = {
    engine: report.engine, coverage: report.coverage,
    sampledScenarios, totalScenarios: report.scenarios.length, scope,
    relatedMotion: report.relationships.slice(0, 12),
    trajectoryRelationships: report.trajectoryRelationships?.slice(0, 12) ?? [],
    trajectoryExamples: report.trajectoryExamples?.slice(0, 6) ?? [],
    movingPairRelationships: report.movingPairRelationships?.slice(0, 12) ?? [],
  };
  return { valueAudit, guide, capture: reports };
}

export async function inspectStateMotion(_project, previewUrl, progress = () => {}) {
  progress('Opening isolated phone and desktop previews to exercise visible state changes.');
  const observations = await Promise.allSettled(viewports.map(({ name, width, height }) =>
    auditStateMotion(previewUrl, { viewport: { width, height }, progress: message => progress(`${name} preview. ${message}`) })));
  const reports = observations.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  const unavailable = viewports.filter((_, index) => observations[index].status === 'rejected');
  if (!reports.length) throw observations[0].reason;
  const unavailableDetail = unavailable.map(view => `The ${view.name.toLowerCase()} sample could not complete.`).join(' ');
  const scope = ['Coverage describes the sampled interactions and observation windows. Other paths remain unverified.',
    unavailableDetail].filter(Boolean).join(' ');
  return analyzeReports(reports, progress, scope);
}

const cleanText = (value, limit = 180) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const cleanCount = value => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 10000) : 0;
const trajectoryFields = ['timeMs', 'x', 'y', 'width', 'height', 'opacity'];

function cleanTrajectory(value) {
  if (!Array.isArray(value?.samples)) return undefined;
  const samples = value.samples.slice(0, 8).filter(sample => Number.isFinite(sample?.timeMs))
    .map(sample => Object.fromEntries(trajectoryFields.filter(key => Number.isFinite(sample[key]))
      .map(key => [key, sample[key]])));
  const timing = Object.fromEntries(['startMs', 'animationStartMs', 'elapsedMs', 'sampleCount'].filter(key =>
    Number.isFinite(value[key])).map(key => [key, value[key]]));
  const originFields = ['x', 'y', 'width', 'height'];
  const origin = originFields.every(key => Number.isFinite(value.origin?.[key]))
    ? Object.fromEntries(originFields.map(key => [key, value.origin[key]])) : undefined;
  return { ...timing, samples, origin, completed: value.completed === true };
}

export function normalizeStateRecording(value) {
  const { width, height } = value?.viewport ?? {};
  if (![width, height].every(dimension => Number.isInteger(dimension) && dimension >= 1 && dimension <= 10000) ||
      !Array.isArray(value?.outcomes) || value.outcomes.length > 64) {
    throw new TypeError('The recording does not contain a valid preview viewport and set of observations.');
  }
  const outcomes = value.outcomes.map(item => {
    if (!Array.isArray(item?.changes) || item.changes.length > 200) {
      throw new TypeError('A recording interval contains an invalid set of state changes.');
    }
    const changes = item.changes.filter(change => change && typeof change === 'object').map(change => ({
      target: cleanText(change.target), label: cleanText(change.label), kind: cleanText(change.kind, 40),
      role: cleanText(change.role, 40), motion: cleanText(change.motion, 40), samples: cleanCount(change.samples),
      ...(change.animation && typeof change.animation === 'object' ? { animation: {
        kind: cleanText(change.animation.kind, 40), easing: cleanText(change.animation.easing, 100),
        durationMs: Number.isFinite(change.animation.durationMs) ? change.animation.durationMs : undefined,
        properties: Array.isArray(change.animation.properties) ? change.animation.properties.slice(0, 12).map(property => cleanText(property, 50)) : [],
        trajectory: cleanTrajectory(change.animation.trajectory),
      } } : {}),
    }));
    return { trigger: cleanText(item.trigger), action: cleanText(item.action, 40), status: cleanText(item.status, 40), changes,
      totals: Object.fromEntries(motionTypes.map(type => [type, cleanCount(item.totals?.[type])])),
      canvasUnverified: cleanCount(item.canvasUnverified), windowMs: cleanCount(item.windowMs), truncated: item.truncated === true };
  });
  return { recorded: true, viewport: { width, height }, discovered: outcomes.length, exercised: outcomes.length, outcomes,
    preference: value.preference === 'reduce' ? 'reduce' : 'no-preference',
    recordingLimit: cleanText(value.recordingLimit, 100) };
}

export function inspectRecordedStateMotion(report, progress = () => {}) {
  const { width, height } = report.viewport;
  const note = report.recordingLimit ? ` ${report.recordingLimit}` : '';
  return analyzeReports([report], progress, `Captured interactions in the ${width} × ${height} preview.${note}`);
}
