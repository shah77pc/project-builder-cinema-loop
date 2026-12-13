import { inspectMarkup } from './design-inventory.mjs';

export const LAYOUT_LABELS = { contained: 'Centered layout', wide: 'Wide layout', split: 'Split styling',
  stacked: 'Stacked panels', cards: 'Card grid', sidebar: 'Primary area and sidebar' };
const STRUCTURAL = new Set(['stacked', 'cards', 'sidebar']);

function stripOwnedWrappers(html, tags) {
  let result = html;
  for (const { start, end } of [...tags].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

function eligibleBlocks(source, candidates) {
  const blocks = [];
  let run = [];
  for (const candidate of candidates) {
    if (run.length) {
      const previous = run.at(-1);
      const gap = source.slice(previous.end, candidate.start);
      if (previous.parent !== candidate.parent || !/^\s*$/.test(gap)) run = [];
    }
    run.push(candidate);
    if (run.length > blocks.length) blocks.splice(0, blocks.length, ...run);
  }
  return blocks;
}

export async function inspectLayoutAnchors(html) {
  let source = html;
  let markup = await inspectMarkup(source);
  if (markup.ownedLayoutTags.length) {
    source = stripOwnedWrappers(source, markup.ownedLayoutTags);
    markup = await inspectMarkup(source);
  }
  return { source, headEnd: markup.headEnd, ownedStyle: markup.ownedStyle, mainSections: markup.mainSections,
    blocks: eligibleBlocks(source, markup.mainBlocks) };
}

export function applyDesignLayout({ source, blocks }, layout) {
  if (!STRUCTURAL.has(layout)) return { html: source, structural: false };
  if (blocks.length < 2) throw new Error('A structural design needs two sibling sections.');
  const start = blocks[0].start, end = blocks.at(-1).end;
  const outer = `<div data-project-builder-owned="layout" data-project-builder-layout="${layout}">`;
  let content;
  if (layout === 'sidebar') {
    const firstEnd = blocks[0].end, secondStart = blocks[1].start;
    content = '<div data-project-builder-owned="primary" class="pb-layout-primary">' +
      source.slice(start, firstEnd) + '</div>' + source.slice(firstEnd, secondStart) +
      '<aside data-project-builder-owned="secondary" class="pb-layout-secondary">' +
      source.slice(secondStart, end) + '</aside>';
  } else {
    const tag = layout === 'cards' ? 'article' : 'div';
    content = blocks.map((block, index) => {
      const gap = index === 0 ? '' : source.slice(blocks[index - 1].end, block.start);
      return `${gap}<${tag} data-project-builder-owned="panel" class="pb-layout-panel">` +
        source.slice(block.start, block.end) + `</${tag}>`;
    }).join('');
  }
  return { html: source.slice(0, start) + outer + content + '</div>' + source.slice(end), structural: true };
}
