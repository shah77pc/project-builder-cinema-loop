const motionFields = ['x', 'y', 'widthA', 'heightA', 'widthB', 'heightB'];
const positions = [0, 0.25, 0.5, 0.75, 1];
const tolerancePx = 2;

function pairKey(pair) {
  const { width, height } = pair.viewport ?? {};
  const targets = pair.elements?.map(element => element.target);
  if (!width || !height || targets?.length !== 2) return null;
  return JSON.stringify([targets, pair.trigger, pair.action, pair.preference, width, height]);
}

function phaseSamples(pair) {
  const direct = pair.samples?.filter(sample => sample.method === 'same-frame' &&
    motionFields.every(field => Number.isFinite(sample.fieldPx?.[field]))) ?? [];
  if (direct.length < 3) return null;
  const duration = direct.at(-1).timeMs - direct[0].timeMs;
  if (duration <= 0 || direct.some((sample, index) => index > 0 &&
      sample.timeMs - direct[index - 1].timeMs > duration * 0.6)) return null;

  return positions.map(position => {
    const at = direct[0].timeMs + position * duration;
    const found = direct.findIndex(sample => sample.timeMs >= at);
    const after = found === -1 ? direct.length - 1 : found;
    const right = direct[after];
    const left = direct[Math.max(0, after - 1)];
    const progress = left === right ? 0 : (at - left.timeMs) / (right.timeMs - left.timeMs);
    return Object.fromEntries(motionFields.map(field => [
      field, left.fieldPx[field] + progress * (right.fieldPx[field] - left.fieldPx[field]) - direct[0].fieldPx[field],
    ]));
  });
}

function fieldDistance(expected, actual) {
  const distance = (offset, first, second) => {
    const start = actual[offset] - expected[offset];
    const differenceA = actual[first] - expected[first];
    const differenceB = actual[second] - expected[second];
    // Both axes are affine in the corresponding two normalized box coordinates.
    // Their largest absolute difference is attained at a corner pair.
    return Math.max(...[start, start - differenceA, start + differenceB, start - differenceA + differenceB].map(Math.abs));
  };
  return Math.hypot(distance('x', 'widthA', 'widthB'), distance('y', 'heightA', 'heightB'));
}

export function compareMotionRhythms(reference = [], measured = []) {
  const candidates = new Map();
  for (const pair of measured) {
    const key = pairKey(pair);
    if (key && !candidates.has(key)) candidates.set(key, phaseSamples(pair));
  }
  let checked = 0, unobserved = 0;
  const differences = [];
  const matched = new Set();
  for (const pair of reference) {
    const key = pairKey(pair);
    if (!key || matched.has(key)) continue;
    const original = phaseSamples(pair), actual = candidates.get(key);
    if (!original || !actual) {
      unobserved++;
      continue;
    }
    matched.add(key);
    checked++;
    const errors = original.map((sample, index) => fieldDistance(sample, actual[index]));
    const maximum = Math.max(...errors);
    if (maximum <= tolerancePx) continue;
    const index = errors.indexOf(maximum);
    differences.push({
      key, elements: pair.elements, trigger: pair.trigger, viewport: pair.viewport, preference: pair.preference,
      progress: positions[index], maximumPx: Number(maximum.toFixed(2)), tolerancePx,
      expectedChangePx: original[index], measuredChangePx: actual[index],
    });
  }
  return {
    checked, matched: checked - differences.length, unobserved,
    differences: differences.sort((first, second) => second.maximumPx - first.maximumPx).slice(0, 6),
  };
}
