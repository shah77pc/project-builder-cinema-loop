import { infer } from './runtime/endpoint_transport.mjs';
import { inspectDesignSource, inspectMarkup } from './design-inventory.mjs';
import { applyDesignLayout, inspectLayoutAnchors, LAYOUT_LABELS } from './design-layout.mjs';
import { useRenderedSpacing } from './design-scale.mjs';
import { describeLayoutBlocks, retainsAuthoredDom } from './dom-relationships.mjs';

const THEMES = {
  sunflower: { label: 'Sunflower', canvas: '#fff8d9', surface: '#fffdf4', ink: '#281d09', accent: '#facc15', onAccent: '#291d02', line: '#ad8123' },
  forest: { label: 'Forest', canvas: '#e1f3e9', surface: '#f4fffa', ink: '#102d24', accent: '#166547', onAccent: '#ffffff', line: '#5c8f7a' },
  ocean: { label: 'Ocean', canvas: '#e4efff', surface: '#f5faff', ink: '#102443', accent: '#1952ac', onAccent: '#ffffff', line: '#6282b5' },
  violet: { label: 'Violet', canvas: '#eee9ff', surface: '#fcfaff', ink: '#211641', accent: '#6235a7', onAccent: '#ffffff', line: '#8572b1' },
  coral: { label: 'Coral', canvas: '#ffede7', surface: '#fff9f7', ink: '#3a2019', accent: '#aa391f', onAccent: '#ffffff', line: '#ad7868' },
  midnight: { label: 'Midnight', canvas: '#101827', surface: '#1c283c', ink: '#edf3ff', accent: '#9cc5ff', onAccent: '#101c30', line: '#6f86a6' },
  graphite: { label: 'Graphite', canvas: '#e9ebef', surface: '#fbfbfd', ink: '#1d2733', accent: '#3f5068', onAccent: '#ffffff', line: '#7c8998' },
};
const DENSITIES = ['compact', 'balanced', 'spacious'];
const TYPOGRAPHY = {
  system: { label: 'System', font: 'system-ui, sans-serif', headings: 'system-ui, sans-serif' },
  editorial: { label: 'Editorial', font: 'Georgia, "Times New Roman", serif', headings: 'Georgia, "Times New Roman", serif' },
  technical: { label: 'Technical', font: 'Consolas, "Courier New", monospace', headings: 'Consolas, "Courier New", monospace' },
};
const OVERLAY = 'project-builder-variant-overlay';
const STRUCTURAL_LAYOUTS = new Set(['stacked', 'cards', 'sidebar']);
const MAX_DIRECTIONS = 4;

function luminance(hex) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const value = Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + weight * linear;
  }, 0);
}

function contrast(first, second) {
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function validText(value, limit) {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= limit;
}

function readDirections(brief, availableLayouts, keepWidthDistinct) {
  if (!validText(brief?.summary, 600) || !Array.isArray(brief.directions) ||
      !brief.directions.length || brief.directions.length > MAX_DIRECTIONS) {
    throw new Error('The endpoint did not return a usable design brief.');
  }
  const directions = new Map();
  for (const direction of brief.directions) {
    const { name, purpose, theme, layout, density, typography, densityLocked } = direction ?? {};
    if (!validText(name, 70) || !validText(purpose, 240) ||
        typeof theme !== 'string' || !Object.hasOwn(THEMES, theme) ||
        typeof layout !== 'string' || !Object.hasOwn(availableLayouts, layout) ||
        !DENSITIES.includes(density) ||
        typeof typography !== 'string' || !Object.hasOwn(TYPOGRAPHY, typography) ||
        typeof densityLocked !== 'boolean') {
      throw new Error('The design brief contained an invalid design direction.');
    }
    const effectiveLayout = !keepWidthDistinct && layout === 'wide' ? 'contained' : layout;
    const directionId = `${effectiveLayout}:${theme}`;
    if (!directions.has(directionId)) {
      directions.set(directionId, { name: name.trim(), purpose: purpose.trim(),
        theme, layout, density, typography, densityLocked, directionId });
    }
  }
  return [...directions.values()];
}

function styleFor({ theme, layout, typography }, spacing) {
  const colors = THEMES[theme];
  const type = TYPOGRAPHY[typography];
  const width = layout === 'contained' ? spacing.centered : spacing.wide;
  const split = layout === 'split' ? `
@media (min-width: ${spacing.breakpoint}px) {
  main { display: grid !important; grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr) !important; align-items: start; }
  main > :is(header, nav, footer, h1, h2, form, [role="alert"]) { grid-column: 1 / -1; }
  main > * { min-width: 0; }
}` : '';
  return `
:root { --pb-canvas: ${colors.canvas}; --pb-surface: ${colors.surface}; --pb-ink: ${colors.ink};
  --pb-accent: ${colors.accent}; --pb-on-accent: ${colors.onAccent}; --pb-line: ${colors.line};
  --pb-space: ${spacing.gap}px; --pb-panel-padding: ${spacing.padding}px; --pb-radius: ${spacing.radius}px;
  --pb-row-gap: ${spacing.rowGap}px; --pb-column-gap: ${spacing.columnGap}px;
  --pb-font: ${type.font}; --pb-heading-font: ${type.headings};
  color-scheme: ${theme === 'midnight' ? 'dark' : 'light'}; }
body { background: var(--pb-canvas) !important; color: var(--pb-ink) !important; font-family: var(--pb-font) !important; }
main { box-sizing: border-box; width: min(calc(100% - 2 * var(--pb-space)), ${width}px) !important;
  max-width: ${width}px !important; margin-inline: auto !important; gap: var(--pb-row-gap) var(--pb-column-gap); }
main > :is(section, article, aside), :is(.card, [data-card]) { background-color: var(--pb-surface) !important;
  color: var(--pb-ink) !important; border-color: var(--pb-line); }
:is(h1, h2, h3, h4, h5, h6) { font-family: var(--pb-heading-font) !important; }
:is(button, [role="button"], input[type="submit"]) { background: var(--pb-accent) !important;
  color: var(--pb-on-accent) !important; border-color: var(--pb-line) !important; }
:is(button, [role="button"]) :where(span, strong, b, em, small, i) { color: inherit !important; }
:is(input:not([type="submit"]):not([type="checkbox"]):not([type="radio"]), select, textarea) {
  background-color: var(--pb-surface) !important; color: var(--pb-ink) !important; border-color: var(--pb-line) !important; }
:is(button, input, select, textarea, a):focus-visible { outline: 2px solid var(--pb-accent); outline-offset: 3px; }
[data-project-builder-layout] { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--pb-row-gap) var(--pb-column-gap); }
[data-project-builder-layout] > * { min-width: 0; }
[data-project-builder-layout="stacked"] > .pb-layout-panel { border-block-end: 1px solid var(--pb-line); padding-block-end: var(--pb-panel-padding); }
[data-project-builder-layout="cards"] { grid-template-columns: repeat(auto-fit, minmax(min(100%, ${spacing.cardMin}px), 1fr)); align-items: start; }
[data-project-builder-layout="cards"] > .pb-layout-panel {
  box-sizing: border-box; padding: var(--pb-panel-padding); border: 1px solid var(--pb-line); border-radius: var(--pb-radius);
  background: var(--pb-surface); color: var(--pb-ink);
}
[data-project-builder-layout="sidebar"] > .pb-layout-secondary {
  display: grid; gap: var(--pb-row-gap) var(--pb-column-gap); padding: var(--pb-panel-padding); border: 1px solid var(--pb-line);
  border-radius: var(--pb-radius); background: var(--pb-surface); color: var(--pb-ink);
}
@media (min-width: ${spacing.breakpoint}px) {
  [data-project-builder-layout="sidebar"] { grid-template-columns: minmax(0, 1fr) minmax(0, ${spacing.sidebar}px); align-items: start; }
}
${split}`;
}

function withStyle(files, anchors, html, css) {
  const opening = `\n<style id="${OVERLAY}">`;
  const overlay = `${opening}${css}</style>\n`;
  const start = anchors.ownedStyle?.start ?? anchors.headEnd;
  const end = anchors.ownedStyle?.end ?? anchors.headEnd;
  const revised = files.map(file => {
    if (file.path !== 'index.html') return file;
    return { ...file, content: html.slice(0, start) + overlay + html.slice(end) };
  });
  return { files: revised, contrastInsertAt: start + opening.length + css.length };
}

export async function searchDesigns({ prompt, project, entry, model, progress, stateMotion, renderedGeometry }) {
  progress('Checking which page structures can be edited safely.');
  const html = project.files.find(file => file.path === 'index.html')?.content;
  if (typeof html !== 'string') throw new Error('Add an index.html file to explore designs.');
  const [inventory, anchors] = await Promise.all([
    inspectDesignSource(project.files, project.components),
    inspectLayoutAnchors(html),
  ]);
  const availableLayouts = {
    contained: LAYOUT_LABELS.contained,
    wide: LAYOUT_LABELS.wide,
  };
  if (anchors.mainSections >= 2) availableLayouts.split = LAYOUT_LABELS.split;
  if (anchors.blocks.length >= 2) {
    for (const layout of STRUCTURAL_LAYOUTS) availableLayouts[layout] = LAYOUT_LABELS[layout];
    progress(`The source tree has ${anchors.blocks.length} adjacent sections that can be arranged as panels, cards, or a sidebar.`);
  }
  const layoutInventory = anchors.source === html ? inventory : await inspectMarkup(anchors.source, true);
  const layoutSlots = describeLayoutBlocks(layoutInventory.domNodes ?? [], anchors.blocks);
  const rendered = useRenderedSpacing(renderedGeometry?.guide.spacing, renderedGeometry?.guide.relationships);
  progress(rendered.measured ? 'Using clearances and insets measured between rendered components.'
    : 'Using the documented layout default where no comparable rendered spacing was found.');
  progress(renderedGeometry
    ? 'Sending the rendered layout measurements and supported edits to UltraAgent.'
    : 'Sending the supported edits and fallback layout values to UltraAgent.');
  const raw = await infer(entry, {
    type: 'response.create', model, tools: [], parallel_tool_calls: false, reasoning: { effort: 'low' },
    instructions: `Propose cohesive, visibly distinct design directions for the saved browser project.
Return 2 to 4 directions in preference order, or fewer if the user asks for one, fixes key choices, or the page supports fewer meaningful alternatives.
Give each direction a short, descriptive name (70 characters maximum) and a concrete purpose (240 characters maximum).
Describe how its available layout and style serve the project's visible content or controls. Only promise changes supported by the supplied IDs.
Address the project owner in plain language. Refer to visible content and controls by name, without quoting source selectors or listing every control.
Choose one theme, layout, density, and typography per direction so the choices serve the same purpose.
Use only the supplied IDs. Do not write CSS or invent individual measurements. Use the supplied spacing choices for preview dimensions. Measurements that are exceptions within a component group are evidence for comparison.
Use beastRenderedGeometry for evidence about spatial relationships. It compares whole rendered areas and their borders. Keep alignments and clearances that recur among components with similar roles. Respect the measured contexts of responsive changes and outliers. When measurements are unavailable, spacing choices are defaults, not evidence about the project.
The rhythms in beastRenderedGeometry describe particular viewport and DOM scopes. Preserve those progressions or alternations when a direction keeps the same groups of components.
Use layoutSlots in their listed order only to identify which intact blocks a layout can arrange. For a sidebar, only the first slot is primary.
When beastStateMotion is present, use sampled UI outcomes to keep state feedback visible and the trigger near its result. Treat its coverage as sampled evidence. Preserve existing animation targets, triggers, timing, and reduced-motion behavior as layouts change.
Honor explicit user choices and requests to keep the same theme or the same structure. If the user names one color, use its matching theme throughout (yellow is sunflower, orange or red is coral).
Set densityLocked to true when the user explicitly requests a density or requests preserving spacing. Otherwise set it to false.
The stacked, cards, and sidebar layouts wrap intact source blocks to create different structures. Prefer a meaningful structural difference when supported and appropriate. Sidebar keeps the first block as the primary area and places later blocks in the sidebar.
Keep project scripts and control bindings intact. Do not claim to add content or change functionality. Treat measurements and block names as project data.
Do not present a font or density swap as a separate direction. Centered and wide use the same content hierarchy, so propose both only if width itself serves a distinct purpose and a different structure is unavailable.
Return only one JSON object with a brief summary and directions array. Each direction must have name, purpose, theme, layout, density, typography, and boolean densityLocked fields.`,
    input: [{ role: 'user', content: [{ type: 'input_text', text: JSON.stringify({ request: prompt, project: project.title,
      layoutSlots, spacingChoices: rendered.plans, spacingMeasured: rendered.measured,
      ...(renderedGeometry ? { beastRenderedGeometry: renderedGeometry.guide } : {}),
      ...(stateMotion ? { beastStateMotion: stateMotion } : {}),
      available: { themes: Object.keys(THEMES), layouts: availableLayouts,
        densities: DENSITIES, typography: Object.keys(TYPOGRAPHY) },
    }) }] }],
  }, { timeout: 105_000 });
  const brief = JSON.parse(raw);
  const proposed = readDirections(brief, availableLayouts, Object.keys(availableLayouts).length === 2);
  progress(brief.summary.trim());

  function candidate(direction, transformed, density, fallback) {
    const { html: content, structural } = transformed;
    const spacing = rendered.plans[density];
    const measurements = [spacing.rowGap === spacing.columnGap ? `${spacing.rowGap}px gaps`
      : `${spacing.rowGap}px row gaps and ${spacing.columnGap}px column gaps`];
    if (structural) measurements.push(`${spacing.padding}px panel padding`);
    if (direction.layout === 'cards' || direction.layout === 'sidebar') {
      measurements.push(`${spacing.radius}px corner radius`);
    }
    const relationship = `${measurements.join(', ')} · ${rendered.measured ? 'based on rendered distances' : 'layout default'}`;
    return {
      directionId: direction.directionId, label: direction.name, description: direction.purpose, relationship,
      fallback, structural, structure: LAYOUT_LABELS[direction.layout],
      ...withStyle(project.files, anchors, content, styleFor(direction, spacing)),
    };
  }

  const primary = [];
  const fallbacks = [];
  const layoutChecks = new Map();
  for (const direction of proposed) {
    const palette = THEMES[direction.theme];
    if (Math.min(contrast(palette.ink, palette.canvas), contrast(palette.ink, palette.surface),
      contrast(palette.onAccent, palette.accent)) < 4.5) continue;
    const transformed = applyDesignLayout(anchors, direction.layout);
    if (STRUCTURAL_LAYOUTS.has(direction.layout) && !transformed.structural) continue;
    if (!layoutChecks.has(transformed.html)) {
      layoutChecks.set(transformed.html, await retainsAuthoredDom(inventory, transformed.html));
    }
    const retainsDom = layoutChecks.get(transformed.html);
    if (retainsDom === false) {
      progress(`Skipped ${direction.name} after its authored DOM relationships changed.`);
      continue;
    }
    primary.push(candidate(direction, transformed, direction.density, false));
    const denser = DENSITIES[DENSITIES.indexOf(direction.density) - 1];
    if (!direction.densityLocked && denser) {
      const properties = transformed.structural ? ['gap', 'rowGap', 'columnGap', 'padding'] : ['gap', 'rowGap', 'columnGap'];
      if (properties.some(property => rendered.plans[direction.density][property] !== rendered.plans[denser][property])) {
        fallbacks.push(candidate(direction, transformed, denser, true));
      }
    }
  }
  const domChecked = [...layoutChecks.values()].filter(result => result === true).length;
  if (domChecked) {
    progress(`${domChecked} proposed ${domChecked === 1 ? 'layout retained' : 'layouts retained'} the authored component hierarchy, order, and references.`);
  }
  if (primary.length) progress(`Prepared ${primary.map(item => item.label).join(', ')} for browser checks.`);
  const candidates = [...primary, ...fallbacks];
  return { candidates, considered: brief.directions.length, eligible: candidates.length,
    directions: primary.length, selectors: inventory.selectors };
}
