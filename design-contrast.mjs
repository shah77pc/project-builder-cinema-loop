const VIEWPORTS = new Map([
  [390, '(width < 579px)'],
  [768, '(579px <= width < 896px)'],
  [1024, '(896px <= width < 1152px)'],
  [1280, '(width >= 1152px)'],
]);
const SELECTOR = /^body(?: > :nth-child\([1-9][0-9]{0,3}\)){1,14}$/;
const COLORS = new Set(['#161616', '#000000', '#ffffff']);

export function repairDesignContrast(variant, repairs) {
  const index = variant.files.find(file => file.path === 'index.html');
  const position = variant.contrastInsertAt;
  if (!index || !Number.isSafeInteger(position) || position < 0 || !index.content.startsWith('</style>', position)) return false;

  const byViewport = new Map();
  for (const { selector, color, width } of repairs.slice(0, 160)) {
    if (typeof selector !== 'string' || !SELECTOR.test(selector) || !COLORS.has(color) || !VIEWPORTS.has(width)) continue;
    if (!byViewport.has(width)) byViewport.set(width, new Map());
    byViewport.get(width).set(selector, color);
  }
  if (!byViewport.size) return false;

  const corrections = [...byViewport].map(([width, changes]) => {
    const overrides = [...changes].map(([selector, color]) =>
      `body:is(body, #project-builder-contrast-override)${selector.slice(4)} { color: ${color} !important; }`);
    return `@media ${VIEWPORTS.get(width)} {\n${overrides.join('\n')}\n}`;
  }).join('\n');
  const content = `${index.content.slice(0, position)}\n${corrections}\n${index.content.slice(position)}`;
  variant.files = variant.files.map(file => file === index ? { ...file, content } : file);
  return true;
}
