import { installStateObserver } from './state-observer.mjs';

function installStateRecording(workspaceOrigin, installObserver) {
  if (window.parent === window) return;

  const messageType = 'builder-state-recording';
  const tokenPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const segmentMs = 1400;
  const timeLimitMs = 90_000;
  const observationLimit = 60;
  const reportBytesLimit = 900 * 1024;
  const encoder = new TextEncoder();
  const controlSelector = 'button, input, select, textarea, a[href], summary, [role], [contenteditable="true"]';
  const keys = new Set(['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Backspace']);
  const sensitive = /password|secret|credential|bearer|api[ _-]?key|[a-z0-9+/_-]{25,}/i;
  const plainLabel = /^[\p{L}\p{N} _.,'!&()+-]{1,64}$/u;
  let active;
  let observer;

  function send(token, status, fields = {}) {
    window.parent.postMessage({ type: messageType, token, status, ...fields }, workspaceOrigin);
  }

  function targetOf(event) {
    const elements = event.composedPath().filter(node => node instanceof Element);
    return elements.find(node => node.matches(controlSelector)) ?? elements[0];
  }

  function targetLabel(target) {
    if (!target) return 'preview';
    const authored = target.getAttribute('aria-label')?.trim().replace(/\s+/g, ' ') ?? '';
    if (plainLabel.test(authored) && !sensitive.test(authored)) return authored;
    if (/^[a-z_][\w-]{0,60}$/i.test(target.id) && !sensitive.test(target.id)) return '#' + target.id;
    return target.localName;
  }

  function begin(run, trigger, action, interaction) {
    observer.start();
    run.segment = { trigger, action, interaction, started: performance.now() };
    clearTimeout(run.segmentTimer);
    run.segmentTimer = setTimeout(() => {
      if (active !== run) return;
      try {
        const prior = run.segment;
        const limit = checkpoint(run);
        if (limit) finish(run, limit);
        else {
          const label = prior.interaction ? `After ${prior.trigger}` : prior.trigger;
          begin(run, label, 'sequence', false);
          reportProgress(run);
        }
      } catch {
        fail(run);
      }
    }, segmentMs);
  }

  function checkpoint(run) {
    const segment = run.segment;
    if (!segment) return null;
    run.segment = null;
    const { changes, totals, truncated, canvasUnverified } = observer.stop();
    const changed = changes.length > 0 || Object.values(totals).some(Boolean);
    if (changed || segment.interaction || truncated || canvasUnverified) {
      const outcome = {
        trigger: segment.trigger, action: segment.action, status: changed ? 'observed' : 'no-change',
        windowMs: Math.max(0, Math.round(performance.now() - segment.started)), changes, totals, truncated,
        ...(canvasUnverified ? { canvasUnverified } : {}),
      };
      const bytes = encoder.encode(JSON.stringify(outcome)).length + 1;
      if (run.bytes + bytes > reportBytesLimit) return 'The recording reached its data limit.';
      run.bytes += bytes;
      run.outcomes.push(outcome);
      run.changes += Object.values(totals).reduce((sum, count) => sum + count, 0);
    }
    if (run.outcomes.length >= observationLimit) return 'The recording reached its observation limit.';
    if (performance.now() - run.started >= timeLimitMs) return 'The recording reached its time limit.';
    return null;
  }

  function reportProgress(run) {
    if (performance.now() - run.lastProgress < 700) return;
    run.lastProgress = performance.now();
    const detail = `Recorded ${run.changes} state ${run.changes === 1 ? 'change' : 'changes'} across ${run.outcomes.length} ${run.outcomes.length === 1 ? 'observation' : 'observations'}.`;
    send(run.token, 'progress', { detail });
  }

  function onAction(event) {
    const run = active;
    if (!run || !event.isTrusted || event.repeat || event.isComposing) return;
    if (event.type === 'pointerdown' && event.button !== 0) return;
    const target = targetOf(event);
    const label = targetLabel(target);
    let trigger, action;
    if (event.type === 'pointerdown') {
      trigger = `Interact with ${label}`;
      action = 'pointer';
    } else if (keys.has(event.key) || event.key === ' ') {
      trigger = `Press ${event.key === ' ' ? 'Space' : event.key}`;
      action = 'key';
    } else if (target?.matches('input, textarea, [contenteditable="true"]')) {
      trigger = `Edit ${label}`;
      action = 'edit';
      if (run.segment?.trigger === trigger) return;
    } else {
      if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
      trigger = 'Use a keyboard control';
      action = 'key';
    }
    try {
      const limit = checkpoint(run);
      if (limit) finish(run, limit);
      else {
        begin(run, trigger, action, true);
        reportProgress(run);
      }
    } catch {
      fail(run);
    }
  }

  function onPageHide() {
    if (active) finish(active, 'Leaving the preview ended the recording.');
  }

  function cleanUp(run) {
    active = undefined;
    clearTimeout(run.segmentTimer);
    clearTimeout(run.deadline);
    window.removeEventListener('pointerdown', onAction, true);
    window.removeEventListener('keydown', onAction, true);
    window.removeEventListener('pagehide', onPageHide);
  }

  function fail(run) {
    cleanUp(run);
    try { observer?.stop(); } catch { /* Release any active observation. */ }
    send(run.token, 'error', { detail: 'This preview could not continue recording state changes.' });
  }

  function finish(run, reason) {
    if (active !== run) return;
    try {
      const limit = checkpoint(run) || reason;
      cleanUp(run);
      const report = {
        recorded: true, viewport: run.viewport, preference: run.preference, discovered: run.outcomes.length, exercised: run.outcomes.length,
        skipped: [], failures: [], outcomes: run.outcomes, ...(limit ? { recordingLimit: limit } : {}),
      };
      send(run.token, 'complete', { report, ...(limit ? { detail: limit } : {}) });
    } catch {
      fail(run);
    }
  }

  function cancel(run) {
    cleanUp(run);
    try { observer?.stop(); } catch { /* Release any active observation. */ }
  }

  function start(token) {
    if (active?.token === token) return;
    if (active) cancel(active);
    const run = {
      token, viewport: { width: window.innerWidth, height: window.innerHeight }, started: performance.now(),
      preference: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference',
      lastProgress: performance.now(), outcomes: [], changes: 0, bytes: 0,
    };
    active = run;
    try {
      if (!observer) {
        installObserver();
        const { start, stop } = window.__projectBuilderStateObserver;
        observer = { start, stop };
      }
      begin(run, 'While recording', 'sequence', false);
      window.addEventListener('pointerdown', onAction, true);
      window.addEventListener('keydown', onAction, true);
      window.addEventListener('pagehide', onPageHide);
      run.deadline = setTimeout(() => finish(run, 'The recording reached its time limit.'), timeLimitMs);
      send(token, 'started');
    } catch {
      fail(run);
    }
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== workspaceOrigin) return;
    const { type, token, command } = event.data ?? {};
    if (type !== messageType || typeof token !== 'string' || !tokenPattern.test(token)) return;
    if (command === 'start') start(token);
    else if (active?.token === token) {
      if (command === 'stop') finish(active);
      else if (command === 'cancel') cancel(active);
    }
  });
}

export function stateRecordingScript(workspaceOrigin) {
  return `(${installStateRecording.toString()})(${JSON.stringify(workspaceOrigin)}, ${installStateObserver.toString()});`;
}
