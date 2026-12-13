const DENSITY_LEVELS = { compact: 1, balanced: 2, spacious: 3 };
const DEFAULT_UNIT = 8;
const rounded = value => Number(value.toFixed(9));

function layoutDefaults(unit) {
  const align = target => rounded(Math.max(1, Math.round(target / unit)) * unit);
  const dimensions = {
    centered: align(832), wide: align(1312), cardMin: align(288),
    sidebar: align(320), breakpoint: align(896),
  };
  const stride = unit * Math.ceil(6 / unit);
  return Object.fromEntries(Object.entries(DENSITY_LEVELS).map(([density, level]) => {
    const gap = rounded(stride * level);
    return [density, { gap, padding: rounded(gap + unit), radius: rounded(unit * 2), ...dimensions }];
  }));
}

function clearances(values, maximum) {
  return [...new Set((Array.isArray(values) ? values : []).filter(value =>
    Number.isFinite(value) && value >= 3 && value <= maximum).map(rounded))].sort((left, right) => left - right);
}

function contextualClearances(relationships, kind, measure, maximum) {
  const supported = relationships.filter(item => item.kind === kind && (!measure || item.measure === measure) &&
    item.matching >= 2 && item.matching * 3 >= item.observations * 2);
  return clearances(supported.map(item => item.valuePx), maximum);
}

export function useRenderedSpacing(spacing, relationships = []) {
  const horizontalContext = contextualClearances(relationships, 'gap', 'horizontal gaps', 72);
  const verticalContext = contextualClearances(relationships, 'gap', 'vertical gaps', 72);
  const insetContext = contextualClearances(relationships, 'repeated component inset', null, 80);
  const horizontal = horizontalContext.length ? horizontalContext : clearances(spacing?.horizontalGapsPx, 72);
  const vertical = verticalContext.length ? verticalContext : clearances(spacing?.verticalGapsPx, 72);
  const insets = insetContext.length ? insetContext : clearances(spacing?.insetsPx, 80);
  const gaps = horizontalContext.length || verticalContext.length
    ? clearances([...horizontal, ...vertical], 72)
    : clearances(spacing?.gapsPx, 72);
  const measured = Boolean(gaps.length || horizontal.length || vertical.length || insets.length);
  const unitPx = spacing?.unitPx;
  const supportedUnit = measured && Number.isFinite(unitPx) && unitPx >= 2 && unitPx <= 32 ? unitPx : null;
  const unit = supportedUnit ?? DEFAULT_UNIT;
  const fallback = layoutDefaults(unit);
  const choose = (values, level, defaultValue) => values.length
    ? values[Math.floor((values.length - 1) * (level - 1) / 2)] : defaultValue;
  const plans = Object.fromEntries(Object.entries(DENSITY_LEVELS).map(([density, level]) => {
    const defaultPlan = fallback[density];
    const gap = choose(gaps, level, choose(vertical, level, choose(horizontal, level, defaultPlan.gap)));
    return [density, { ...defaultPlan, gap, rowGap: choose(vertical, level, gap), columnGap: choose(horizontal, level, gap),
      padding: choose(insets, level, supportedUnit ? rounded(gap + supportedUnit) : measured ? gap : defaultPlan.padding) }];
  }));
  return { plans, measured, unit };
}
