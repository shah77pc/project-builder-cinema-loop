// This function is serialized and evaluated inside the isolated Chromium preview.
export function installStateObserver() {
  const MAX_NODES = 650;
  const MAX_CHANGES = 180;
  const MAX_MOTION = 120;
  const MAX_TRAJECTORIES = 16;
  const MAX_TRAJECTORY_SAMPLES = 7;
  const MAX_CAPTURE_MS = 2200;
  const MAX_CHECKPOINTS_PER_FRAME = 4;
  const owned = '[data-project-builder-owned]';
  const ids = new WeakMap();
  let nextId = 1;
  let observation;
  const motionEvents = ['transitionstart', 'animationstart'];
  const stateEvents = ['input', 'change', 'focusin', 'focusout', 'toggle'];
  const mutationOptions = { subtree: true, attributes: true, attributeOldValue: true, childList: true,
    characterData: true, characterDataOldValue: true };
  const visualAttributes = ['aria-checked', 'aria-current', 'aria-disabled', 'aria-expanded', 'aria-invalid',
    'aria-pressed', 'aria-selected', 'aria-valuenow', 'aria-busy', 'aria-hidden', 'aria-activedescendant', 'aria-sort', 'aria-label',
    'data-state', 'data-status', 'hidden', 'open', 'disabled', 'inert', 'required', 'readonly', 'class', 'src', 'poster',
    'd', 'points', 'viewBox'];
  const appearanceProperties = ['opacity', 'transform', 'translate', 'rotate', 'scale', 'background-color',
    'color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'box-shadow',
    'filter', 'clip-path', 'fill', 'stroke', 'outline-color', 'outline-width', 'background-image', 'border-top-left-radius',
    'background-position', 'background-size', 'backdrop-filter', 'mask-image', 'mask-position', 'text-shadow',
    'text-decoration-line', 'text-decoration-color', 'font-weight', 'font-size', 'letter-spacing', 'line-height',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius', 'stroke-width', 'fill-opacity',
    'stroke-opacity', 'stroke-dashoffset', 'visibility', 'z-index'];
  const pseudoProperties = ['content', 'display', ...appearanceProperties];
  const semanticRoles = new Set(['alert', 'button', 'checkbox', 'combobox', 'dialog', 'link', 'listbox', 'menu', 'menuitem',
    'option', 'progressbar', 'radio', 'region', 'slider', 'spinbutton', 'status', 'switch', 'tab', 'tabpanel', 'textbox', 'tooltip']);
  const revealProperty = /^(?:opacity|visibility|display|content-visibility|transform|translate|scale|filter|clip-path|width|height|(?:max|min)-(?:width|height))$/;
  const layoutProperty = /^(?:transform|translate|rotate|scale|offset.*|inset.*|top|left|right|bottom|width|height|(?:max|min)-(?:width|height)|margin.*|padding.*|gap|grid.*|flex.*)$/;
  const privateLooking = /(?:password|secret|credential|bearer|api[ _-]?key)|[A-Za-z0-9+/_-]{25,}/i;
  const plainLabel = /^[\p{L}\p{N} _.,'’!&()+-]{1,72}$/u;
  let sampleContext;

  function id(element) {
    if (!ids.has(element)) ids.set(element, nextId++);
    return ids.get(element);
  }

  function parent(element) {
    return element.parentElement ?? element.getRootNode().host;
  }

  function logicalParent(element) {
    let ancestor = parent(element);
    while (ancestor?.matches(owned)) ancestor = parent(ancestor);
    return ancestor;
  }

  function logicalPosition(element) {
    let position = 1;
    let checked = 0;
    for (let cursor = element; cursor && checked < 500; cursor = cursor.parentElement?.matches(owned) ? cursor.parentElement : null) {
      for (let previous = cursor.previousElementSibling; previous && checked < 500; previous = previous.previousElementSibling) {
        const pending = [previous];
        while (pending.length && checked++ < 500) {
          const sibling = pending.pop();
          if (sibling.matches(owned)) {
            for (let index = 0; index < Math.min(sibling.children.length, 500 - checked); index++) pending.push(sibling.children[index]);
          } else if (sibling.localName === element.localName) position++;
        }
      }
    }
    return position;
  }

  function identity(element) {
    const path = [];
    for (let node = element; node && path.length < 5; node = logicalParent(node)) {
      if (/^[a-z_][\w-]{0,60}$/i.test(node.id) && !privateLooking.test(node.id)) {
        path.push('#' + node.id);
        break;
      }
      const position = logicalPosition(node);
      path.push(node.localName + (position > 1 ? '[' + position + ']' : ''));
    }
    return path.reverse().join('/');
  }

  function title(element) {
    const authored = (element.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ');
    if (plainLabel.test(authored) && !privateLooking.test(authored)) return authored;
    return identity(element).split('/').at(-1);
  }

  function hash(string) {
    let value = 2166136261;
    for (let index = 0; index < string.length; index++) value = Math.imul(value ^ string.charCodeAt(index), 16777619);
    return value;
  }

  function canvasHash(element) {
    if (!element.width || !element.height) return null;
    try {
      if (!sampleContext) {
        const sample = document.createElement('canvas');
        sample.width = sample.height = 24;
        sampleContext = sample.getContext('2d', { willReadFrequently: true });
      }
      sampleContext.clearRect(0, 0, 24, 24);
      sampleContext.drawImage(element, 0, 0, 24, 24);
      const pixels = sampleContext.getImageData(0, 0, 24, 24).data;
      let result = 2166136261;
      for (const value of pixels) result = Math.imul(result ^ value, 16777619);
      return result;
    } catch {
      sampleContext = null;
      return null;
    }
  }

  function pseudoAppearance(element, name) {
    const style = getComputedStyle(element, name);
    if (style.content === 'none' || style.content === 'normal' || style.display === 'none' ||
        style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return [];
    return pseudoProperties.map(property => property === 'content' ? hash(style.content) : style.getPropertyValue(property));
  }

  function listen(state, root) {
    state.mutations.observe(root, mutationOptions);
    for (const event of motionEvents) root.addEventListener(event, state.onMotion, true);
    for (const event of stateEvents) root.addEventListener(event, state.onState, true);
  }

  function watchShadow(state, root) {
    if (state.roots.has(root)) return;
    if (state.roots.size >= MAX_NODES) { state.truncated = true; return; }
    state.roots.add(root);
    listen(state, root);
  }

  function directTextBounds(element, children, style) {
    if (style.display !== 'contents' || style.visibility !== 'visible' || style.opacity === '0') return null;
    let ancestor = parent(element);
    while (ancestor && getComputedStyle(ancestor).display === 'contents') ancestor = parent(ancestor);
    if (!ancestor?.checkVisibility({ opacityProperty: true })) return null;
    const range = document.createRange();
    for (const child of children) {
      if (child.nodeType !== Node.TEXT_NODE || !child.textContent.trim()) continue;
      range.selectNodeContents(child);
      const bounds = range.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) return bounds;
    }
    return null;
  }

  function snapshot(state, includeCanvas = true) {
    const nodes = new Map();
    const pending = document.body ? [document.body] : [];
    const seen = new Set();
    let canvases = 0;
    let visited = 0;
    let complete = true;
    while (pending.length && visited < MAX_NODES) {
      const element = pending.pop();
      if (seen.has(element)) continue;
      seen.add(element);
      visited++;
      if (element.matches('script, style, template, noscript, link, meta, title, defs')) continue;
      if (element.shadowRoot) watchShadow(state, element.shadowRoot);
      const distributed = element.localName === 'slot' ? element.assignedNodes({ flatten: true }) : [];
      const container = element.shadowRoot ?? element;
      const childNodes = distributed.length ? distributed : container.childNodes;
      const children = distributed.length ? distributed.filter(node => node.nodeType === Node.ELEMENT_NODE) : container.children;
      for (let index = Math.min(children.length, MAX_NODES) - 1; index >= 0; index--) pending.push(children[index]);
      if (children.length > MAX_NODES) complete = false;
      if (element.matches(owned)) continue;
      let { x, y, width, height } = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      let visible = width > 0 && height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (!visible) {
        const bounds = directTextBounds(element, childNodes, style);
        if (bounds) {
          ({ x, y, width, height } = bounds);
          visible = true;
        }
      }
      let text = '';
      if (visible) for (const child of childNodes) {
        if (child.nodeType === Node.TEXT_NODE) text += child.textContent;
        if (text.length >= 1800) break;
      }
      const input = element.matches('input, textarea, select, option, progress, meter');
      const value = input && !element.matches('input[type="password"], input[type="hidden"], input[type="file"]')
        ? hash(JSON.stringify([String(element.value).slice(0, 800), element.checked, element.indeterminate, element.selected,
          element.selectedIndex, element.max, element.min])) : null;
      const prior = state.previous?.nodes.get(id(element));
      let pixels = includeCanvas ? null : prior?.pixels ?? null;
      if (includeCanvas && visible && element.localName === 'canvas') {
        if (canvases++ < 4) pixels = canvasHash(element);
        if (pixels === null) state.canvasUnverified.add(id(element));
      }
      const locator = prior?.locator ?? identity(element);
      const label = prior?.label ?? title(element);
      const parentElement = logicalParent(element);
      nodes.set(id(element), { element, visible, parent: parentElement, locator, label, text: hash(text.trim().replace(/\s+/g, ' ')), value,
        state: hash(JSON.stringify([element.matches(':focus'), element.matches(':focus-visible'),
          ...visualAttributes.map(name => element.getAttribute(name))])), pixels,
        geometry: [x, y, width, height].map(value => Math.round(value * 2) / 2),
        appearance: visible ? appearanceProperties.map(property => style.getPropertyValue(property)) : [],
        before: visible ? pseudoAppearance(element, '::before') : [], after: visible ? pseudoAppearance(element, '::after') : [] });
    }
    if (pending.some(element => !seen.has(element))) complete = false;
    if (!complete) state.truncated = true;
    return { nodes, complete };
  }

  function addChange(state, kind, element, at, properties = [], prior, pseudo = '') {
    const key = id(element) + ':' + kind + pseudo;
    const recent = state.recent.get(key);
    if (recent && (kind === 'canvas' || ((kind === 'appearance' || kind === 'layout') && at - recent.last < 120))) {
      recent.last = at;
      recent.samples++;
      for (const property of properties) recent.properties.add(property);
      return;
    }
    if (state.changes.length >= MAX_CHANGES) { state.truncated = true; return; }
    const ancestors = [];
    let ancestor = prior?.parent ?? logicalParent(element);
    while (ancestor && ancestors.length < 2) {
      ancestors.push(ancestor);
      ancestor = logicalParent(ancestor);
    }
    const role = element.getAttribute('role');
    const change = { element, ancestors, kind, pseudo, first: at, last: at, properties: new Set(properties), samples: 1,
      target: (prior?.locator ?? identity(element)) + pseudo, label: (prior?.label ?? title(element)) + pseudo,
      role: semanticRoles.has(role) ? role : element.localName };
    state.changes.push(change);
    state.recent.set(key, change);
  }

  function compare(state, before, after, at) {
    const gone = new Map(), arrived = new Map();
    for (const [key, old] of before.nodes) {
      const current = after.nodes.get(key);
      if (old.visible && !current?.visible && (current || after.complete || !old.element.isConnected)) {
        gone.set(key, current ? 'disappeared' : 'removed');
      }
    }
    for (const [key, current] of after.nodes) {
      const old = before.nodes.get(key);
      if (current.visible && !old?.visible && (old || before.complete)) arrived.set(key, old ? 'appeared' : 'added');
      if (!current.visible || !old?.visible) continue;
      const { element } = current;
      if (old.text !== current.text) addChange(state, 'text', element, at);
      if (old.value !== current.value) addChange(state, 'value', element, at);
      if (old.state !== current.state) addChange(state, 'state', element, at);
      if (old.pixels !== null && current.pixels !== null && old.pixels !== current.pixels) addChange(state, 'canvas', element, at);
      const slide = current.geometry.some((value, index) => Math.abs(value - old.geometry[index]) >= 1);
      if (slide && element !== document.body) addChange(state, 'layout', element, at);
      const properties = appearanceProperties.filter((_, index) => old.appearance[index] !== current.appearance[index]);
      if (properties.length) addChange(state, 'appearance', element, at, properties);
      for (const pseudo of ['before', 'after']) {
        if (current[pseudo].length || old[pseudo].length) {
          const changed = pseudoProperties.filter((_, index) => old[pseudo][index] !== current[pseudo][index]);
          if (changed.length) addChange(state, 'appearance', element, at, changed, current, '::' + pseudo);
        }
      }
    }
    for (const [changes, entries] of [[gone, before.nodes], [arrived, after.nodes]]) for (const [key, kind] of changes) {
      const entry = entries.get(key);
      if (entry.parent && changes.has(id(entry.parent))) continue;
      addChange(state, kind, entry.element, at, [], entry);
    }
  }

  function collectUnscannedChanges(state, previous, mutations) {
    if (previous.complete && state.previous.complete) return;
    const first = new Map();
    const changes = new Map();
    for (const record of mutations) {
      const kind = record.type === 'attributes' && visualAttributes.includes(record.attributeName) ? 'state'
        : record.type !== 'attributes' ? 'text' : undefined;
      if (!kind) continue;
      const target = record.target;
      const element = target.nodeType === Node.TEXT_NODE ? target.parentElement : target;
      if (!(element instanceof Element) || element.matches('script, style, template, noscript, option, [data-project-builder-owned]')) continue;
      const key = id(element);
      if (state.previous.nodes.has(key) && (previous.nodes.has(key) || previous.complete)) continue;
      if (!first.has(target)) first.set(target, new Map());
      const fields = first.get(target);
      const field = record.attributeName ?? record.type;
      if (fields.has(field)) {
        if (record.type === 'childList') fields.set(field, null);
        continue;
      }
      fields.set(field, { element, record, kind });
    }
    for (const fields of first.values()) for (const entry of fields.values()) {
      if (!entry) continue;
      const { element, kind, record } = entry;
      const { width, height } = element.getBoundingClientRect();
      if (!(width > 0 && height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) continue;
      let different;
      if (record.type === 'attributes') {
        different = element.getAttribute(record.attributeName) !== record.oldValue;
      } else if (record.type === 'characterData') {
        different = record.target.textContent !== record.oldValue;
      } else {
        const added = [...record.addedNodes], removed = [...record.removedNodes];
        const textOnly = [...added, ...removed].every(node => node.nodeType === Node.TEXT_NODE);
        different = textOnly && added.map(node => node.textContent).join('') !== removed.map(node => node.textContent).join('');
      }
      if (!different) continue;
      if (!changes.has(element)) changes.set(element, new Set());
      changes.get(element).add(kind);
    }
    const at = performance.now();
    for (const [element, kinds] of changes) {
      for (const kind of kinds) addChange(state, kind, element, at, [], previous.nodes.get(id(element)));
    }
  }

  function propertiesOf(animation) {
    if (animation.transitionProperty) return [animation.transitionProperty];
    try {
      return [...new Set(animation.effect.getKeyframes().flatMap(frame => Object.keys(frame)))].filter(property =>
        !['offset', 'computedOffset', 'easing', 'composite'].includes(property))
        .map(property => property.replace(/[A-Z]/g, char => '-' + char.toLowerCase())).slice(0, 14);
    } catch { return []; }
  }

  function motionSample(state, at, measure = false) {
    for (const animation of document.getAnimations().slice(0, MAX_MOTION)) {
      if (state.motion.has(animation) || animation.playState !== 'running' || !animation.effect?.target) continue;
      const measured = animation.effect.getComputedTiming();
      if (typeof measured.progress !== 'number' || !Number.isFinite(measured.duration) || measured.duration <= 0) continue;
      const timing = animation.effect.getTiming();
      const rate = Math.abs(animation.playbackRate) || 1;
      const durationMs = Math.round(measured.duration / rate);
      const activeTime = typeof animation.currentTime === 'number' ? Math.max(0, (animation.currentTime - timing.delay) / rate) : 0;
      const existing = state.baselineMotion.has(animation) && activeTime > at - state.started + 15;
      if (state.motion.size >= MAX_MOTION) { state.truncated = true; break; }
      const pseudo = animation.effect.pseudoElement;
      const properties = propertiesOf(animation);
      const kind = animation.transitionProperty ? 'transition' : animation.animationName ? 'css-animation' : 'web-animation';
      let easing = timing.easing;
      if (kind === 'css-animation' && easing === 'linear') {
        try { easing = animation.effect.getKeyframes()[0]?.easing ?? easing; } catch { /* Use effect easing. */ }
      }
      const record = { element: animation.effect.target, start: at - activeTime, seen: at, existing,
        pseudo: pseudo ?? '', durationMs, easing, kind, properties };
      if (!existing && typeof animation.currentTime === 'number' && state.trajectories.size < MAX_TRAJECTORIES &&
          (!pseudo || pseudo === '::before' || pseudo === '::after') && properties.some(property =>
            property === 'opacity' || layoutProperty.test(property))) {
        const available = Math.max(1, state.duration - (at - state.started));
        record.trajectory = { animation, completed: false, samples: [], next: at,
          interval: Math.max(16, Math.min(durationMs, available) / (MAX_TRAJECTORY_SAMPLES - 1)) };
        state.trajectories.add(record);
      }
      state.motion.set(animation, record);
    }
    if (measure) sampleTrajectories(state, at);
  }

  function sampleTrajectories(state, at) {
    for (const record of state.trajectories) {
      const { element, pseudo, trajectory } = record;
      const { animation, samples } = trajectory;
      const phase = animation.playState;
      if (trajectory.completed || !element.isConnected || phase === 'idle') continue;
      const finished = phase === 'finished';
      if ((!finished && (at < trajectory.next || samples.length >= MAX_TRAJECTORY_SAMPLES - 1)) ||
          (finished && !samples.length)) continue;
      const progress = animation.effect?.getComputedTiming().progress;
      if (!finished && typeof progress !== 'number') continue;
      if (finished && typeof progress !== 'number' && record.kind !== 'transition') continue;
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      const style = getComputedStyle(element, pseudo || null);
      const opacity = Number.parseFloat(style.opacity);
      if (!Number.isFinite(opacity) || style.display === 'none' || (pseudo && (style.content === 'none' || style.content === 'normal'))) continue;
      const point = { at, opacity };
      if (!pseudo) {
        const { x, y, width, height } = element.getBoundingClientRect();
        if (![x, y, width, height].every(Number.isFinite)) continue;
        Object.assign(point, { x: x + window.scrollX, y: y + window.scrollY, width, height });
      }
      if (typeof progress === 'number' && progress >= 0 && progress <= 1) point.progress = progress;
      if (!samples.length || at - samples.at(-1).at >= 1) samples.push(point);
      trajectory.next = at + trajectory.interval;
      trajectory.completed = finished;
    }
  }

  function trajectoryEvidence(state, record) {
    const track = record.trajectory;
    if (!track || track.samples.length < 2) return undefined;
    const first = track.samples[0];
    const round = (value, scale = 100) => Math.round(value * scale) / scale;
    return {
      startMs: round(first.at - state.started), animationStartMs: round(Math.max(0, record.start - state.started)),
      elapsedMs: round(track.samples.at(-1).at - first.at), sampleCount: track.samples.length, completed: track.completed,
      ...(first.x === undefined ? {} : {
        origin: { x: round(first.x), y: round(first.y), width: round(first.width), height: round(first.height) },
      }),
      samples: track.samples.map(({ at, x, y, width, height, opacity, progress }) => ({
        timeMs: round(at - first.at), opacity: round(opacity, 1000),
        ...(x === undefined ? {} : { x: round(x - first.x), y: round(y - first.y), width: round(width), height: round(height) }),
        ...(progress === undefined ? {} : { progress: round(progress, 1000) }),
      })),
    };
  }

  function eventMotion(state, event) {
    if (!(event.target instanceof Element)) return;
    const now = performance.now();
    motionSample(state, now);
    if (event.type === 'transitionstart' && state.events.length < MAX_MOTION) {
      const style = getComputedStyle(event.target, event.pseudoElement || null);
      const list = style.transitionProperty.split(',').map(token => token.trim());
      const slot = Math.max(list.lastIndexOf(event.propertyName), list.lastIndexOf('all'));
      const durations = style.transitionDuration.split(',').map(token => token.trim());
      const duration = durations[Math.max(0, slot) % durations.length];
      const ms = parseFloat(duration) * (duration.endsWith('ms') ? 1 : 1000);
      if (Number.isFinite(ms) && ms > 0) state.events.push({ element: event.target, start: now, seen: now,
        pseudo: event.pseudoElement ?? '', durationMs: Math.round(ms), kind: 'transition', properties: [event.propertyName] });
    }
  }

  function sample(state, includeCanvas = true) {
    const at = performance.now();
    const current = snapshot(state, includeCanvas);
    motionSample(state, at, includeCanvas);
    compare(state, state.previous, current, at);
    state.previous = current;
    if (includeCanvas) state.last = at;
  }

  function related(change, animation) {
    const styleChange = change.kind === 'appearance' || change.kind === 'layout';
    if (animation.start > change.last + 120 || animation.seen + (animation.existing ? 1700 : animation.durationMs) < change.first - 90 ||
        (!styleChange && animation.existing)) return false;
    const direct = animation.element === change.element;
    if (!direct && !change.ancestors.includes(animation.element)) return false;
    if (animation.pseudo && (!direct || (change.pseudo !== animation.pseudo && change.kind !== 'layout'))) return false;
    const properties = animation.properties;
    if (change.kind === 'layout') return properties.some(property => layoutProperty.test(property));
    if (change.kind === 'appearance') return properties.some(property => change.properties.has(property) ||
      (property === 'background' && change.properties.has('background-color')) ||
      (property === 'border-color' && [...change.properties].some(name => name.startsWith('border-'))));
    if (['added', 'removed', 'appeared', 'disappeared'].includes(change.kind)) {
      return properties.some(property => revealProperty.test(property));
    }
    if (!direct) return properties.some(property => /^(?:opacity|filter|clip-path|height|max-height)$/.test(property));
    return properties.some(property => revealProperty.test(property) || /^(?:color|background.*|border.*|box-shadow)$/.test(property));
  }

  function stop() {
    if (!observation) return { changes: [], totals: { animated: 0, immediate: 0, canvas: 0, undetermined: 0 }, truncated: false };
    const state = observation;
    observation = null;
    cancelAnimationFrame(state.frame);
    sample(state);
    for (const root of [document, ...state.roots]) {
      for (const event of motionEvents) root.removeEventListener(event, state.onMotion, true);
      for (const event of stateEvents) root.removeEventListener(event, state.onState, true);
    }
    state.mutations.disconnect();
    const animations = [...state.motion.values(), ...state.events];
    const totals = { animated: 0, immediate: 0, canvas: 0, undetermined: 0 };
    const classified = state.changes.map(change => {
      const animation = change.kind === 'canvas' ? undefined : animations.find(item => related(change, item));
      const viewTransition = !animation && animations.some(item => item.pseudo.startsWith('::view-transition') &&
        item.start <= change.last + 120 && item.seen + item.durationMs >= change.first - 90);
      const motion = change.kind === 'canvas' ? 'canvas' : animation ? 'animated' : viewTransition ? 'undetermined' : 'immediate';
      return { change, animation, motion };
    });
    const changes = classified.flatMap(({ change, animation, motion }) => {
      const { kind, target, label, role, samples } = change;
      const visualProgress = kind === 'appearance' || kind === 'layout';
      const sameOutcome = visualProgress && !change.pseudo && classified.some(item => item.change.element === change.element &&
        item.change.kind !== 'appearance' && item.change.kind !== 'layout' && item.change.kind !== 'canvas' &&
        Math.abs(item.change.first - change.first) <= 70 && item.motion === motion && item.animation === animation);
      if (sameOutcome) return [];
      totals[motion]++;
      const trajectory = animation?.element === change.element && animation.pseudo === change.pseudo
        ? trajectoryEvidence(state, animation) : undefined;
      return [{ kind, target, label, role, motion, ...(samples > 1 ? { samples } : {}), ...(animation ? {
        animation: { kind: animation.kind, durationMs: animation.durationMs, easing: animation.easing, properties: animation.properties,
          ...(trajectory ? { trajectory } : {}) },
      } : {}) }];
    });
    return { changes, totals, truncated: state.truncated, ...(state.canvasUnverified.size ? { canvasUnverified: state.canvasUnverified.size } : {}) };
  }

  function start({ durationMs = MAX_CAPTURE_MS } = {}) {
    if (observation) stop();
    const started = performance.now();
    const duration = Number.isFinite(durationMs) ? Math.max(100, Math.min(12000, durationMs)) : MAX_CAPTURE_MS;
    const state = { started, duration, last: started, motion: new Map(), trajectories: new Set(), events: [], changes: [], recent: new Map(),
      canvasUnverified: new Set(), roots: new Set(), truncated: false, baselineMotion: new WeakSet(document.getAnimations()) };
    let dirty = false;
    let checkpoints = 0;
    const dispatched = new WeakSet();
    function checkpoint(mutations = []) {
      if (performance.now() - started >= duration || checkpoints >= MAX_CHECKPOINTS_PER_FRAME) {
        state.truncated = true;
        dirty = true;
        return;
      }
      checkpoints++;
      const previous = state.previous;
      sample(state, false);
      collectUnscannedChanges(state, previous, mutations);
    }
    state.onMotion = event => eventMotion(state, event);
    state.onState = event => {
      if (dispatched.has(event)) return;
      dispatched.add(event);
      checkpoint();
    };
    state.mutations = new MutationObserver(checkpoint);
    state.previous = snapshot(state);
    listen(state, document);
    function frame(at) {
      checkpoints = 0;
      if (at - state.started >= duration) { state.truncated = true; return; }
      if (dirty || at - state.last >= 42) { dirty = false; sample(state); }
      else motionSample(state, at, true);
      state.frame = requestAnimationFrame(frame);
    }
    state.frame = requestAnimationFrame(frame);
    observation = state;
    return { observed: state.previous.nodes.size };
  }

  Object.defineProperty(window, '__projectBuilderStateObserver', { value: { start, stop }, configurable: true });
  return true;
}
