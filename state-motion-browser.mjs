import { setTimeout as delay } from 'node:timers/promises';
import { previewAddress, withScopedPreviewBrowser, withScopedPreviewPage } from './design-browser.mjs';
import { measureRenderedGeometry } from './rendered-geometry.mjs';
import { installStateObserver } from './state-observer.mjs';

const defaultViewport = { width: 1280, height: 900 };
const idleWindow = 1500;
const actionWindow = 1450;
const keyboardWindow = 700;
const maxControls = 12;
const maxOptionsPerControl = 3;
const maxFollowups = 10;
const maxDepth = 4;
const concurrency = 3;
const auditBudget = 30_000;
const maxEventTargetHints = 36;
const observer = 'window.__projectBuilderStateObserver';
const settledLayout = `(${measureRenderedGeometry.toString()})("Interaction state")`;
const keyCodes = { Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Space: 32 };

function inspectControls() {
  const query = 'button, summary, input, select, textarea, a[href^="#"], [role="button"], [role="tab"], ' +
    '[role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role="menuitem"], ' +
    '[role="menuitemcheckbox"], [role="menuitemradio"], [role="treeitem"], [role="combobox"], [aria-expanded][tabindex]';

  function visible(element) {
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0 && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      !element.closest('[inert], [aria-hidden="true"]');
  }

  function locator(element) {
    const parts = [];
    for (let node = element; node; node = node.parentElement) {
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      if (node.id && /^[a-zA-Z][\w-]{0,95}$/.test(node.id)) {
        const id = '#' + CSS.escape(node.id);
        if (document.querySelectorAll(id).length === 1) {
          parts.unshift(id);
          break;
        }
      }
      if (!node.parentElement) break;
      parts.unshift(':nth-child(' + (Array.prototype.indexOf.call(node.parentElement.children, node) + 1) + ')');
    }
    return parts.join(' > ');
  }

  function label(element, index) {
    const linked = element.labels?.[0];
    const linkedText = linked ? [...linked.childNodes].filter(node => node !== element).map(node => node.textContent).join(' ') : '';
    const authored = element.getAttribute('aria-label') || element.getAttribute('title') ||
      linkedText ||
      (element.matches('button, summary, a, [role]:not(input,select,textarea)') ? element.textContent : '') ||
      element.getAttribute('placeholder');
    const text = authored?.replace(/\s+/g, ' ').trim().slice(0, 64);
    return text && !/\b(?:Bearer\s+\S+|ghp_\w+|sk-[\w-]+|[\w-]{36,})\b/i.test(text) ? text : element.localName + ' ' + (index + 1);
  }

  const stateAttributes = ['aria-checked', 'aria-expanded', 'aria-pressed', 'aria-selected', 'data-state', 'data-open'];
  function controlState(element) {
    const checked = element.matches('input[type="checkbox"],input[type="radio"]') ? element.checked : null;
    const open = element.matches('summary') ? element.parentElement?.open : null;
    return JSON.stringify([checked, open, ...stateAttributes.map(name => element.getAttribute(name))]);
  }

  const stateSelectors = { hover: [], focus: [] };
  function collectStateSelector(selector, pattern, result) {
    const match = pattern.exec(selector);
    if (!match) return;
    const prefix = selector.slice(0, match.index);
    const subject = !prefix || /[>+~\s]$/.test(prefix) ? prefix + '*' : prefix;
    result.push(subject.trim());
  }
  function collectSelectors(rules) {
    for (const rule of rules) {
      if (stateSelectors.hover.length + stateSelectors.focus.length >= 100) return;
      if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
      if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
      if (typeof rule.selectorText === 'string') {
        for (const selector of rule.selectorText.split(',')) {
          collectStateSelector(selector, /:hover\b/, stateSelectors.hover);
          collectStateSelector(selector, /:focus(?:-visible|-within)?\b/, stateSelectors.focus);
        }
      } else if (rule.cssRules) {
        collectSelectors(rule.cssRules);
      }
    }
  }
  for (const sheet of document.styleSheets) {
    try { collectSelectors(sheet.cssRules); }
    catch { /* Some stylesheet rules are inaccessible to page scripts. */ }
  }

  function usesStateStyle(element, selectors) {
    return selectors.some(selector => {
      try { return Boolean(element.closest(selector)); }
      catch { return false; }
    });
  }

  const editable = new Set(['text', 'search', 'range', 'number']);
  const candidates = [...document.querySelectorAll(query)].filter(visible);
  const controls = [], skipped = [];
  for (const [index, element] of candidates.slice(0, 120).entries()) {
    const input = element.localName === 'input';
    const canEdit = input && editable.has(element.type) || element.matches('select, textarea');
    const action = canEdit ? 'edit' : 'click';
    const name = label(element, index);
    const selector = locator(element);
    if (!selector || selector.length > 240) continue;
    const trigger = (action === 'edit' ? 'Edit ' : 'Activate ') + name;
    if (element.matches(':disabled, [aria-disabled="true"], [readonly]')) {
      skipped.push({ trigger, reason: 'Unavailable on the initial screen.' });
      continue;
    }
    if (input && !canEdit && !['button', 'checkbox', 'radio', 'reset', 'submit'].includes(element.type)) {
      skipped.push({ trigger, reason: 'This input type was outside the automatic audit.' });
      continue;
    }
    if (element.closest('a[href]:not([href^="#"])')) {
      skipped.push({ trigger, reason: 'The control leads to another page.' });
      continue;
    }
    const select = element instanceof HTMLSelectElement;
    const options = select ? [...element.options].flatMap((option, optionIndex) =>
      !option.disabled && !option.parentElement?.disabled && optionIndex !== element.selectedIndex ? [optionIndex] : []) : [];
    if (select && !options.length) {
      skipped.push({ trigger, reason: 'This list has no available alternative.' });
      continue;
    }
    controls.push({ trigger, action, selector, state: controlState(element), select, options,
      focusable: element.tabIndex >= 0 || element.hasAttribute('tabindex'),
      hover: usesStateStyle(element, stateSelectors.hover), focus: usesStateStyle(element, stateSelectors.focus) });
  }
  return { controls, skipped, hasCanvas: [...document.querySelectorAll('canvas')].some(visible),
    omitted: Math.max(0, candidates.length - 120) };
}

function pointerTarget(selector) {
  const element = document.querySelector(selector);
  if (!element || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
      element.matches(':disabled, [aria-disabled="true"]') || element.closest('[inert], [aria-hidden="true"], a[href]:not([href^="#"])')) return null;
  element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const bounds = element.getBoundingClientRect();
  const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
  const left = Math.max(0, bounds.left), right = Math.min(width, bounds.right);
  const top = Math.max(0, bounds.top), bottom = Math.min(height, bounds.bottom);
  if (left >= right || top >= bottom) return null;
  for (const [horizontal, vertical] of [[.5, .5], [.25, .5], [.75, .5], [.5, .25], [.5, .75]]) {
    const x = left + (right - left) * horizontal, y = top + (bottom - top) * vertical;
    if (element.contains(document.elementFromPoint(x, y))) return { x, y };
  }
  return null;
}

function pointerOutside(selector) {
  const element = document.querySelector(selector);
  const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
  for (const [x, y] of [[1, 1], [width - 2, 1], [1, height - 2], [width - 2, height - 2]]) {
    if (!element?.contains(document.elementFromPoint(x, y))) return { x, y };
  }
  return null;
}

function focusControl(selector, action) {
  const element = document.querySelector(selector);
  if (!element || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  if (action === 'blur') {
    if (element !== document.activeElement) return false;
    element.blur();
    return true;
  }
  if (element.matches(':disabled, [aria-disabled="true"]') || element.closest('[inert], [aria-hidden="true"]')) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

function editControl(selector, optionIndex) {
  const element = document.querySelector(selector);
  if (!element || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
      element.matches(':disabled, [aria-disabled="true"], [readonly]') || element.closest('[inert], [aria-hidden="true"]')) return false;
  let value;
  if (element instanceof HTMLSelectElement) {
    const available = element.options[optionIndex];
    if (!available || available.disabled || available.parentElement?.disabled || optionIndex === element.selectedIndex) return false;
  } else if (element instanceof HTMLInputElement && ['range', 'number'].includes(element.type)) {
    const step = element.step && element.step !== 'any' ? Number(element.step) : 1;
    const before = Number(element.value || element.min || 0);
    const limit = element.max ? Number(element.max) : Infinity;
    const floor = element.min ? Number(element.min) : -Infinity;
    value = String(before + step <= limit ? Math.max(floor, before + step) : Math.max(floor, before - step));
    if (value === element.value) return false;
  } else if (element.matches('input[type="search"], input:not([type]), input[type="text"], textarea')) {
    value = element.value === 'test' ? 'preview' : 'test';
  } else {
    return false;
  }
  element.focus({ preventScroll: true });
  if (element instanceof HTMLSelectElement) element.selectedIndex = optionIndex;
  else element.value = value;
  element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

const call = (fn, ...args) => `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(',')})`;

// Chromium supplies this command-line API in the document's world. Only return event families.
function inspectLiveEvents(selectors) {
  if (typeof getEventListeners !== 'function') return null;
  const families = {
    keyboard: ['keydown', 'keyup', 'keypress'],
    hover: ['mouseenter', 'mouseover', 'pointerenter', 'pointerover'],
    focus: ['focus', 'focusin', 'focusout', 'blur'],
  };
  const cached = new Map();
  function types(target) {
    if (!cached.has(target)) {
      const registered = getEventListeners(target);
      cached.set(target, Object.entries(families).filter(([, names]) => names.some(name => Object.hasOwn(registered, name)))
        .map(([family]) => family));
    }
    return cached.get(target);
  }
  const global = [...new Set([window, document, document.body].filter(Boolean).flatMap(types))];
  const controls = selectors.flatMap(selector => {
    const element = document.querySelector(selector);
    if (!element) return [];
    const own = types(element);
    const delegated = new Set();
    let parent = element.parentElement;
    for (let depth = 0; parent && parent !== document.body && depth < 6; depth++, parent = parent.parentElement) {
      for (const family of types(parent)) delegated.add(family);
    }
    return own.length || delegated.size ? [{ selector, own, delegated: [...delegated] }] : [];
  });
  return { global, controls };
}

async function liveEventHints(page, controls) {
  const empty = { global: [], controls: new Map() };
  try {
    const expression = call(inspectLiveEvents, controls.slice(0, maxEventTargetHints).map(control => control.selector));
    const { result } = await page.send('Runtime.evaluate', {
      expression, includeCommandLineAPI: true, returnByValue: true, timeout: 400,
    });
    const hints = result?.value;
    if (!Array.isArray(hints?.global) || !Array.isArray(hints?.controls)) return empty;
    return { global: hints.global, controls: new Map(hints.controls.map(item => [item.selector, item])) };
  } catch {
    return empty;
  }
}

function eventPriority(control, hints, family) {
  const target = hints.controls.get(control.selector);
  if (target?.own.includes(family)) return 4;
  if (control[family]) return 3;
  if (target?.delegated.includes(family)) return 2;
  return hints.global.includes(family) ? 1 : 0;
}

const usesPointer = test => test.action === 'click' || test.action === 'hover';

async function dispatch(page, test, point) {
  if (test.action === 'idle') return;
  if (test.action === 'key') {
    if (test.focusSelector && !(await page.evaluate(call(focusControl, test.focusSelector, 'focus')))) {
      throw new Error('The keyboard target could not receive focus.');
    }
    const code = keyCodes[test.key];
    const keys = { key: test.key === 'Space' ? ' ' : test.key, code: test.key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...keys });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...keys });
    return;
  }
  if (test.action === 'focus' || test.action === 'blur') {
    if (!(await page.evaluate(call(focusControl, test.selector, test.action)))) throw new Error('Focus could not be replayed on this control.');
    return;
  }
  if (test.action === 'pointer') {
    const outside = await page.evaluate(call(pointerOutside, test.selector));
    if (!outside) throw new Error('The pointer could not leave this control.');
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...outside });
    return;
  }
  if (usesPointer(test)) {
    const coordinates = point ?? await page.evaluate(call(pointerTarget, test.selector));
    if (!coordinates) throw new Error('The pointer could not reach this control when the state was replayed.');
    if (page.touch) {
      await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [coordinates] });
      await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      return;
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...coordinates });
    if (test.action === 'click') {
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...coordinates });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, ...coordinates });
    }
    return;
  }
  if (!(await page.evaluate(call(editControl, test.selector, test.optionIndex ?? -1)))) {
    throw new Error('The control was unavailable when the state was replayed.');
  }
}

async function observe(page, test, wait = actionWindow) {
  const point = usesPointer(test) ? await page.evaluate(call(pointerTarget, test.selector)) : undefined;
  if (usesPointer(test) && !point) throw new Error('The pointer could not reach this control.');
  await page.evaluate(`${observer}.start(${JSON.stringify({ durationMs: wait + 200 })}); true`);
  await dispatch(page, test, point);
  await delay(wait);
  const evidence = await page.evaluate(`${observer}.stop()`);
  const { changes, totals, truncated, canvasUnverified } = evidence;
  return {
    trigger: test.trigger, action: test.before ? 'sequence' : test.action,
    status: changes.length || Object.values(totals).some(Boolean) ? 'observed' : 'no-change',
    changes, totals, truncated, windowMs: wait, ...(canvasUnverified ? { canvasUnverified } : {}),
  };
}

function afterIdle(test, idle) {
  return { ...test, trigger: `${idle.trigger} → ${test.trigger}`, before: idle };
}

function keyboardTarget(snapshot, hints) {
  if (snapshot.hasCanvas || hints.global.includes('keyboard')) return {};
  return snapshot.controls.find(control => control.focusable && eventPriority(control, hints, 'keyboard') > 0);
}

function keyboardCases(before, after, beforeEvents, afterEvents, idle) {
  const initial = keyboardTarget(before, beforeEvents);
  const target = initial ?? keyboardTarget(after, afterEvents);
  const cases = [];
  if (target) {
    const keys = ['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'Space', 'Escape'];
    for (const key of keys) {
      const trigger = target.selector ? `Press ${key} on ${target.trigger.replace(/^(?:Activate|Edit) /, '')}` : `Press ${key}`;
      const test = { trigger, action: 'key', key, focusSelector: target.selector,
        wait: (before.hasCanvas || after.hasCanvas) && key === 'ArrowRight' ? idleWindow : keyboardWindow };
      cases.push(initial ? test : afterIdle(test, idle));
    }
  }
  if (before.controls.length || after.controls.length) {
    const tab = { trigger: 'Press Tab', action: 'key', key: 'Tab', wait: keyboardWindow };
    cases.push(before.controls.length ? tab : afterIdle(tab, idle));
  }
  return cases;
}

function focusedOrHoveredCases(family, limit, before, after, beforeEvents, afterEvents, idle) {
  const candidates = new Map();
  for (const [snapshot, hints, settled] of [[before, beforeEvents, false], [after, afterEvents, true]]) {
    for (const control of snapshot.controls) {
      if (family === 'hover' && control.action !== 'click') continue;
      if (family === 'focus' && !control.focusable) continue;
      const priority = eventPriority(control, hints, family);
      if (!priority || priority <= (candidates.get(control.selector)?.priority ?? 0)) continue;
      const prefix = family === 'hover' ? 'Hover over ' : 'Focus ';
      const test = { ...control, action: family, trigger: control.trigger.replace(/^(?:Activate|Edit) /, prefix) };
      candidates.set(control.selector, { test: settled ? afterIdle(test, idle) : test, priority });
    }
  }
  return [...candidates.values()].sort((left, right) => right.priority - left.priority).slice(0, limit).map(({ test }) => test);
}

function controlActions(control) {
  if (!control.select) return [control];
  return control.options.slice(0, maxOptionsPerControl).map(optionIndex => ({ ...control, optionIndex,
    trigger: `Choose option ${optionIndex + 1} in ${control.trigger.replace(/^Edit /, '')}` }));
}

function actionIdentity(test) {
  return JSON.stringify([test.action, test.selector, test.optionIndex, test.key, test.state, test.trigger]);
}

function actionHistory(test) {
  const chain = [];
  for (let parent = test.before; parent; parent = parent.before) chain.unshift(parent);
  return chain;
}

export async function auditStateMotion(previewUrl, { progress = () => {}, viewport = defaultViewport } = {}) {
  const address = previewAddress(previewUrl);
  const { width, height } = viewport;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 240 || height < 240 || width > 2560 || height > 2560) {
    throw new Error('The state audit viewport is outside the supported range.');
  }
  const view = { width, height, touch: width <= 600 };
  return withScopedPreviewBrowser(async browser => {
    const inPage = task => withScopedPreviewPage(browser, address, view, page => task({ ...page, touch: view.touch }));
    const deadline = Date.now() + auditBudget;
    const outcomes = [], failures = [], skipped = [];
    const idle = { trigger: 'Wait in the initial state', action: 'idle', wait: idleWindow };
    const { before, after, beforeEvents, afterEvents, baseline } = await inPage(async page => {
      await page.evaluate(`${call(installStateObserver)}; true`);
      const before = await page.evaluate(call(inspectControls));
      const beforeEvents = await liveEventHints(page, before.controls);
      const baseline = await observe(page, idle, idleWindow);
      baseline.layout = await page.evaluate(settledLayout).catch(() => undefined);
      const after = await page.evaluate(call(inspectControls));
      const afterEvents = await liveEventHints(page, after.controls);
      return { before, after, beforeEvents, afterEvents, baseline };
    });
    outcomes.push(baseline);
    const keyboard = keyboardCases(before, after, beforeEvents, afterEvents, idle);
    const initialActions = before.controls.flatMap(controlActions);
    const controls = initialActions.slice(0, maxControls);
    if (before.hasCanvas) {
      const firstPlay = controls.findIndex(control => control.action === 'click' && /\b(?:start|play|restart|resume)\b/i.test(control.trigger));
      if (firstPlay >= 0) controls[firstPlay] = { ...controls[firstPlay], wait: idleWindow };
    }
    const hovers = view.touch ? [] : focusedOrHoveredCases('hover', 3, before, after, beforeEvents, afterEvents, idle);
    const focuses = focusedOrHoveredCases('focus', 2, before, after, beforeEvents, afterEvents, idle);
    skipped.push(...before.skipped, ...initialActions.slice(maxControls).map(({ trigger }) => ({ trigger, reason: 'The audit reached its automatic control limit.' })));
    if (before.omitted) skipped.push({ trigger: `${before.omitted} other controls`, reason: 'The audit reached its inspection limit.' });
    const omittedOptions = before.controls.reduce((count, control) => count + Math.max(0, control.options.length - maxOptionsPerControl), 0);
    if (omittedOptions) skipped.push({ trigger: `${omittedOptions} other list choices`, reason: 'The audit reached its per-list choice limit.' });
    const scenarios = [...controls, ...keyboard, ...hovers, ...focuses];
    const seen = new Set(initialActions.map(actionIdentity));
    const pending = [];
    let discoveredFollowups = 0;

    function enqueue(test, parent, priority, reversal = false) {
      const id = actionIdentity(test) + (reversal ? ':reversal' : '');
      if (seen.has(id)) return;
      seen.add(id);
      const trigger = `${parent.trigger} → ${test.trigger}`;
      discoveredFollowups += 1;
      if (actionHistory(parent).length + 2 > maxDepth) {
        skipped.push({ trigger, reason: 'The audit reached its interaction depth limit.' });
        return;
      }
      pending.push({ ...test, trigger, before: parent, priority });
    }

    const revealKinds = new Set(['added', 'removed', 'appeared', 'disappeared']);
    function followups(previous, next, parent, outcome) {
      const beforeState = new Map(previous.controls.map(control => [control.selector, control]));
      for (const control of next.controls) {
        const prior = beforeState.get(control.selector);
        if (!prior || prior.trigger !== control.trigger || prior.state !== control.state) {
          for (const action of controlActions(control)) enqueue(action, parent, prior ? 2 : 0);
        }
      }
      if (outcome.status !== 'observed') return;
      if (parent.action === 'hover') {
        enqueue({ ...parent, action: 'pointer', trigger: 'Move pointer away' }, parent, 3);
      } else if (parent.action === 'focus') {
        enqueue({ ...parent, action: 'blur', trigger: 'Move focus away' }, parent, 3);
      } else if (parent.action === 'click' && outcome.changes.some(change => revealKinds.has(change.kind))) {
        const toggle = next.controls.find(control => control.action === 'click' && control.selector === parent.selector);
        const prior = beforeState.get(parent.selector);
        if (toggle && prior?.state === toggle.state && prior.trigger === toggle.trigger) enqueue(toggle, parent, 1, true);
      } else if (parent.action === 'key' && parent.key === 'Tab') {
        enqueue({ action: 'key', key: 'Enter', trigger: 'Activate focused control', wait: actionWindow }, parent, 3);
      }
    }

    followups(before, after, idle, baseline);
    progress(`Watching ${scenarios.length} initial actions and replaying newly revealed controls.`);

    async function replay(test) {
      if (Date.now() >= deadline) {
        skipped.push({ trigger: test.trigger, reason: 'The audit reached its time limit.' });
        return;
      }
      try {
        const result = await inPage(async page => {
          for (const predecessor of actionHistory(test)) {
            await dispatch(page, predecessor);
            await delay(predecessor.wait ?? actionWindow);
          }
          await page.evaluate(`${call(installStateObserver)}; true`);
          const previous = await page.evaluate(call(inspectControls));
          const outcome = await observe(page, test, test.wait);
          const ownOrigin = await page.evaluate('location.origin');
          if (ownOrigin !== address.origin) throw new Error('The action left the audited page.');
          if (outcome.status === 'observed') outcome.layout = await page.evaluate(settledLayout).catch(() => undefined);
          return { outcome, previous, next: await page.evaluate(call(inspectControls)) };
        });
        return result;
      } catch (error) {
        return { failure: { trigger: test.trigger, error: String(error.message).slice(0, 160) } };
      }
    }

    async function replayAll(cases) {
      for (let index = 0; index < cases.length; index += concurrency) {
        const batch = cases.slice(index, index + concurrency);
        const results = await Promise.all(batch.map(replay));
        for (const [offset, result] of results.entries()) {
          if (result?.failure) failures.push(result.failure);
          if (result?.outcome) {
            outcomes.push(result.outcome);
            followups(result.previous, result.next, batch[offset], result.outcome);
          }
        }
      }
    }

    await replayAll(scenarios);
    let attemptedFollowups = 0;
    while (pending.length && attemptedFollowups < maxFollowups && Date.now() < deadline) {
      pending.sort((left, right) => left.priority - right.priority);
      const batch = pending.splice(0, Math.min(concurrency, maxFollowups - attemptedFollowups));
      attemptedFollowups += batch.length;
      await replayAll(batch);
    }
    const reason = Date.now() < deadline ? 'The audit reached its follow-up limit.' : 'The audit reached its time limit.';
    skipped.push(...pending.map(({ trigger }) => ({ trigger, reason })));
    return {
      viewport: { width, height },
      discovered: 1 + initialActions.length + before.skipped.length + before.omitted + omittedOptions + keyboard.length + hovers.length + focuses.length + discoveredFollowups,
      exercised: outcomes.length, skipped, failures, outcomes,
    };
  });
}
