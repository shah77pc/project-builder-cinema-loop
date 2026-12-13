const state = {
  project: null,
  projects: [],
  source: [],
  components: [],
  loading: false,
  pending: null,
  pendingKind: null,
  designMode: false,
  variants: [],
  selectedDesign: '',
  designRequest: '',
  designCount: '',
  stateChanges: null,
  renderedGeometry: null,
  recording: null,
  progressJob: null,
  progressTimer: null,
  progressEvents: [],
  cinema: null,
  cinemaPending: false,
  cinemaAvailable: false,
  followCinema: true,
  cinemaDraftId: null,
  previewLoad: null,
  previewHold: false,
  previewFailed: '',
};

const fields = Object.fromEntries([
  'new-project', 'import-menu', 'import-folder', 'import-files', 'folder-input', 'files-input',
  'components-input', 'projects', 'conversation', 'messages', 'new-conversation', 'composer',
  'composer-status', 'attachments', 'attachment-summary', 'clear-attachments', 'prompt',
  'add-components', 'send', 'revision', 'open-preview', 'download', 'empty-preview',
  'preview-heading', 'preview-description', 'preview-shell', 'preview', 'desktop', 'mobile', 'preview-hold', 'preview-update', 'preview-cue',
  'design-mode', 'design-variants', 'design-choices', 'apply-design', 'design-description', 'design-relationship', 'design-checks', 'design-check-list',
  'design-value-audit', 'design-value-dom', 'observation-count',
  'measure-rendered-layout', 'rendered-geometry', 'rendered-geometry-status', 'rendered-geometry-summary',
  'rendered-geometry-groups', 'rendered-geometry-unresolved',
  'design-value-motion',
  'check-state-changes', 'record-interactions', 'state-change-status', 'state-change-summary', 'state-change-groups', 'state-change-unresolved',
  'build-activity',
  'cinema-panel', 'cinema-status', 'cinema-rounds', 'cinema-toggle', 'cinema-watch', 'cinema-stop',
].map(id => [id, document.getElementById(id)]));

const storageKey = 'project-builder.active-project';
const recordingType = 'builder-state-recording';
const textExtensions = /\.(?:html|css|js|mjs|json|md|txt|svg|ts|tsx|jsx|vue|xml|webmanifest)$/i;
const ignoredDirectories = new Set(['node_modules', '.git', '.next', '.cache']);

function rememberProject(id) {
  try {
    if (id) localStorage.setItem(storageKey, id);
    else localStorage.removeItem(storageKey);
  } catch { /* Project selection still works if the browser disables local storage. */ }
}

function rememberedProject() {
  try { return localStorage.getItem(storageKey); }
  catch { return null; }
}

async function request(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof data.error === 'string' ? data.error : data.error?.message;
    const error = new Error(detail || `The request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function showError(error) {
  const text = typeof error === 'string' ? error : error?.message;
  fields['composer-status'].textContent = text || '';
  fields['composer-status'].hidden = !text;
}

function clearProgress() {
  clearTimeout(state.progressTimer);
  state.progressTimer = null;
  state.progressJob = null;
  state.progressEvents = [];
  fields['build-activity'].replaceChildren();
  fields['build-activity'].hidden = true;
}

async function readProgress(job) {
  try {
    const { events, complete, failed } = await request(`/api/progress/${encodeURIComponent(job)}`);
    if (state.progressJob !== job) return true;
    if (Array.isArray(events)) {
      const texts = events.flatMap(event => typeof event?.text === 'string' && event.text.trim() ? [event.text.trim()] : []);
      const activity = fields['build-activity'];
      const previous = state.progressEvents;
      const atBottom = fields.conversation.scrollHeight - fields.conversation.clientHeight - fields.conversation.scrollTop < 48;
      const activityAtBottom = activity.scrollHeight - activity.clientHeight - activity.scrollTop < 24;
      if (texts.length >= previous.length) {
        const samePrefix = previous.every((text, index) => texts[index] === text);
        if (!samePrefix) activity.replaceChildren();
        for (const text of samePrefix ? texts.slice(previous.length) : texts) {
          const item = document.createElement('li');
          item.textContent = text;
          activity.append(item);
        }
        state.progressEvents = texts;
        activity.hidden = !texts.length;
        if (activityAtBottom) activity.scrollTop = activity.scrollHeight;
        if (atBottom && texts.length > previous.length) fields.conversation.scrollTop = fields.conversation.scrollHeight;
      }
    }
    return Boolean(complete || failed);
  } catch {
    return false;
  }
}

function startProgress() {
  clearProgress();
  const job = crypto.randomUUID();
  state.progressJob = job;
  const poll = async () => {
    const finished = await readProgress(job);
    if (!finished && state.progressJob === job && state.pending !== null) {
      state.progressTimer = setTimeout(poll, 440);
    }
  };
  state.progressTimer = setTimeout(poll, 440);
  return job;
}

function finishProgress(job) {
  if (state.progressJob !== job) return;
  clearTimeout(state.progressTimer);
  state.progressTimer = null;
  void readProgress(job);
}

function safePreview(value) {
  if (!value) return null;
  try {
    const url = new URL(value, window.location.href);
    if (url.protocol === 'http:' && url.origin !== window.location.origin &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !url.username && !url.password) return url.href;
  } catch { /* Unusable preview URL. */ }
  return null;
}

function previewIdentity(value) {
  const preview = safePreview(value);
  if (!preview) return null;
  const url = new URL(preview);
  const match = /^\/preview\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\//i.exec(url.pathname);
  return match ? { preview, previewId: match[1], url } : null;
}

function recordingTarget() {
  const target = previewIdentity(fields.preview.getAttribute('src'));
  return target?.url.searchParams.get('watch') === '1' && fields.preview.contentWindow
    ? { ...target, origin: target.url.origin, frame: fields.preview.contentWindow } : null;
}

function renderProjects() {
  const list = [['', 'New project'], ...state.projects.map(project => [project.id, project.title || 'Untitled project'])];
  const stamp = JSON.stringify(list);
  if (fields.projects.dataset.options !== stamp) {
    fields.projects.replaceChildren(...list.map(([id, title]) => new Option(title, id)));
    fields.projects.dataset.options = stamp;
  }
  if (fields.projects.value !== (state.project?.id || '')) fields.projects.value = state.project?.id || '';
}

function messageElement(role, value, pending = false) {
  const message = document.createElement('div');
  message.className = role === 'user' ? 'message message-user' : 'message';
  const label = document.createElement('p');
  label.className = 'message-role';
  label.textContent = role === 'challenger' ? 'Film challenger' : role === 'user' ? 'You' : 'Builder';
  const text = document.createElement('p');
  text.className = pending ? 'message-text message-pending' : 'message-text';
  text.textContent = value;
  message.append(label, text);
  return message;
}

function renderMessages() {
  const pane = fields.conversation;
  const stickToLatest = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
  const messages = (state.project?.messages || []).map(({ role, text }) => {
    const direction = role === 'user' && /^Cinema challenge \d+\n\nFilm brief:/.test(text)
      ? text.split('\nDirection: ')[1]?.split(/\n(?:Opening|Visible movement and timing|Acceptance check): /)[0]
      : null;
    return direction ? messageElement('challenger', direction) : messageElement(role, text);
  });
  if (state.designRequest) {
    messages.push(messageElement('user', state.designRequest));
    messages.push(messageElement('assistant', state.designCount));
  }
  if (state.pending !== null) {
    if (state.pendingKind !== 'apply') messages.push(messageElement('user', state.pending || 'Import this project.'));
    const progress = {
      design: 'Exploring designs and checking them in the browser…',
      apply: 'Applying the selected design…',
    };
    messages.push(messageElement('assistant', progress[state.pendingKind]
      || (state.project ? 'Updating the project…' : 'Building the project…'), true));
  }
  fields.messages.replaceChildren(...messages);
  fields['new-conversation'].hidden = Boolean(state.project || messages.length);
  if (stickToLatest) pane.scrollTop = pane.scrollHeight;
}

function activeDesign() {
  return state.variants.find(variant => variant.id === state.selectedDesign);
}

function auditGroups(audit) {
  return Array.isArray(audit?.groups) ? audit.groups.filter(group =>
    typeof group?.label === 'string' && group.label.trim() &&
    typeof group.detail === 'string' && group.detail.trim()) : [];
}

function auditRows(items) {
  return items.map(({ label, detail }) => {
    const row = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = label;
    row.append(name, document.createTextNode(` — ${detail}`));
    return row;
  });
}

function renderStateChangeAudit() {
  const run = state.stateChanges;
  const status = run?.status || '';
  const audit = run?.result;
  const summary = typeof audit?.summary === 'string' ? audit.summary.trim() : '';
  const unresolved = typeof audit?.unresolvedDetail === 'string' ? audit.unresolvedDetail.trim() : '';
  const groups = auditGroups(audit);
  const target = recordingTarget();
  const phase = state.recording?.phase;
  const recordButton = fields['record-interactions'];
  fields['check-state-changes'].disabled = Boolean(run?.running) || !state.project;
  recordButton.hidden = !target || !state.project;
  recordButton.disabled = !target || !state.project || (Boolean(run?.running) && phase !== 'recording');
  recordButton.textContent = {
    starting: 'Starting recording…', recording: 'Stop recording', stopping: 'Stopping recording…',
  }[phase] || 'Record interactions';
  recordButton.setAttribute('aria-pressed', String(Boolean(phase)));
  fields['state-change-status'].hidden = !status;
  if (fields['state-change-status'].textContent !== status) fields['state-change-status'].textContent = status;
  fields['state-change-summary'].hidden = !summary;
  fields['state-change-summary'].textContent = summary;
  fields['state-change-groups'].hidden = groups.length === 0;
  fields['state-change-groups'].replaceChildren(...auditRows(groups));
  fields['state-change-unresolved'].hidden = !unresolved;
  fields['state-change-unresolved'].textContent = unresolved;
}

async function submitBrowserAudit(key, action, run, renderAudit, body = {}) {
  const { id, revision } = state.project;
  const job = crypto.randomUUID();
  const current = () => state[key] === run && state.project?.id === id && state.project.revision === revision;
  const poll = async () => {
    if (!current() || !run.running) return;
    let complete = false;
    try {
      const report = await request(`/api/progress/${encodeURIComponent(job)}`);
      const latest = Array.isArray(report.events) && report.events.findLast(event =>
        typeof event?.text === 'string' && event.text.trim());
      if (current() && run.running && latest) {
        run.status = latest.text;
        renderAudit();
      }
      complete = report.complete || report.failed;
    } catch { /* The progress job may not have started yet. */ }
    if (current() && run.running && !complete) run.timer = setTimeout(poll, 440);
  };
  run.timer = setTimeout(poll, 440);
  renderAudit();
  try {
    const { valueAudit, revision: checkedRevision } = await request(`/api/projects/${encodeURIComponent(id)}/${action}`, { ...body, revision, job });
    if (!current()) return;
    if (Number.isInteger(checkedRevision) && checkedRevision !== revision) {
      throw new Error('The saved version changed during these checks.');
    }
    if (!isValueAudit(valueAudit)) throw new Error('The browser check report is unavailable.');
    run.result = valueAudit;
    run.status = '';
  } catch (error) {
    if (current()) run.status = error.message || 'The browser checks failed.';
  } finally {
    clearTimeout(run.timer);
    if (current()) {
      run.running = false;
      renderAudit();
    }
  }
}

function checkStateChanges() {
  if (!state.project || state.stateChanges?.running) return;
  const run = { running: true, status: 'Checking the saved project in an isolated browser…' };
  state.stateChanges = run;
  void submitBrowserAudit('stateChanges', 'state-changes', run, renderStateChangeAudit);
}

function renderGeometryAudit(target = previewIdentity(fields.preview.getAttribute('src'))) {
  const run = state.renderedGeometry;
  const status = run?.status || '';
  const audit = run?.result;
  const groups = auditGroups(audit);
  const unresolved = typeof audit?.unresolvedDetail === 'string' ? audit.unresolvedDetail.trim() : '';
  const summary = typeof audit?.summary === 'string' && audit.summary.trim() ? audit.summary.trim() :
    audit && !groups.length && !unresolved ? 'No rendered layout relationships were reported.' : '';
  fields['measure-rendered-layout'].hidden = !target || !state.project;
  fields['measure-rendered-layout'].disabled = Boolean(run?.running);
  fields['rendered-geometry'].hidden = !(status || audit);
  fields['rendered-geometry-status'].hidden = !status;
  if (fields['rendered-geometry-status'].textContent !== status) fields['rendered-geometry-status'].textContent = status;
  fields['rendered-geometry-summary'].hidden = !summary;
  fields['rendered-geometry-summary'].textContent = summary;
  fields['rendered-geometry-groups'].hidden = groups.length === 0;
  fields['rendered-geometry-groups'].replaceChildren(...auditRows(groups));
  fields['rendered-geometry-unresolved'].hidden = !unresolved;
  fields['rendered-geometry-unresolved'].textContent = unresolved;
}

function measureRenderedLayout() {
  const target = previewIdentity(fields.preview.getAttribute('src'));
  if (!target || !state.project || state.renderedGeometry?.running) return;
  const run = { running: true, status: 'Measuring the visible preview in an isolated browser…' };
  state.renderedGeometry = run;
  void submitBrowserAudit('renderedGeometry', 'rendered-relationships', run, renderGeometryAudit, { previewId: target.previewId });
}

function resetGeometryAudit() {
  clearTimeout(state.renderedGeometry?.timer);
  state.renderedGeometry = null;
}

function sendRecordingCommand(recording, command) {
  recording.frame.postMessage({ type: recordingType, token: recording.token, command }, recording.origin);
}

function resetRecording() {
  const recording = state.recording;
  if (recording) {
    state.recording = null;
    clearTimeout(recording.timer);
    sendRecordingCommand(recording, 'cancel');
  }
  if (state.stateChanges?.source === 'recording') {
    clearTimeout(state.stateChanges.timer);
    state.stateChanges = null;
  }
}

function recordingError(recording, detail) {
  if (state.recording !== recording) return;
  clearTimeout(recording.timer);
  state.recording = null;
  sendRecordingCommand(recording, 'cancel');
  recording.run.running = false;
  recording.run.status = detail;
  renderStateChangeAudit();
}

function toggleRecording() {
  const currentRecording = state.recording;
  if (currentRecording) {
    if (currentRecording.phase !== 'recording') return;
    currentRecording.phase = 'stopping';
    currentRecording.run.status = 'Finishing the interaction recording…';
    currentRecording.timer = setTimeout(() => recordingError(currentRecording, 'The preview did not finish recording. Try again.'), 12000);
    sendRecordingCommand(currentRecording, 'stop');
  } else {
    const target = recordingTarget();
    if (!target || !state.project || state.stateChanges?.running) return;
    const run = { source: 'recording', running: true, status: 'Connecting to the visible preview…' };
    const recording = { ...target, run, token: crypto.randomUUID(), phase: 'starting' };
    state.recording = recording;
    state.stateChanges = run;
    recording.timer = setTimeout(() => recordingError(recording, 'Recording is unavailable in this preview. Try again after it finishes loading.'), 7000);
    sendRecordingCommand(recording, 'start');
  }
  renderStateChangeAudit();
}

function receiveRecording(event) {
  const recording = state.recording;
  const { data } = event;
  if (!recording || event.source !== recording.frame || event.source !== fields.preview.contentWindow
      || event.origin !== recording.origin || fields.preview.getAttribute('src') !== recording.preview
      || data?.type !== recordingType || data.token !== recording.token) return;
  const detail = typeof data.detail === 'string' ? data.detail.trim().slice(0, 500) : '';
  if (data.status === 'started' && recording.phase === 'starting') {
    clearTimeout(recording.timer);
    recording.phase = 'recording';
    recording.run.status = 'Recording. Interact with the preview, then stop recording.';
  } else if (data.status === 'progress' && recording.phase === 'recording' && detail) {
    recording.run.status = detail;
  } else if (data.status === 'complete' && recording.phase !== 'starting') {
    if (!isValueAudit(data.report)) {
      recordingError(recording, 'The preview did not return a valid interaction recording.');
      return;
    }
    clearTimeout(recording.timer);
    state.recording = null;
    recording.run.status = 'Checking the recorded interactions…';
    void submitBrowserAudit('stateChanges', 'state-recording', recording.run, renderStateChangeAudit, {
      previewId: recording.previewId, report: data.report,
    });
    return;
  } else if (data.status === 'error') {
    recordingError(recording, detail || 'The preview could not record interactions.');
    return;
  }
  renderStateChangeAudit();
}

function renderDiscovery() {
  const target = previewIdentity(fields.preview.getAttribute('src'));
  fields['design-value-audit'].hidden = !state.project || watchingCinema();
  fields['design-value-dom'].hidden = !target || !state.project;
  fields['design-value-motion'].hidden = !state.project;
  renderStateChangeAudit();
  renderGeometryAudit(target);
}

async function refreshObservations() {
  if (!fields['design-value-audit'].open) return;
  const count = fields['observation-count'];
  try {
    const totals = await request('/api/observations');
    const numbers = new Intl.NumberFormat();
    count.textContent = `Observation archive · ${numbers.format(totals.distinctLayouts)} distinct layouts · ${numbers.format(BigInt(totals.representedBoxPairs))} box pairs represented · ${numbers.format(totals.interactionSamples)} sampled interactions`;
    count.hidden = false;
  } catch {
    count.hidden = true;
  }
}

function isValueAudit(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cancelPreviewLoad() {
  const pending = state.previewLoad;
  if (!pending) return;
  clearTimeout(pending.timer);
  clearTimeout(pending.commitTimer);
  pending.frame.remove();
  state.previewLoad = null;
}

function preloadPreview(src, title) {
  const frame = fields.preview.cloneNode(false);
  frame.removeAttribute('id');
  frame.classList.add('preview-loading');
  frame.inert = true;
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.title = title;
  frame.src = src;
  const pending = { frame, src };
  state.previewLoad = pending;
  const commit = () => {
    if (state.previewLoad !== pending) return;
    state.previewLoad = null;
    clearTimeout(pending.timer);
    clearTimeout(pending.commitTimer);
    resetRecording();
    resetGeometryAudit();
    fields.preview.remove();
    frame.id = 'preview';
    frame.classList.remove('preview-loading');
    frame.inert = false;
    frame.removeAttribute('aria-hidden');
    frame.removeAttribute('tabindex');
    fields.preview = frame;
    renderPreviewStatus();
    renderDiscovery();
  };
  frame.addEventListener('load', () => {
    if (state.previewLoad !== pending) return;
    requestAnimationFrame(() => requestAnimationFrame(commit));
    pending.commitTimer = setTimeout(commit, 180);
  }, { once: true });
  pending.timer = setTimeout(() => {
    if (state.previewLoad !== pending) return;
    cancelPreviewLoad();
    state.previewFailed = src;
    renderPreviewStatus();
  }, 20_000);
  fields['preview-shell'].append(frame);
}

function renderPreviewStatus() {
  const shown = previewIdentity(fields.preview.getAttribute('src'));
  const project = state.project;
  const sameProject = project && shown?.previewId === project.id;
  const shownRevision = sameProject ? Number(shown.url.searchParams.get('v')) || project.revision : undefined;
  const hold = fields['preview-hold'];
  hold.hidden = !sameProject || !(watchingCinema() || state.previewHold || state.previewFailed);
  hold.textContent = state.previewFailed ? 'Retry preview' : state.previewHold ? 'Resume live preview' : 'Hold preview';
  hold.setAttribute('aria-pressed', String(state.previewHold));
  fields.revision.hidden = !project;
  if (project) fields.revision.textContent = `Version ${shownRevision ?? project.revision}`;
  const update = fields['preview-update'];
  const message = state.previewFailed ? `Version ${project?.revision} could not load. Showing the previous cut.`
    : state.previewLoad ? `Loading version ${project?.revision}`
    : state.previewHold && shownRevision !== project?.revision ? `Version ${project.revision} ready`
    : state.previewHold ? 'Preview held' : '';
  if (update.textContent !== message) update.textContent = message;
  update.hidden = !message;

  const run = state.cinema;
  const round = sameProject && run?.projectId === project.id &&
    run.rounds.find(item => item.revision === shownRevision && item.status === 'saved' && item.number > 0);
  const cue = fields['preview-cue'];
  const direction = round?.title ? `${round.title} · ${round.purpose}` : round ? round.trigger
    ? `Try ${round.trigger} to see what changed in version ${shownRevision}.`
    : `Watch the opening to see what changed in version ${shownRevision}.` : '';
  if (cue.textContent !== direction) cue.textContent = direction;
  cue.hidden = !direction;
}

function renderPreview() {
  const design = activeDesign();
  const preview = safePreview(design?.previewUrl || state.project?.previewUrl);
  const frameURL = preview ? new URL(preview) : null;
  if (frameURL) frameURL.searchParams.set('watch', '1');
  const frameSrc = frameURL?.href || null;
  const showing = fields.preview.getAttribute('src');
  const title = design ? `${design.label} preview` : `${state.project?.title || 'Project'} preview`;
  if (state.previewLoad?.src !== frameSrc || state.previewHold) cancelPreviewLoad();
  if (state.previewFailed !== frameSrc) state.previewFailed = '';
  if (showing !== frameSrc) {
    const sameDocument = frameURL && previewIdentity(showing)?.url.pathname === frameURL.pathname;
    if (sameDocument && !design) {
      if (!state.previewHold && !state.previewLoad && !state.previewFailed) preloadPreview(frameSrc, title);
    } else {
      resetRecording();
      resetGeometryAudit();
      state.previewHold = false;
      fields.preview.title = title;
      if (frameSrc) fields.preview.src = frameSrc;
      else fields.preview.removeAttribute('src');
    }
  }
  fields['preview-shell'].hidden = preview === null;
  fields['empty-preview'].hidden = preview !== null;
  fields['open-preview'].hidden = preview === null;
  fields.download.hidden = !state.project || Boolean(design);
  fields['design-mode'].hidden = !state.project;
  fields['design-mode'].setAttribute('aria-pressed', String(state.designMode));
  if (state.project) {
    fields.download.href = `/api/projects/${encodeURIComponent(state.project.id)}/download`;
  }
  if (preview) {
    if (!state.previewLoad) fields.preview.title = title;
    fields['open-preview'].href = preview;
  } else {
    fields['open-preview'].removeAttribute('href');
    fields['preview-heading'].textContent = state.pending !== null ? 'Building your preview' : 'Your project appears here';
    fields['preview-description'].textContent = state.pending !== null ? 'The preview will open here when the project is ready.' : 'Send a prompt or import a project to see it in action.';
  }
  fields['design-variants'].hidden = state.variants.length === 0;
  const options = [new Option('Original', '')];
  for (const variant of state.variants) options.push(new Option(variant.label, variant.id));
  fields['design-choices'].replaceChildren(...options);
  fields['design-choices'].value = state.selectedDesign;
  fields['design-description'].textContent = design?.description || state.designCount;
  const relationship = typeof design?.relationship === 'string' ? design.relationship : '';
  fields['design-relationship'].textContent = relationship;
  fields['design-relationship'].hidden = !relationship;
  const checks = Array.isArray(design?.checks) ? design.checks : [];
  fields['design-checks'].hidden = checks.length === 0;
  fields['design-check-list'].replaceChildren(...checks.map(check => {
    const row = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = check.name;
    row.append(name, document.createTextNode(` — ${check.detail}`));
    return row;
  }));
  renderPreviewStatus();
  renderDiscovery();
}

function watchingCinema() {
  return Boolean(state.cinema?.running && (state.followCinema ||
    (state.project && state.cinema.projectId === state.project.id)));
}

function renderComposer() {
  const navigating = state.loading || state.pending !== null;
  const busy = navigating || watchingCinema() || state.cinemaPending;
  const attached = [];
  if (state.source.length) attached.push(`${state.source.length} project ${state.source.length === 1 ? 'file' : 'files'}`);
  if (state.components.length) attached.push(`${state.components.length} component ${state.components.length === 1 ? 'file' : 'files'}`);
  fields.attachments.hidden = attached.length === 0 || state.designMode;
  fields['attachment-summary'].textContent = attached.join(' · ');
  for (const id of ['new-project', 'import-folder', 'import-files', 'projects']) {
    fields[id].disabled = navigating;
  }
  for (const id of ['prompt', 'add-components', 'clear-attachments']) {
    fields[id].disabled = busy;
  }
  fields['add-components'].disabled = busy || state.designMode;
  fields['design-mode'].disabled = busy;
  fields['design-choices'].disabled = busy;
  fields['apply-design'].disabled = busy || !activeDesign();
  fields.send.disabled = busy || (!fields.prompt.value.trim() && (!state.source.length || Boolean(state.project)));
  fields.send.textContent = state.pending !== null
    ? state.pendingKind === 'design' ? 'Exploring…' : state.project ? 'Updating…' : 'Building…'
    : state.designMode ? 'Explore designs' : state.project ? 'Send request' : state.source.length ? 'Import project' : 'Build project';
  fields.prompt.placeholder = state.designMode ? 'Describe the designs you want to compare…' :
    state.project ? 'Describe what you want to change…' :
      state.source.length ? 'Describe any changes to make (optional)…' : 'Describe what you want to build…';
  fields.prompt.setAttribute('aria-label', state.designMode ? 'Design request' : 'Project request');
  fields.composer.setAttribute('aria-busy', String(state.pending !== null));
  const watching = watchingCinema();
  const otherRun = state.cinema?.running && !watching;
  fields['cinema-toggle'].hidden = !state.cinemaAvailable || watching;
  fields['cinema-toggle'].textContent = otherRun ? 'Start cinema loop here' : 'Start cinema loop';
  fields['cinema-toggle'].disabled = busy || (!state.project && !fields.prompt.value.trim());
  fields['cinema-watch'].hidden = !state.cinemaAvailable || !otherRun;
  fields['cinema-watch'].disabled = navigating || state.cinemaPending;
  fields['cinema-stop'].hidden = !state.cinemaAvailable || !watching;
  fields['cinema-stop'].disabled = state.cinemaPending || state.cinema?.phase === 'stopping';
}

function render() {
  renderProjects();
  renderMessages();
  renderPreview();
  renderComposer();
}

function useProject(project) {
  const switched = project?.id !== state.project?.id;
  const changed = switched || project?.revision !== state.project?.revision;
  if (changed) {
    state.designMode = false;
    state.variants = [];
    state.selectedDesign = '';
    state.designRequest = '';
    state.designCount = '';
    resetRecording();
    resetGeometryAudit();
    clearTimeout(state.stateChanges?.timer);
    state.stateChanges = null;
    if (switched) {
      state.previewHold = false;
      fields['design-value-audit'].open = false;
    }
  }
  state.project = project;
  if (project) {
    state.projects = [project, ...state.projects.filter(item => item.id !== project.id)];
    state.projects.sort((left, right) => (right.updatedAt || '').localeCompare(left.updatedAt || ''));
  }
  rememberProject(project?.id);
}

function clearDraft() {
  fields.prompt.value = '';
  state.source = [];
  state.components = [];
}

const cinemaOutcomes = { saved: 'Saved to preview', building: 'UltraAgent editing', rejected: 'Cut declined', stopped: 'Stopped' };

function renderCinema() {
  const run = state.cinema;
  const ownProject = state.project && run?.projectId === state.project.id;
  fields['cinema-panel'].hidden = !run || !(ownProject || state.followCinema);
  let status = run?.activity || '';
  if (run?.running && run.phase !== 'stopping') status = `Loop running. ${status}`;
  if (run?.phase === 'stopped' && !run.projectId) status = 'Stopped before the first cut was saved.';
  if (fields['cinema-status'].textContent !== status) fields['cinema-status'].textContent = status;
  const list = fields['cinema-rounds'];
  const rounds = run?.rounds.slice(-8).reverse() ?? [];
  const stamp = JSON.stringify([run?.id, rounds]);
  if (list.dataset.stamp === stamp) return;
  if (list.dataset.run !== run?.id) {
    list.replaceChildren();
    list.dataset.run = run?.id || '';
  }
  list.dataset.stamp = stamp;
  const existing = new Map([...list.children].map(item => [item.dataset.round, item]));
  for (const [index, round] of rounds.entries()) {
    const key = String(round.number);
    let item = existing.get(key);
    if (!item) {
      item = document.createElement('li');
      item.dataset.round = key;
      const details = document.createElement('details');
      details.open = index === 0;
      details.append(document.createElement('summary'));
      item.append(details);
    }
    existing.delete(key);
    const details = item.firstElementChild;
    const caption = details.firstElementChild;
    const name = round.title || (round.number ? `Challenge ${round.number}` : 'First cut');
    const heading = round.revision ? `${name} · Version ${round.revision}` : `${name} · ${cinemaOutcomes[round.status]}`;
    if (caption.textContent !== heading) caption.textContent = heading;
    const paragraphs = new Map([...details.querySelectorAll('p')].map(paragraph => [paragraph.dataset.field, paragraph]));
    for (const [label, detail] of [
      ['Purpose', round.purpose], ['Direction', round.challenge], ['Opening', round.sequence?.opening],
      ['Turn', round.sequence?.turn], ['Ending', round.sequence?.ending], ['Motion', round.motion],
      ['Observed', round.observation], ['Review', round.check], ['Result', round.summary],
    ]) {
      if (!detail) continue;
      const existingParagraph = paragraphs.get(label);
      if (existingParagraph?.lastChild.textContent === detail) continue;
      const paragraph = existingParagraph ?? document.createElement('p');
      paragraph.dataset.field = label;
      const name = document.createElement('strong');
      name.textContent = label + ' ';
      paragraph.replaceChildren(name, detail);
      if (!existingParagraph) details.append(paragraph);
    }
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
  }
  for (const item of existing.values()) item.remove();
}

async function updateCinema(run) {
  const current = state.project;
  const following = run && (state.followCinema || (current && current.id === run.projectId)) &&
    (run.running || run.id === state.cinema?.id && state.cinema?.running);
  const changed = run?.projectId !== current?.id || run?.revision !== current?.revision;
  state.cinema = run;
  renderCinema();
  renderPreviewStatus();
  renderDiscovery();
  renderComposer();
  if (following && run.projectId && changed && !state.loading && state.pending === null) {
    const { project } = await request(`/api/projects/${encodeURIComponent(run.projectId)}`);
    if (state.cinema?.id === run.id && state.project === current && state.pending === null &&
        !state.loading && (state.followCinema || state.project?.id === project.id)) {
      if (state.cinemaDraftId === run.id) {
        clearDraft();
        state.cinemaDraftId = null;
      }
      useProject(project);
      render();
    }
  }
}

async function pollCinema() {
  try {
    if (!state.cinemaPending) {
      const { run } = await request('/api/cinema');
      state.cinemaAvailable = true;
      if (!state.cinemaPending) await updateCinema(run);
    }
  } catch (error) {
    if (error.status === 404) {
      state.cinemaAvailable = false;
      renderComposer();
    }
    // The current preview stays visible while the workspace reconnects.
  } finally {
    setTimeout(pollCinema, state.cinema?.running ? 700 : 2500);
  }
}

async function changeCinema(stop) {
  if (fields[stop ? 'cinema-stop' : 'cinema-toggle'].disabled) return;
  const active = state.cinema;
  state.cinemaPending = true;
  showError();
  renderComposer();
  try {
    const { run } = stop
      ? await request('/api/cinema/stop', { id: active.id })
      : await request('/api/cinema', {
        projectId: state.project?.id, revision: state.project?.revision, prompt: fields.prompt.value.trim(),
        files: state.source.length ? state.source : undefined,
        components: state.components.length ? state.components : undefined,
        replaceId: active?.running ? active.id : undefined,
      });
    if (!stop) {
      state.followCinema = true;
      if (state.project) clearDraft();
      else state.cinemaDraftId = run.id;
      clearProgress();
      state.designMode = false;
      state.selectedDesign = '';
      renderPreview();
    }
    await updateCinema(run);
  } catch (error) {
    await handleRequestError(error);
  } finally {
    state.cinemaPending = false;
    renderComposer();
  }
}

async function loadProject(id) {
  if (state.loading || state.pending !== null) return;
  state.followCinema = false;
  state.cinemaDraftId = null;
  showError();
  if (!id) {
    clearDraft();
    clearProgress();
    useProject(null);
    render();
    renderCinema();
    fields.prompt.focus();
    return;
  }
  state.loading = true;
  renderComposer();
  try {
    const { project } = await request(`/api/projects/${encodeURIComponent(id)}`);
    clearDraft();
    clearProgress();
    useProject(project);
  } catch (error) {
    showError(error);
  } finally {
    state.loading = false;
    render();
    renderCinema();
  }
}

async function submit(event) {
  event.preventDefault();
  if (state.loading || state.pending !== null || watchingCinema() || state.cinemaPending) return;
  const prompt = fields.prompt.value.trim();
  if (!prompt && (state.project || !state.source.length)) return;
  if (state.designMode) {
    await exploreDesigns(prompt);
    return;
  }
  showError();
  state.pending = prompt;
  state.pendingKind = 'edit';
  const job = startProgress();
  render();
  try {
    const components = state.components.length ? state.components : undefined;
    const { project } = state.project ? await request(`/api/projects/${encodeURIComponent(state.project.id)}/messages`, {
      prompt, components, revision: state.project.revision, job,
    }) : await request('/api/projects', {
      prompt, components, files: state.source.length ? state.source : undefined, job,
    });
    if (!project?.id) throw new Error('No project was returned. Your request is still in the composer.');
    useProject(project);
    clearDraft();
  } catch (error) {
    await handleRequestError(error);
  } finally {
    state.pending = null;
    state.pendingKind = null;
    finishProgress(job);
    render();
    fields.prompt.focus();
  }
}

async function handleRequestError(error) {
  if (error.status === 409 && state.project) {
    try {
      const { project } = await request(`/api/projects/${encodeURIComponent(state.project.id)}`);
      if (project?.revision !== state.project.revision) {
        useProject(project);
        showError('Loaded the newer saved version. Your draft is still in the composer.');
        return;
      }
    } catch { /* Keep the current view and show the original conflict. */ }
  }
  showError(error);
}

async function exploreDesigns(prompt) {
  if (!prompt || !state.project) return;
  showError();
  state.pending = prompt;
  state.pendingKind = 'design';
  const job = startProgress();
  render();
  try {
    const { variants, directions, tested, passed, failures, contrastRepaired } = await request(`/api/projects/${encodeURIComponent(state.project.id)}/designs`, {
      prompt, revision: state.project.revision, job,
    });
    const valid = Array.isArray(variants) ? variants.filter(variant =>
      typeof variant?.id === 'string' && typeof variant.label === 'string' && safePreview(variant.previewUrl)) : [];
    const rejectedChecks = failures && typeof failures === 'object' ? Object.entries(failures)
      .sort((a, b) => b[1] - a[1]).slice(0, 2).map(([name, count]) => `${name} (${count})`).join(', ') : '';
    if (!valid.length) {
      throw new Error(`No variants passed the browser checks.${rejectedChecks ? ` Most common failures were ${rejectedChecks}.` : ''}`);
    }
    const checked = Number.isInteger(tested) ? tested : valid.length;
    const verified = Number.isInteger(passed) ? passed : valid.length;
    const planned = Number.isInteger(directions) ? directions : valid.length;
    state.variants = valid;
    state.selectedDesign = valid[0].id;
    state.designRequest = prompt;
    state.designCount = `Explored ${planned} design ${planned === 1 ? 'direction' : 'directions'}. ${verified} of ${checked} versions passed. ${valid.length} ${valid.length === 1 ? 'design is' : 'designs are'} available to preview.` +
      (Number.isInteger(contrastRepaired) && contrastRepaired > 0 ? ` ${contrastRepaired} passed after contrast corrections.` : '') +
      (rejectedChecks ? ` Most common failures were ${rejectedChecks}.` : '');
    fields.prompt.value = '';
  } catch (error) {
    await handleRequestError(error);
  } finally {
    state.pending = null;
    state.pendingKind = null;
    finishProgress(job);
    render();
    if (state.variants.length) fields['design-choices'].focus();
    else fields.prompt.focus();
  }
}

async function applyDesign() {
  const design = activeDesign();
  if (!design || !state.project || state.loading || state.pending !== null) return;
  const id = encodeURIComponent(state.project.id);
  showError();
  state.pending = design.label;
  state.pendingKind = 'apply';
  const job = startProgress();
  render();
  try {
    const { project } = await request(`/api/projects/${id}/designs/${encodeURIComponent(design.id)}/apply`, {
      revision: state.project.revision, job,
    });
    if (project?.id !== state.project.id) throw new Error('The selected design could not be applied.');
    useProject(project);
  } catch (error) {
    await handleRequestError(error);
  } finally {
    state.pending = null;
    state.pendingKind = null;
    finishProgress(job);
    render();
    if (state.variants.length) fields['apply-design'].focus();
    else fields.prompt.focus();
  }
}

async function readFiles(input, folder) {
  const selected = Array.from(input.files || []);
  input.value = '';
  const files = [];
  for (const file of selected) {
    const parts = folder ? file.webkitRelativePath.split('/').slice(1) : [file.name];
    const path = parts.join('/');
    if (!textExtensions.test(path) || parts.some(part => ignoredDirectories.has(part))) continue;
    files.push({ path, content: await file.text() });
  }
  if (!files.length) throw new Error('Choose readable project files such as HTML, CSS, or JavaScript.');
  return files;
}

async function attach(input, mode) {
  if (!input.files?.length || state.loading || state.pending !== null) return;
  showError();
  state.loading = true;
  renderComposer();
  try {
    const files = await readFiles(input, mode === 'folder');
    if (mode === 'components') {
      const merged = new Map(state.components.map(file => [file.path.toLowerCase(), file]));
      for (const file of files) merged.set(file.path.toLowerCase(), file);
      state.components = [...merged.values()];
    } else {
      if (!files.some(file => file.path === 'index.html')) throw new Error('Choose a web project with index.html at the top level.');
      state.followCinema = false;
      useProject(null);
      clearDraft();
      clearProgress();
      state.source = files;
    }
  } catch (error) {
    showError(error);
  } finally {
    state.loading = false;
    render();
    renderCinema();
    fields.prompt.focus();
  }
}

function setMobile(active) {
  fields['preview-shell'].classList.toggle('mobile', active);
  fields.mobile.setAttribute('aria-pressed', String(active));
  fields.desktop.setAttribute('aria-pressed', String(!active));
}

fields.composer.addEventListener('submit', submit);
fields.prompt.addEventListener('input', renderComposer);
fields.prompt.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!fields.send.disabled) fields.composer.requestSubmit();
  }
});
fields.projects.addEventListener('change', () => loadProject(fields.projects.value));
fields['new-project'].addEventListener('click', () => loadProject(''));
fields['add-components'].addEventListener('click', () => fields['components-input'].click());
fields['clear-attachments'].addEventListener('click', () => {
  state.source = [];
  state.components = [];
  renderComposer();
});
for (const [trigger, input, mode] of [
  ['import-folder', 'folder-input', 'folder'], ['import-files', 'files-input', 'files'],
  ['add-components', 'components-input', 'components'],
]) {
  if (mode !== 'components') fields[trigger].addEventListener('click', () => {
    fields['import-menu'].open = false;
    fields[input].click();
  });
  fields[input].addEventListener('change', () => attach(fields[input], mode));
}
for (const button of document.querySelectorAll('[data-prompt]')) button.addEventListener('click', () => {
  if (state.loading || state.pending !== null) return;
  fields.prompt.value = button.dataset.prompt;
  renderComposer();
  fields.prompt.focus();
});
fields.desktop.addEventListener('click', () => setMobile(false));
fields.mobile.addEventListener('click', () => setMobile(true));
fields['cinema-toggle'].addEventListener('click', () => void changeCinema(false));
fields['cinema-stop'].addEventListener('click', () => void changeCinema(true));
fields['cinema-watch'].addEventListener('click', () => {
  state.followCinema = true;
  void updateCinema(state.cinema).catch(showError);
});
fields['preview-hold'].addEventListener('click', () => {
  if (state.previewFailed) state.previewFailed = '';
  else state.previewHold = !state.previewHold;
  renderPreview();
});
fields['design-mode'].addEventListener('click', () => {
  if (!state.project || state.loading || state.pending !== null) return;
  state.designMode = !state.designMode;
  showError();
  render();
  fields.prompt.focus();
});
fields['design-choices'].addEventListener('change', () => {
  state.selectedDesign = fields['design-choices'].value;
  renderPreview();
  renderComposer();
});
fields['apply-design'].addEventListener('click', applyDesign);
fields['check-state-changes'].addEventListener('click', checkStateChanges);
fields['record-interactions'].addEventListener('click', toggleRecording);
fields['measure-rendered-layout'].addEventListener('click', measureRenderedLayout);
fields['design-value-audit'].addEventListener('toggle', refreshObservations);
window.addEventListener('message', receiveRecording);

render();
try {
  ({ projects: state.projects } = await request('/api/projects'));
  renderProjects();
  const active = rememberedProject();
  if (active && state.projects.some(project => project.id === active)) await loadProject(active);
} catch (error) {
  showError(error);
}
void pollCinema();
