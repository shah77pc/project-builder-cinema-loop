import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { withVerificationBrowser } from './runtime/check_browser_project.mjs';

const VIEWS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'laptop', width: 1024, height: 768 },
  { name: 'desktop', width: 1280, height: 900 },
];
const MAX_VARIANTS = 36;
const BROWSER_CHECK_BUDGET_MS = 120_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CONTRAST_REPAIRS_PER_VIEW = 24;
const RESPONSE_HEADERS = new Set(['content-type', 'content-security-policy', 'permissions-policy',
  'x-content-type-options', 'referrer-policy']);

export function previewAddress(value, origin) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
      (origin && url.origin !== origin) || url.hash ||
      !/^\/preview\/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\/index\.html$/.test(url.pathname)) {
    throw new Error('Browser checking requires a local project preview URL.');
  }
  return url;
}

function measurePage(selectors, motionSelectors) {
  const owned = '[data-project-builder-owned]';
  const childrenCache = new WeakMap();

  function logicalParent(element) {
    let parent = element.parentElement;
    while (parent?.matches(owned)) parent = parent.parentElement;
    return parent;
  }

  function logicalChildren(parent) {
    if (!parent) return [];
    if (!childrenCache.has(parent)) {
      const children = [...parent.children].flatMap(child => child.matches(owned) ? logicalChildren(child) : [child]);
      childrenCache.set(parent, children);
    }
    return childrenCache.get(parent);
  }

  function locator(element) {
    const parts = [];
    for (let node = element; node; node = logicalParent(node)) {
      if (node.id) {
        parts.push(node.localName + '#' + node.id);
        break;
      }
      if (node === document.body) {
        parts.push('body');
        break;
      }
      const parent = logicalParent(node);
      parts.push(node.localName + ':' + logicalChildren(parent).indexOf(node));
    }
    return parts.reverse().join('/');
  }

  function visible(element) {
    const { width, height } = element.getBoundingClientRect();
    return width > 1 && height > 1 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }

  function rgba(value) {
    const match = /^rgba?\((\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)(?:,\s*(\d+(?:\.\d+)?))?\)$/.exec(value);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)] : null;
  }

  function composite(under, over) {
    return under.map((channel, index) => channel * (1 - over[3]) + over[index] * over[3]);
  }

  function background(element) {
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.backgroundImage !== 'none' || style.mixBlendMode !== 'normal' || Number(style.opacity) !== 1) return null;
      const color = rgba(style.backgroundColor);
      if (!color) return null;
      layers.push(color);
      if (color[3] === 1) break;
    }
    return layers.reverse().reduce(composite, [255, 255, 255]);
  }

  function luminance(color) {
    const linear = color.map(channel => {
      const c = channel / 255;
      return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
    });
    return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
  }

  function physicalSelector(element) {
    const indices = [];
    for (let node = element; node !== document.body; node = node.parentElement) {
      if (!node?.parentElement) return null;
      indices.push(Array.prototype.indexOf.call(node.parentElement.children, node) + 1);
    }
    const selector = 'body' + indices.reverse().map(index => ` > :nth-child(${index})`).join('');
    return selector.length <= 200 ? selector : null;
  }

  function sampleText(element) {
    const label = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
      .map(node => node.textContent.trim()).join(' ').trim();
    if (!label || !visible(element)) return null;
    const style = getComputedStyle(element);
    const color = rgba(style.color);
    const backdrop = background(element);
    if (!color || !backdrop) return null;
    const text = luminance(composite(backdrop, color));
    const base = luminance(backdrop);
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    const minimum = large ? 3 : 4.5;
    const ratio = (Math.max(text, base) + .05) / (Math.min(text, base) + .05);
    const sample = { key: locator(element) + ':' + label.slice(0, 80), ratio, minimum };
    if (ratio < minimum) {
      const selector = physicalSelector(element);
      if (selector) {
        const white = 1.05 / (base + .05);
        const black = (base + .05) / .05;
        const dark = (base + .05) / (luminance([22, 22, 22]) + .05);
        const color = white >= black ? '#ffffff' : dark >= minimum ? '#161616' : '#000000';
        sample.repair = { selector, color };
      }
    }
    return sample;
  }

  function selectorTargets(queries) {
    return queries.flatMap(selector => {
      try {
        const matches = document.querySelectorAll(selector);
        return [{ selector, count: matches.length, elements: Array.from(matches).slice(0, 120) }];
      } catch {
        return [];
      }
    });
  }

  function cssList(value) {
    const values = [];
    let start = 0, depth = 0, quote = '';
    for (let index = 0; index < value.length; index++) {
      const character = value[index];
      if (character === '\\') { index++; continue; }
      if (quote) {
        if (character === quote) quote = '';
      } else if (character === '"' || character === "'") quote = character;
      else if (character === '(') depth++;
      else if (character === ')') depth--;
      else if (character === ',' && depth === 0) {
        values.push(value.slice(start, index).trim());
        start = index + 1;
      }
    }
    values.push(value.slice(start).trim());
    return values;
  }

  function readMotion(style, name, fields) {
    const values = [name, ...fields].map(field => cssList(style.getPropertyValue(field)));
    return values[0].map((_, index) => values.map(list => list[index % list.length]));
  }

  function seconds(value) {
    const amount = parseFloat(value);
    return value.endsWith('ms') ? amount / 1000 : amount;
  }

  function motionProfile(element, pseudo) {
    const style = getComputedStyle(element, pseudo);
    if (pseudo && (style.content === 'none' || style.content === 'normal')) return [];
    const transitions = readMotion(style, 'transition-property', ['transition-duration', 'transition-delay',
      'transition-timing-function', 'transition-behavior'])
      .filter(([name, duration, wait]) => name && name !== 'none' && seconds(duration) + seconds(wait) > 0);
    const animations = readMotion(style, 'animation-name', ['animation-duration', 'animation-delay',
      'animation-timing-function', 'animation-iteration-count', 'animation-direction', 'animation-fill-mode',
      'animation-play-state', 'animation-composition', 'animation-timeline', 'animation-range-start', 'animation-range-end'])
      .filter(([name, duration, wait, , count, , fill, , , timeline]) => name && name !== 'none' && Number(count) !== 0 &&
        (seconds(duration) > 0 || (duration === 'auto' && timeline && timeline !== 'auto' && timeline !== 'none') ||
          (seconds(wait) > 0 && fill !== 'none')));
    return [...transitions.map(record => ['transition', ...record]), ...animations.map(record => ['animation', ...record])];
  }

  const interactive = 'button, a[href], input, select, textarea, summary, [role="button"], [role="checkbox"], [contenteditable="true"], [tabindex]';
  const width = document.documentElement.clientWidth;
  const controls = [...document.querySelectorAll(interactive)].slice(0, 800).filter(element => {
    if (!visible(element) || element.matches(':disabled, [aria-disabled="true"]')) return false;
    const rectangle = element.getBoundingClientRect();
    return rectangle.right > 0 && rectangle.left < width;
  }).map(element => {
    const label = (element.getAttribute('aria-label') ||
      (element.matches('a,button,summary') ? element.textContent.trim().replace(/\s+/g, ' ') : '')).slice(0, 100);
    return { key: locator(element) + ':' + label, element };
  });

  function clipped(element) {
    const bounds = element.getBoundingClientRect();
    const margin = 2;
    if (bounds.left < -margin || bounds.right > width + margin) return true;
    for (let parent = element.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const clipX = style.overflowX === 'hidden' || style.overflowX === 'clip';
      const clipY = style.overflowY === 'hidden' || style.overflowY === 'clip';
      if (!clipX && !clipY) continue;
      const rect = parent.getBoundingClientRect();
      const left = rect.left + parent.clientLeft, top = rect.top + parent.clientTop;
      if (clipX && (bounds.left < left - margin || bounds.right > left + parent.clientWidth + margin)) return true;
      if (clipY && (bounds.top < top - margin || bounds.bottom > top + parent.clientHeight + margin)) return true;
    }
    return false;
  }

  const focusable = controls.filter(({ element }) => element.tabIndex >= 0 && !element.closest('[inert]'));
  const clippedControls = controls.filter(({ element }) => clipped(element));
  const assets = [...document.querySelectorAll('img, video, audio')].slice(0, 500).filter(element => {
    if (element.localName === 'img') return element.currentSrc && element.complete && element.naturalWidth === 0;
    return Boolean(element.error);
  }).map(locator);
  const identities = ({ elements, ...match }) => ({ ...match, identities: elements.map(locator) });
  const motionTargets = selectorTargets(motionSelectors);
  const bodyChildren = [...document.querySelectorAll('body *')];
  const motionElements = new Set([document.documentElement, document.body,
    ...controls.slice(0, 200).map(({ element }) => element),
    ...motionTargets.flatMap(({ elements }) => elements).slice(0, 200)]);
  for (const element of bodyChildren) {
    if (motionElements.size >= 600) break;
    if (!element.matches(owned + ', script, style, option')) motionElements.add(element);
  }
  const motion = [...motionElements].flatMap(element => {
    const key = locator(element);
    return [null, '::before', '::after'].flatMap(pseudo => motionProfile(element, pseudo)
      .map(profile => ({ key: key + (pseudo || ''), profile: JSON.stringify(profile) })));
  });
  const contrast = bodyChildren.slice(0, 2200)
    .filter(element => !element.matches('script, style, svg, path, option'))
    .map(sampleText).filter(Boolean);
  return { controls: controls.map(({ key }) => key), focusable: focusable.map(({ key }) => key),
    clipped: clippedControls.map(({ key }) => key), assets, protectedMatches: selectorTargets(selectors).map(identities),
    contrast, motion, motionTargets: motionTargets.map(identities),
    overflow: Math.max(0, Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - width) };
}

async function fulfillPreview(send, event, address, attempted) {
  const { requestId, request, resourceType } = event;
  let url;
  try { url = new URL(request.url); } catch { /* An unrecognized scheme is blocked below. */ }
  const approved = url?.origin === address.origin && url.pathname.startsWith(address.pathname.replace(/index\.html$/, '')) &&
    request.method === 'GET' && attempted.size < 128;
  const initial = resourceType === 'Document' && url?.href === address.href && !attempted.has('document');
  if (!approved || (resourceType === 'Document' && !initial)) {
    await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    return;
  }
  attempted.add(initial ? 'document' : requestId);
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2500) });
    if (initial && (!response.ok || !response.headers.get('content-type')?.startsWith('text/html'))) {
      throw new Error('Project preview did not return HTML.');
    }
    const length = Number(response.headers.get('content-length'));
    if (length > MAX_BODY_BYTES) throw new Error('Large preview asset');
    const raw = new Uint8Array(await response.arrayBuffer());
    if (raw.length > MAX_BODY_BYTES) throw new Error('Large preview asset');
    const responseHeaders = [...response.headers].filter(([name]) => RESPONSE_HEADERS.has(name))
      .map(([name, value]) => ({ name, value }));
    responseHeaders.push({ name: 'content-security-policy', value: "object-src 'none'; frame-src 'none'; worker-src 'none'" });
    await send('Fetch.fulfillRequest', { requestId, responseCode: response.status,
      responseHeaders, body: Buffer.from(raw).toString('base64') });
  } catch {
    await send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
  }
}

export async function withScopedPreviewPage(browser, address, view, task) {
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  let listener;
  try {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => browser.send(method, params, sessionId);
    const errors = [];
    const attempted = new Set();
    listener = event => {
      if (event.sessionId !== sessionId) return;
      if (event.method === 'Fetch.requestPaused') {
        void fulfillPreview(send, event.params, address, attempted).catch(() => {});
      } else if (event.method === 'Runtime.exceptionThrown') {
        const detail = event.params.exceptionDetails;
        errors.push(String(detail.exception?.description || detail.text).split('\n')[0].slice(0, 240));
      }
    };
    browser.handlers.add(listener);
    await Promise.all([
      send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }),
      send('Runtime.enable'),
      send('Emulation.setDeviceMetricsOverride', {
        width: view.width, height: view.height, deviceScaleFactor: 1, mobile: false,
      }),
      ...(view.touch ? [send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })] : []),
    ]);
    const { frameId, errorText } = await send('Page.navigate', { url: address.href });
    if (errorText) throw new Error(errorText);
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'project-design-verification' });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, contextId: executionContextId,
        returnByValue: true, timeout: 1200 });
      if (result.exceptionDetails || result.result?.value === undefined) throw new Error('Preview inspection failed.');
      return result.result.value;
    };
    const deadline = Date.now() + 3500;
    while (!(await evaluate("document.readyState === 'complete' && !!document.body"))) {
      if (Date.now() >= deadline) throw new Error('Preview did not finish loading.');
      await delay(40);
    }
    await delay(120);
    if ((await evaluate('location.href')) !== address.href) throw new Error('Preview navigated away from the project.');
    return await task({ evaluate, send, errors });
  } finally {
    if (listener) browser.handlers.delete(listener);
    await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
}

async function measure(browser, address, view, selectors, motionSelectors) {
  return withScopedPreviewPage(browser, address, view, async ({ evaluate, errors }) => ({
    ...await evaluate(`(${measurePage.toString()})(${JSON.stringify(selectors)}, ${JSON.stringify(motionSelectors)})`), errors,
  }));
}

export async function withScopedPreviewBrowser(task) {
  const denyProxy = createServer((_, res) => res.writeHead(403).end());
  denyProxy.on('connect', (_, socket) => socket.destroy());
  denyProxy.on('upgrade', (_, socket) => socket.destroy());
  try {
    denyProxy.listen(0, '127.0.0.1');
    await once(denyProxy, 'listening');
    const proxyOrigin = `http://127.0.0.1:${denyProxy.address().port}`;
    return await withVerificationBrowser(task, { proxyOrigin });
  } finally {
    denyProxy.closeAllConnections();
    denyProxy.close();
  }
}

function contrastRegressions(before, after) {
  const previous = new Map(before.contrast.map(sample => [sample.key, sample.ratio]));
  const samples = after.contrast.filter(sample => previous.has(sample.key));
  return { samples, reduced: samples.filter(sample => sample.ratio < sample.minimum &&
    previous.get(sample.key) - sample.ratio >= .25) };
}

function compare(before, after) {
  const absent = (prior, next) => {
    const available = new Set(next);
    return prior.filter(item => !available.has(item));
  };
  const compareViews = analyze => {
    const results = VIEWS.map((view, index) => ({ ...analyze(before[index], after[index]), name: view.name }));
    return { passed: results.every(result => result.passed),
      detail: results.map(result => `${result.name} ${result.detail}`).join(' · ') };
  };
  return [
    { name: 'Layout', ...compareViews((old, next) => ({ passed: next.overflow <= Math.max(2, old.overflow + 2),
      detail: `${next.overflow}px overflow (was ${old.overflow}px)` })) },
    { name: 'Controls', ...compareViews((old, next) => {
      const missing = absent(old.controls, next.controls).length;
      return { passed: missing === 0, detail: `${old.controls.length - missing}/${old.controls.length} retained` };
    }) },
    { name: 'Keyboard access', ...compareViews((old, next) => {
      const missing = absent(old.focusable, next.focusable).length;
      return { passed: missing === 0, detail: `${old.focusable.length - missing}/${old.focusable.length} focusable controls retained` };
    }) },
    { name: 'Clipped controls', ...compareViews((old, next) => {
      const added = absent(next.clipped, old.clipped).length;
      return { passed: added === 0, detail: `${added} newly clipped` };
    }) },
    { name: 'Script selectors', ...compareViews((old, next) => {
      const nextSelectors = new Map(next.protectedMatches.map(match => [match.selector, match]));
      const changed = old.protectedMatches.filter(match => {
        const replacement = nextSelectors.get(match.selector);
        return !replacement || match.count !== replacement.count ||
          match.identities.some((identity, index) => identity !== replacement.identities[index]);
      });
      const examples = changed.slice(0, 2).map(match => match.selector).join(', ');
      return { passed: changed.length === 0, detail: `${old.protectedMatches.length - changed.length}/${old.protectedMatches.length} preserved${examples ? ` (${examples})` : ''}` };
    }) },
    { name: 'Media assets', ...compareViews((old, next) => {
      const added = absent(next.assets, old.assets).length;
      return { passed: added === 0, detail: `${added} newly broken` };
    }) },
    { name: 'Script errors', ...compareViews((old, next) => {
      const previousErrors = new Set(old.errors);
      const added = next.errors.filter(error => !previousErrors.has(error)).length;
      return { passed: added === 0, detail: `${added} new` };
    }) },
    { name: 'Text contrast', ...compareViews((old, next) => {
      const { samples, reduced } = contrastRegressions(old, next);
      return { passed: reduced.length === 0, detail: `${reduced.length} regressions in ${samples.length} solid-background samples` };
    }) },
    { name: 'Component motion', ...compareViews((old, next) => {
      const available = new Map();
      const profileKey = ({ key, profile }) => JSON.stringify([key, profile]);
      for (const entry of next.motion) {
        const key = profileKey(entry);
        available.set(key, (available.get(key) ?? 0) + 1);
      }
      const lost = old.motion.filter(entry => {
        const key = profileKey(entry);
        const count = available.get(key) ?? 0;
        if (count > 0) available.set(key, count - 1);
        return count === 0;
      });
      const nextTargets = new Map(next.motionTargets.map(match => [match.selector, match]));
      const priorTargets = old.motionTargets.filter(match => match.count > 0);
      const brokenTargets = priorTargets.filter(match => {
        const replacement = nextTargets.get(match.selector);
        return !replacement || replacement.count < match.count ||
          absent(match.identities, replacement.identities).length > 0;
      });
      const examples = [...new Set([...brokenTargets.map(match => match.selector), ...lost.map(entry => entry.key)])]
        .slice(0, 2).map(value => value.slice(0, 100)).join(', ');
      const selectorDetail = priorTargets.length ?
        `, ${priorTargets.length - brokenTargets.length}/${priorTargets.length} selectors retained` : '';
      return { passed: lost.length === 0 && brokenTargets.length === 0,
        detail: `${old.motion.length - lost.length}/${old.motion.length} existing motion profiles retained${selectorDetail}${examples ? ` (${examples})` : ''}` };
    }) },
  ];
}

function contrastRepairs(before, after) {
  return VIEWS.flatMap((view, index) => {
    const { reduced } = contrastRegressions(before[index], after[index]);
    return reduced.filter(sample => sample.repair).slice(0, MAX_CONTRAST_REPAIRS_PER_VIEW)
      .map(({ repair }) => ({ ...repair, view: view.name, width: view.width }));
  });
}

export async function verifyDesignPreviews(originalUrl, variants, { selectors = [], motionSelectors = [], progress = () => {},
  repairContrast } = {}) {
  if (!Array.isArray(variants) || variants.length > MAX_VARIANTS) {
    throw new Error(`Check at most ${MAX_VARIANTS} design variants at a time.`);
  }
  const scriptSelectors = [...new Set(selectors.filter(selector => typeof selector === 'string' && selector.length <= 200))].slice(0, 40);
  const authoredMotion = [...new Set(motionSelectors.filter(selector => typeof selector === 'string' &&
    selector.trim() && selector.length <= 200))].slice(0, 40);
  const original = previewAddress(originalUrl);
  const addresses = variants.map(variant => previewAddress(variant.previewUrl, original.origin));
  return withScopedPreviewBrowser(async browser => {
    const snapshots = async address => {
      const measurements = await Promise.allSettled(VIEWS.map(view => measure(browser, address, view, scriptSelectors, authoredMotion)));
      const failed = measurements.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      return measurements.map(result => result.value);
    };
    const before = await snapshots(original);
    const deadline = Date.now() + BROWSER_CHECK_BUDGET_MS;
    const results = [];
    let passed = 0;
    for (const [index, variant] of variants.entries()) {
      let result;
      const timeLimitExceeded = Date.now() > deadline;
      try {
        if (timeLimitExceeded) throw new Error('The browser did not reach this variant.');
        const after = await snapshots(addresses[index]);
        let checks = compare(before, after);
        let contrastRepaired = false;
        const failures = checks.filter(check => !check.passed);
        if (typeof repairContrast === 'function' && failures.length === 1 && failures[0].name === 'Text contrast') {
          const repairs = contrastRepairs(before, after);
          if (repairs.length && Date.now() <= deadline && await repairContrast(variant, repairs)) {
            checks = compare(before, await snapshots(addresses[index]));
            contrastRepaired = checks.every(check => check.passed);
            const contrast = checks.find(check => check.name === 'Text contrast');
            contrast.detail += contrastRepaired ? ' · Foreground colors adjusted and rechecked' : ' · Foreground adjustment rechecked';
          }
        }
        result = { id: variant.id, passed: checks.every(check => check.passed), checks, contrastRepaired };
      } catch (error) {
        result = { id: variant.id, passed: false, contrastRepaired: false,
          checks: [{ name: timeLimitExceeded ? 'Browser time limit' : 'Browser check', passed: false, detail: error.message }] };
      }
      results.push(result);
      if (result.passed) passed++;
      progress({ completed: results.length, total: variants.length, passed });
    }
    return results;
  });
}
