import { inspectMarkup } from './design-inventory.mjs';

export function describeLayoutBlocks(domNodes, blocks) {
  const atOffset = new Map(domNodes.map(node => [node.start, node]));
  const children = new Map();
  for (const node of domNodes) {
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }
  return blocks.map(block => {
    const node = atOffset.get(block.start);
    if (!node) return { tag: block.tag };
    const heading = children.get(node.key)?.find(child => /^h[1-6]$/.test(child.tag) && child.label);
    return { key: node.key, tag: node.tag, id: node.id, label: node.label ?? heading?.label };
  });
}

function canonicalNodes(nodes) {
  const index = new Map(nodes.map(({ key }, position) => [key, position]));
  return nodes.map(({ parent, order, tag, id, classes, role, flags, refs, label, attributes, inputType }) =>
    [index.get(parent) ?? null, order, tag, id, classes, role, flags, refs, label, attributes, inputType]);
}

export async function retainsAuthoredDom(inventory, html) {
  if (inventory.domTruncated || !inventory.domNodes?.length) return null;
  const candidate = await inspectMarkup(html, true);
  if (candidate.domTruncated) return null;
  if (candidate.domNodes.length !== inventory.domNodes.length) return false;
  return JSON.stringify(canonicalNodes(inventory.domNodes)) === JSON.stringify(canonicalNodes(candidate.domNodes));
}
