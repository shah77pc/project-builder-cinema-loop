import { runBeast } from './beast-process.mjs';
import { inspectRenderedGeometry } from './rendered-geometry.mjs';

const beastEntry = new URL('../../reconstruction/beast_rendered_geometry.py', import.meta.url);

function describeRhythm({ rule, nextPx, context, metric, viewport, support, measurements }) {
  const model = rule.type === 'alternating' ? `alternates ${rule.valuesPx.join('px and ')}px`
    : rule.type === 'progression' ? `starts at ${rule.startPx}px and changes by ${rule.stepPx}px per position`
      : `repeats ${rule.startPx}px`;
  return `${context} · ${viewport.name} · ${metric} ${model}. ${support}/${measurements.length} positions agree. The next is ${nextPx}px.`;
}

export async function inspectRenderedDesign(previewUrl, progress = () => {}, { referenceRhythms } = {}) {
  progress('Measuring rendered component positions in Chromium.');
  const geometry = await inspectRenderedGeometry(previewUrl, { progress });
  if (!geometry.views?.length) throw new Error('No rendered layout could be measured.');
  const report = await runBeast(beastEntry, { ...geometry, referenceRhythms });
  if (report.engine !== 'beast-rendered-geometry-v1' || typeof report.summary !== 'string' ||
      !Array.isArray(report.findings) || !Array.isArray(report.relationships) ||
      !Array.isArray(report.rhythms) || !report.coverage) {
    throw new Error('Beast returned an incomplete rendered layout report.');
  }
  progress(report.summary);
  if (report.spacing?.detail) progress(report.spacing.detail);
  const recurrent = report.findings.find(finding => finding.label === 'Whole-field relationships');
  if (recurrent) progress(recurrent.detail);
  const viewports = geometry.views.map(({ viewport, totalNodes, nodes, truncated }) =>
    ({ ...viewport, measuredNodes: nodes.length, totalNodes, truncated: Boolean(truncated) }));
  const measured = viewports.map(({ name, width, height }) => `${name} ${width} × ${height}`).join(', ');
  const unavailable = (geometry.unavailableViews ?? []).join(', ');
  const scope = `Rendered CSS pixels measured at ${measured}.` +
    (viewports.some(view => view.truncated) ? ' At least one viewport reached the element limit.' : '') +
    (unavailable ? ` These viewports were unavailable: ${unavailable}.` : '');
  const valueAudit = {
    summary: report.summary,
    groups: report.findings.map(({ label, detail }) => ({ kind: 'geometry', label, detail })),
    unresolvedDetail: scope,
  };
  const rhythms = report.rhythms.map(({ measurements, ...rhythm }) => ({
    ...rhythm, sampleCount: measurements.length,
    examples: [measurements[0], measurements.at(-1)],
  }));
  if (report.rhythms.length) {
    progress(`Beast learned ${report.rhythms.length} spacing rules with held-out positions.`);
    valueAudit.groups.push(...report.rhythms.slice(0, 8).map(rhythm => ({
      kind: 'geometry', label: 'Project spacing rhythm', detail: describeRhythm(rhythm),
    })));
  }
  const guide = {
    engine: report.engine, coverage: report.coverage, viewports, scope,
    relationships: report.relationships.slice(0, 24), spacing: report.spacing,
    rhythms, rhythmChecks: report.rhythmChecks,
    pairExamples: report.pairExamples?.slice(0, 4) ?? [],
  };
  return { valueAudit, guide, rhythmRules: report.rhythms, capture: geometry };
}
