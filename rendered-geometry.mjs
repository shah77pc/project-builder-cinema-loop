import { previewAddress, withScopedPreviewBrowser, withScopedPreviewPage } from './design-browser.mjs';

const VIEWS = [
  { name: 'Phone', width: 390, height: 844, touch: true },
  { name: 'Tablet', width: 768, height: 1024, touch: true },
  { name: 'Laptop', width: 1024, height: 768 },
  { name: 'Desktop', width: 1280, height: 900 },
];

// Serialized into the same isolated Chromium world that checks Builder previews.
export function measureRenderedGeometry(name, maxBoxes = 500) {
  const unrendered = new Set(['head', 'meta', 'link', 'style', 'script', 'template', 'title', 'noscript', 'base']);
  const structural = new Set(['html', 'body', 'main', 'section', 'article', 'header', 'footer', 'nav', 'aside',
    'form', 'fieldset', 'dialog', 'details', 'table', 'ul', 'ol', 'figure', 'canvas', 'svg']);
  const controls = new Set(['button', 'input', 'textarea', 'select', 'summary', 'a', 'label']);
  const sensitive = /password|secret|credential|bearer|api[ _-]?key|[a-z0-9+/_-]{25,}/i;
  const nameToken = /^[a-z_][a-z0-9_.:-]{0,62}$/i;
  const labelText = /^[\p{L}\p{N} _.,'!&()+-]{1,64}$/u;
  const visited = new Set();
  const records = [];
  const idCounts = new Map();
  const stack = [{ element: document.documentElement, parent: null, order: 0 }];
  const cursorLimit = 10_000;
  const round = number => Math.round(number * 100) / 100;
  let scannedNodes = 0;

  function childrenOf(element) {
    if (element.localName === 'slot') {
      const assigned = element.assignedElements({ flatten: true });
      if (assigned.length) return assigned;
    }
    return [...(element.shadowRoot?.children ?? element.children)];
  }

  function logicalChildren(element) {
    const pending = childrenOf(element).reverse();
    const children = [];
    while (pending.length) {
      const child = pending.pop();
      if (!child.hasAttribute('data-project-builder-owned')) {
        children.push(child);
        continue;
      }
      const nested = childrenOf(child);
      for (let index = nested.length - 1; index >= 0; index--) pending.push(nested[index]);
    }
    return children;
  }

  function compactPath(path) {
    if (path.length <= 152) return path;
    let hash = 2166136261;
    for (const character of path) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
    return path.slice(0, 138) + '~' + (hash >>> 0).toString(36);
  }

  while (stack.length && scannedNodes < cursorLimit) {
    const { element, parent, order } = stack.pop();
    if (!element || visited.has(element)) continue;
    visited.add(element);
    scannedNodes++;
    const tag = element.localName;
    if (unrendered.has(tag)) continue;

    const scope = compactPath(`${parent?.path ?? ''}/${tag}[${order}]`);
    const domId = nameToken.test(element.id) && !sensitive.test(element.id) ? element.id : '';
    const record = { element, tag, parent, path: scope, domId };
    const children = logicalChildren(element);
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push({ element: children[index], parent: record, order: index });
    }
    if (domId) idCounts.set(domId, (idCounts.get(domId) ?? 0) + 1);
    records.push(record);
  }

  const boxRecords = [];
  for (const record of records) {
    const { element, tag, domId } = record;
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) continue;
    const { x, y, width, height } = element.getBoundingClientRect();
    if (width <= 0 || height <= 0 || ![x, y, width, height].every(Number.isFinite)) continue;
    const root = tag === 'html' || tag === 'body';
    const svgDetail = tag !== 'svg' && element.ownerSVGElement !== null && element.ownerSVGElement !== undefined;
    const authored = (element.getAttribute('aria-label') ?? '').trim().replace(/\s+/g, ' ');
    const type = element.getAttribute('role')?.trim();
    const role = type && /^[a-z][a-z -]{1,60}$/i.test(type) ? type : undefined;
    const classes = [...element.classList].filter(item => nameToken.test(item) && !sensitive.test(item)).slice(0, 6);
    const label = labelText.test(authored) && !sensitive.test(authored) ? authored : undefined;
    const id = domId && idCounts.get(domId) === 1 ? '#' + domId : record.path;
    const priority = root ? 10 : structural.has(tag) || controls.has(tag) || role || domId ? 5
      : svgDetail ? 0 : element.childElementCount ? 3 : 1;
    const rect = { x: round(x + window.scrollX), y: round(y + window.scrollY), width: round(width), height: round(height) };
    if (rect.width > 0 && rect.height > 0) boxRecords.push({ record, id, role, classes, label, rect, priority });
  }

  const retained = boxRecords.length <= maxBoxes
    ? new Set(boxRecords)
    : new Set([...boxRecords].sort((left, right) => right.priority - left.priority).slice(0, maxBoxes));
  const retainedId = new Map(boxRecords.filter(box => retained.has(box)).map(box => [box.record, box.id]));
  const siblingCounts = new Map();
  const nodes = boxRecords.filter(box => retained.has(box)).map(({ record, id, role, classes, label, rect }) => {
    let parent = record.parent;
    while (parent && !retainedId.has(parent)) parent = parent.parent;
    const order = siblingCounts.get(parent) ?? 0;
    siblingCounts.set(parent, order + 1);
    return {
      id, parentId: parent ? retainedId.get(parent) : null, order, tag: record.tag,
      ...(record.domId ? { domId: record.domId } : {}), ...(role ? { role } : {}), ...(label ? { label } : {}),
      ...(classes.length ? { classes } : {}), rect,
    };
  });
  return {
    viewport: { name, width: window.innerWidth, height: window.innerHeight,
      contentWidth: document.documentElement.clientWidth, contentHeight: document.documentElement.clientHeight },
    nodes, totalNodes: boxRecords.length, scannedNodes, truncated: stack.length > 0 || retained.size < boxRecords.length,
  };
}

export async function inspectRenderedGeometry(previewUrl, { progress = () => {} } = {}) {
  const address = previewAddress(previewUrl);
  return withScopedPreviewBrowser(async browser => {
    const samples = await Promise.allSettled(VIEWS.map(async view => {
      const snapshot = await withScopedPreviewPage(browser, address, view, async ({ evaluate }) => {
        await evaluate('Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 250))]).then(() => true)');
        return evaluate(`(${measureRenderedGeometry.toString()})(${JSON.stringify(view.name)})`);
      });
      progress(`${view.name} preview. Measured ${snapshot.nodes.length} rendered ${snapshot.nodes.length === 1 ? 'box' : 'boxes'}.`);
      return snapshot;
    }));
    const views = samples.flatMap(sample => sample.status === 'fulfilled' ? [sample.value] : []);
    if (!views.length) throw samples[0].reason;
    return {
      views,
      unavailableViews: VIEWS.filter((_, index) => samples[index].status === 'rejected').map(view => view.name),
    };
  });
}
