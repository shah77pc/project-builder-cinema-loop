import { compareMotionRhythms } from './rhythm-motion.mjs';

const MAX_FINDINGS = 10;
const MAX_OUTCOMES = 12;
const MAX_TIMINGS = 24;
const outcomePriority = { appeared: 0, disappeared: 0, added: 0, removed: 0, state: 1, text: 1, value: 1, appearance: 2, layout: 2 };

function compactOutcomes(scenarios) {
  const immediate = new Map();
  const timings = new Map();
  const gaps = [];
  for (const { trigger, viewport, action, changes, status, reason } of scenarios) {
    if (action === 'idle') continue;
    if (['unverified', 'failed', 'skipped'].includes(status)) gaps.push({ trigger, viewport, status, reason });
    for (const { kind, target, label, role, motion, animation, alsoSeenWhileIdle } of changes) {
      const durationMs = animation?.durationMs;
      if (motion === 'animated' && !alsoSeenWhileIdle && Number.isFinite(durationMs) && durationMs > 0) {
        timings.set(JSON.stringify([target, trigger, kind, durationMs]), { target, trigger, kind, durationMs });
      }
      if (motion !== 'immediate') continue;
      const key = JSON.stringify([trigger, kind, target]);
      if (!immediate.has(key)) immediate.set(key, { trigger, kind, target, label, role, viewports: [] });
      const { viewports } = immediate.get(key);
      if (viewport && !viewports.some(item => item.width === viewport.width && item.height === viewport.height)) {
        viewports.push(viewport);
      }
    }
  }
  const byPriority = (left, right) => (outcomePriority[left.kind] ?? 3) - (outcomePriority[right.kind] ?? 3);
  const immediateOutcomes = [...immediate.values()].sort(byPriority).slice(0, MAX_OUTCOMES);
  const measuredTimings = [...timings.values()].sort(byPriority).slice(0, MAX_TIMINGS);
  return { immediateOutcomes, measuredTimings, sampleGaps: gaps.slice(0, 6) };
}

function measuredTimingExceptions(relationships) {
  const exceptions = [];
  for (const pattern of relationships) {
    if (!pattern.rule || !pattern.exceptionsMs?.length) continue;
    const matching = pattern.valuesMs.filter(value => !pattern.exceptionsMs.includes(value));
    if (!matching.length) continue;
    for (const { target, trigger, kind, label, animation } of pattern.evidence ?? []) {
      const observedDurationMs = animation?.durationMs;
      if (!target || !pattern.exceptionsMs.includes(observedDurationMs)) continue;
      const expectedDurationMs = matching.reduce((nearest, candidate) =>
        Math.abs(candidate - observedDurationMs) < Math.abs(nearest - observedDurationMs) ? candidate : nearest);
      exceptions.push({ target, trigger, kind, label, observedDurationMs, expectedDurationMs, rule: pattern.rule });
    }
  }
  return exceptions.slice(0, 6);
}

function compactStateMotion({ guide }) {
  const relatedMotion = guide.relatedMotion.slice(0, 6).map(({ evidence, ...pattern }) => ({
    ...pattern,
    evidence: evidence?.slice(0, 3),
  }));
  return { coverage: guide.coverage, relatedMotion, motionExceptions: measuredTimingExceptions(guide.relatedMotion),
    trajectoryRelationships: guide.trajectoryRelationships?.slice(0, 8),
    trajectoryExamples: guide.trajectoryExamples?.slice(0, 4),
    movingPairRelationships: guide.movingPairRelationships?.slice(0, 8), ...compactOutcomes(guide.sampledScenarios) };
}

export async function reviewBeastDraft({ files, components = [], focus = '', inspectPreview, originalMotion, progress = () => {} }) {
  progress('Beast is reviewing the rendered draft before it is saved.');
  let preview;
  if (inspectPreview) {
    try {
      preview = await inspectPreview({ files, components });
    } catch {
      // Browser failures can include local paths. Report the missing measurements.
    }
  }
  const rendered = preview?.renderedGeometry;
  const sampledStates = preview?.guide ? preview : undefined;
  const checks = {
    preview: sampledStates ? { status: 'observed', summary: sampledStates.valueAudit.summary, scope: sampledStates.valueAudit.unresolvedDetail }
      : { status: 'unavailable', summary: 'Browser state changes could not be observed.' },
    geometry: rendered ? { status: 'measured', summary: rendered.valueAudit.summary, scope: rendered.valueAudit.unresolvedDetail }
      : { status: 'unavailable', summary: 'Rendered layout could not be measured.' },
  };
  const findings = (rendered?.valueAudit.groups ?? []).slice(0, MAX_FINDINGS)
    .map(({ label, detail }) => ({ source: 'rendered-geometry', label, detail: detail.slice(0, 360) }));
  const stateMotion = sampledStates ? compactStateMotion(sampledStates) : undefined;
  const motionRhythms = originalMotion?.movingPairRelationships?.length && sampledStates
    ? compareMotionRhythms(originalMotion.movingPairRelationships, sampledStates.guide.movingPairRelationships)
    : undefined;
  const status = rendered && sampledStates ? 'complete' : rendered || sampledStates ? 'partial' : 'unavailable';
  const summary = [checks.geometry.summary, checks.preview.summary].join(' ');
  progress(summary);
  if (rendered?.guide.rhythmChecks) {
    const { checked, matched, extensionsMatched, extensionsChecked, unobserved } = rendered.guide.rhythmChecks;
    progress(`Beast checked ${checked} spacing relationships against the original project. ${matched} matched, including ${extensionsMatched} of ${extensionsChecked} new positions. ${unobserved} rules lacked comparable geometry.`);
  }
  if (motionRhythms) {
    progress(`Beast compared ${motionRhythms.checked} moving element pairs with the original project. ${motionRhythms.matched} kept their sampled distance curves. ${motionRhythms.unobserved} needed more matching frames.`);
  }
  return { status, summary, focus, checks, findings, ...(stateMotion ? { stateMotion } : {}),
    ...(motionRhythms ? { motionRhythms } : {}),
    ...(rendered ? { renderedGeometry: rendered.guide } : {}) };
}
