import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { generateProject } from './generate-project.mjs';
import { normalizeFiles, projectStore, zipFiles } from './project-store.mjs';
import { searchDesigns } from './design-search.mjs';
import { verifyDesignPreviews } from './design-browser.mjs';
import { repairDesignContrast } from './design-contrast.mjs';
import { inspectRecordedStateMotion, inspectStateMotion, normalizeStateRecording } from './state-motion.mjs';
import { stateRecordingScript } from './state-recording.mjs';
import { inspectRenderedDesign } from './rendered-design.mjs';
import { observationFingerprint, observationStore } from './observation-store.mjs';
import { challengeCinema, checkCinemaCut, inspectCinema } from './cinema-challenger.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const hostname = '127.0.0.1';
const port = Number(process.env.BUILDER_PORT ?? 4380);
const previewPort = Number(process.env.BUILDER_PREVIEW_PORT ?? 4381);
if (![port, previewPort].every(value => Number.isInteger(value) && value > 0 && value < 65536) || port === previewPort) {
  throw new Error('Choose two distinct local TCP ports for the workspace and its preview.');
}
const origin = `http://${hostname}:${port}`;
const previewOrigin = `http://${hostname}:${previewPort}`;
const recorderPath = '/_builder/state-recorder.js';
const recorderScript = stateRecordingScript(origin);
const dataRoot = resolve(root, process.env.BUILDER_DATA ?? '.projects');
const store = projectStore(dataRoot);
const observations = observationStore(dataRoot);
const builds = new Set();
const designs = new Map();
const jobs = new Map();
const stateChecks = new Map();
const geometryChecks = new Map();
let collectingObservations = false;
let cinemaRun;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const stateMotionRequest = /\b(?:animat(?:e[ds]?|ions?|ing)|motion|transitions?|state[- ]changes?)\b/i;
const entry = process.env.BUILDER_ULTRAAGENT ?? 'C:/ultraagent/ultraagent.mjs';
const model = process.env.BUILDER_MODEL ?? 'gpt-5.6-sol';
const beastReview = process.env.BUILDER_BEAST_REVIEW === '1';

const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.svg', 'image/svg+xml'],
]);
const shellAssets = new Map([['/', 'index.html'], ['/styles.css', 'styles.css'], ['/app.js', 'app.js']]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, payload, contentType, headers = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(payload);
}

function json(res, status, data) {
  send(res, status, JSON.stringify(data), 'application/json; charset=utf-8');
}

async function requestBody(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    throw new RequestError(415, 'Send project requests as JSON.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 2_000_000) {
      req.resume();
      throw new RequestError(413, 'The selected files are too large for one request.');
    }
    chunks.push(chunk);
  }
  try {
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new TypeError();
    return result;
  } catch {
    throw new RequestError(400, 'The request should contain a JSON object.');
  }
}

function promptText(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 8_000) {
    throw new RequestError(400, 'Enter a request of up to 8,000 characters.');
  }
  return value.trim();
}

function projectFiles(value, requireEntry) {
  try {
    return normalizeFiles(value ?? [], { requireEntry });
  } catch (error) {
    throw new RequestError(400, error.message);
  }
}

function expose(project) {
  return { ...project, previewUrl: `${previewOrigin}/preview/${project.id}/index.html?v=${project.revision}` };
}

function selectCurrentPreview(project, previewId) {
  if (typeof previewId !== 'string' || !uuid.test(previewId)) throw new RequestError(400, 'Choose a project preview.');
  if (previewId === project.id) return project;
  const variant = designs.get(previewId);
  if (!variant?.approved || variant.projectId !== project.id || variant.revision !== project.revision) {
    throw new RequestError(409, 'The preview expired. Reopen it and retry.');
  }
  return variant;
}

async function withActivity(body, action) {
  if (body.job === undefined) return action(() => {});
  if (typeof body.job !== 'string' || !uuid.test(body.job) || jobs.has(body.job)) {
    throw new RequestError(400, 'Start this request with a new activity ID.');
  }
  const now = Date.now();
  for (const [id, item] of jobs) {
    if (item.complete && (now - item.updated > 15 * 60_000 || jobs.size >= 100)) jobs.delete(id);
  }
  if (jobs.size >= 100) throw new RequestError(503, 'The workspace is busy.');
  const job = { events: [], complete: false, failed: false, updated: now };
  jobs.set(body.job, job);
  const progress = message => {
    job.events.push({ text: message });
    job.updated = Date.now();
  };
  try {
    return await action(progress);
  } catch (error) {
    job.failed = true;
    progress(error instanceof RequestError ? error.message : 'The workspace stopped before saving changes.');
    throw error;
  } finally {
    job.complete = true;
  }
}

function cachedStateCheck(project) {
  const saved = stateChecks.get(project.id);
  return saved?.revision === project.revision ? saved : undefined;
}

function rememberStateCheck(id, check) {
  const previous = stateChecks.get(id);
  if (previous?.revision === check.revision && previous.recording && !check.recording) {
    check.recording = previous.recording;
  }
  stateChecks.set(id, check);
  for (const [olderId, item] of stateChecks) {
    if (stateChecks.size <= 16) break;
    if (item.result && olderId !== id) stateChecks.delete(olderId);
  }
}

function checkStateMotion(project, progress, fresh = false) {
  const cached = cachedStateCheck(project);
  if (cached && (!cached.result || !fresh)) {
    progress(cached.result ? 'Using state-change observations for this revision.' : 'A state-change check is running for this revision.');
    return cached.promise;
  }
  const check = { revision: project.revision };
  check.promise = withDraftPreview(project, (preview, url) => inspectStateMotion(preview, url, progress)).then(async result => {
    await archiveObservation(project, 'interaction', result.capture, progress);
    check.result = result;
    return result;
  }, error => {
    if (stateChecks.get(project.id) === check) stateChecks.delete(project.id);
    throw error;
  });
  rememberStateCheck(project.id, check);
  return check.promise;
}

async function checkEditedMotion(project, progress) {
  try {
    return await checkStateMotion(project, progress);
  } catch (error) {
    process.stderr.write(`State-change check failed: ${error.message}\n`);
    progress('The browser could not complete the state-change check.');
  }
}

async function withDraftPreview(draft, inspect) {
  const id = randomUUID();
  const project = { ...draft, id, revision: 0, approved: false };
  designs.set(id, project);
  try {
    return await inspect(project, expose(project).previewUrl);
  } finally {
    designs.delete(id);
  }
}

function inspectDraftPreview(draft, progress, referenceRhythms) {
  return withDraftPreview(draft, async (project, url) => {
    const [motion, geometry] = await Promise.allSettled([
      inspectStateMotion(project, url, progress), inspectRenderedDesign(url, progress, { referenceRhythms }),
    ]);
    if (motion.status === 'rejected' && geometry.status === 'rejected') throw motion.reason;
    if (motion.status === 'rejected') progress('The draft interaction sample could not complete.');
    if (geometry.status === 'rejected') progress('The draft layout measurement could not complete.');
    return { ...(motion.status === 'fulfilled' ? motion.value : {}),
      ...(geometry.status === 'fulfilled' ? { renderedGeometry: geometry.value } : {}) };
  });
}

async function measureProjectLayout(project, progress, { fresh = false } = {}) {
  if (!project.id) return withDraftPreview(project, (_, url) => inspectRenderedDesign(url, progress));
  const cached = geometryChecks.get(project.id);
  if (!fresh && cached?.revision === project.revision) return cached.result;
  const result = await withDraftPreview(project, (_, url) => inspectRenderedDesign(url, progress));
  if (!project.projectId) await archiveObservation(project, 'layout', result.capture, progress);
  geometryChecks.delete(project.id);
  geometryChecks.set(project.id, { revision: project.revision, result });
  if (geometryChecks.size > 16) geometryChecks.delete(geometryChecks.keys().next().value);
  return result;
}

async function archiveObservation(project, kind, capture, progress) {
  try {
    const { written, metadata } = await observations.save(project, kind, capture);
    if (written) {
      const details = kind === 'layout'
        ? `${metadata.layouts.length} distinct initial layouts`
        : `${metadata.interactionSamples} interaction samples and ${metadata.trajectorySamples} trajectory samples`;
      progress(`Recorded ${details} for this project version.`);
    }
  } catch (error) {
    process.stderr.write(`Observation storage failed: ${error.message}\n`);
    progress('The measurements completed, but they could not be archived.');
  }
}

async function collectSavedObservations(progress) {
  if (collectingObservations) throw new RequestError(409, 'The saved projects are already being sampled.');
  collectingObservations = true;
  try {
    const projects = await store.list();
    const seen = new Set();
    let completed = 0, failed = 0;
    progress(`Collecting rendered observations from ${projects.length} saved projects.`);
    for (let index = 0; index < projects.length; index += 2) {
      const results = await Promise.allSettled(projects.slice(index, index + 2).map(async ({ id }) => {
        const project = await store.get(id);
        if (!project) return;
        const fingerprint = observationFingerprint(project);
        if (seen.has(fingerprint)) return;
        seen.add(fingerprint);
        const missing = (await Promise.all(['layout', 'interaction'].map(async kind =>
          (await observations.existing(fingerprint, kind)) ? null : kind))).filter(Boolean);
        await Promise.allSettled(missing.map(kind => {
          const report = message => progress(`${project.title} · ${message}`);
          return kind === 'layout' ? measureProjectLayout(project, report) : checkStateMotion(project, report);
        }));
        const archived = await Promise.all(['layout', 'interaction'].map(kind => observations.existing(fingerprint, kind)));
        if (!archived.every(Boolean)) throw new Error(`Capture incomplete for ${project.title}.`);
        completed++;
        progress(`Archived measurements for ${project.title} (${completed} versions complete).`);
      }));
      for (const result of results) {
        if (result.status === 'rejected') {
          failed++;
          progress(result.reason.message);
        }
      }
    }
    return { completed, failed, distinctSourceVersions: seen.size, observations: await observations.summary() };
  } finally {
    collectingObservations = false;
  }
}

async function tryMeasureProjectLayout(project, progress) {
  if (!project) return undefined;
  try {
    return await measureProjectLayout(project, progress);
  } catch (error) {
    process.stderr.write(`Rendered layout measurement failed: ${error.message}\n`);
    progress('The rendered layout measurement could not complete.');
  }
}

async function originalObservations(current, progress) {
  if (!current) return {};
  if (!current.id) {
    try {
      return await inspectDraftPreview(current, progress);
    } catch (error) {
      process.stderr.write(`Imported preview measurement failed: ${error.message}\n`);
      progress('The browser could not measure the imported project.');
      return {};
    }
  }
  const recording = cachedStateCheck(current)?.recording;
  if (recording) progress('Using observed changes from your interaction recording.');
  const [renderedGeometry, motion] = await Promise.all([
    tryMeasureProjectLayout(current, progress), recording ?? checkEditedMotion(current, progress),
  ]);
  return { renderedGeometry, ...motion };
}

async function build(prompt, current, components, progress, cinema) {
  try {
    if (cinema || !beastReview) {
      return await generateProject({ prompt, current, components, entry, model, progress,
        cinema: Boolean(cinema), signal: cinema?.signal });
    }
    const { renderedGeometry, guide: stateMotion } = await originalObservations(current, progress);
    return await generateProject({ prompt, current, components, entry, model, progress, stateMotion, beastReview,
      renderedGeometry: renderedGeometry?.guide,
      inspectPreview: draft => inspectDraftPreview(draft, progress, renderedGeometry?.rhythmRules) });
  } catch (error) {
    if (cinema?.signal.aborted) throw error;
    process.stderr.write(`Project generation failed: ${error.message}\n`);
    throw new RequestError(502, 'The build did not complete. Your last saved version is safe. Try the request again.');
  }
}

async function createProject(body, progress, cinema) {
  const prompt = promptText(body.prompt);
  const importing = Array.isArray(body.files) && body.files.length > 0;
  const files = projectFiles(body.files, importing);
  const components = projectFiles(body.components, false);
  if (!prompt && !importing) throw new RequestError(400, 'Describe what to build or select an existing project.');
  const id = randomUUID();
  const titleTag = files.find(file => file.path === 'index.html')?.content.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleTag?.[1].trim().slice(0, 80) || 'Imported project';
  progress(importing ? `Read ${files.length} imported project files.` : 'Starting a new browser project.');
  const request = cinema ? `${firstCut}\n\n${prompt}` : prompt;
  const generation = prompt ? await build(request, importing ? { title, files, messages: [] } : null, components, progress, cinema)
    : { title, files, summary: 'Project imported and ready to edit.' };
  const now = new Date().toISOString();
  const project = { id, title: generation.title, files: generation.files, components, revision: 1,
    createdAt: now, updatedAt: now, messages: [
      { role: 'user', text: prompt || 'Import this project.' }, { role: 'assistant', text: generation.summary },
    ] };
  await cinema?.beforeSave(project);
  await store.save(project);
  cinema?.saved(project);
  progress(`Saved ${project.files.length} project files. The preview is ready.`);
  if (beastReview && !cinema && stateMotionRequest.test(prompt)) await checkEditedMotion(project, progress);
  return expose(project);
}

function cinemaOwns(id) {
  return Boolean(cinemaRun?.running && cinemaRun.projectId === id);
}

async function reviseProject(id, body, progress, cinema) {
  if (builds.has(id) || (!cinema && cinemaOwns(id))) throw new RequestError(409, 'This project is already being updated.');
  const prompt = promptText(body.prompt);
  if (!prompt) throw new RequestError(400, 'Describe what you want to change.');
  const additions = projectFiles(body.components, false);
  builds.add(id);
  try {
    const current = await store.get(id);
    if (!current) throw new RequestError(404, 'Project not found.');
    if (current.revision !== body.revision) throw new RequestError(409, 'This project changed. Reopen it and retry.');
    progress(`Read version ${current.revision} with ${current.files.length} source files.`);
    const references = new Map(current.components.map(file => [file.path.toLowerCase(), file]));
    for (const file of additions) references.set(file.path.toLowerCase(), file);
    const components = projectFiles([...references.values()], false);
    const checkMotion = beastReview && !cinema && stateMotionRequest.test(prompt);
    const generation = await build(prompt, current, components, progress, cinema);
    const project = { ...current, title: generation.title, files: generation.files, components,
      revision: current.revision + 1, updatedAt: new Date().toISOString(), messages: [...current.messages,
        { role: 'user', text: prompt }, { role: 'assistant', text: generation.summary }] };
    await cinema?.beforeSave(project, current);
    await store.save(project);
    cinema?.saved(project);
    clearDesigns(id);
    progress(`Saved version ${project.revision}. The preview has been refreshed.`);
    if (checkMotion && (project.files.length !== current.files.length ||
      project.files.some((file, index) => file.path !== current.files[index].path || file.content !== current.files[index].content))) {
      await checkEditedMotion(project, progress);
    }
    return expose(project);
  } finally {
    builds.delete(id);
  }
}

const firstCut = 'Make the first playable cut of this brief as a meaningful interactive film. Choose an artistic premise and point of view for the entire experience. Stage a living opening image, a turn caused by the viewer’s real action, and an ending or return that changes the meaning of the opening. Give the whole sequence a coherent visual world and motion rhythm. Keep the app fully usable and give reduced-motion viewers the same progression. Build the actual browser project now.';

function cinemaStatus() {
  if (!cinemaRun) return null;
  const { id, running, projectId, revision, phase, activity, rounds } = cinemaRun;
  return { id, running, projectId, revision, phase, activity, rounds };
}

async function runCinema(run, current, body, brief) {
  const signal = run.stop.signal;
  const live = message => { if (!signal.aborted) run.activity = message; };
  let views;
  let candidateViews;
  let trigger;
  const lastChallenge = current?.messages.findLast(message => message.role === 'user' && /^Cinema challenge \d+\n/.test(message.text));
  const lastNumber = Number(lastChallenge?.text.match(/^Cinema challenge (\d+)\n/)?.[1]);
  let attempt = Number.isSafeInteger(lastNumber) ? lastNumber : 0;
  let failures = 0;
  let revisionNote;
  const cinema = {
    signal,
    async beforeSave(candidate, previous) {
      signal.throwIfAborted();
      if (previous && candidate.files.length === previous.files.length &&
          candidate.files.every((file, index) => file.path === previous.files[index].path && file.content === previous.files[index].content)) {
        throw new Error('UltraAgent returned the same source files.');
      }
      live('Checking the candidate’s opening and motion in desktop and phone browsers.');
      candidateViews = await withDraftPreview(candidate, (_, url) => inspectCinema(url, trigger));
      checkCinemaCut(views, candidateViews);
      signal.throwIfAborted();
    },
    saved(project) {
      run.projectId = project.id;
      run.revision = project.revision;
      views = candidateViews;
      revisionNote = project.messages.at(-1)?.text;
    },
  };
  try {
    while (!signal.aborted) {
      let round;
      try {
        if (!current) {
          run.phase = 'first-cut';
          live('UltraAgent is making the first cut.');
          current = await createProject(body, live, cinema);
          run.rounds.push({ number: 0, revision: current.revision, status: 'saved', summary: revisionNote });
        } else {
          run.phase = 'challenging';
          live('The challenger is watching the movement and what it communicates.');
          views ??= await inspectCinema(expose(current).previewUrl);
          signal.throwIfAborted();
          const direction = await challengeCinema({ entry, model, brief, views, recent: run.rounds.slice(-6), signal });
          signal.throwIfAborted();
          trigger = direction.trigger;
          round = { number: ++attempt, ...direction, status: 'building' };
          run.rounds.push(round);
          if (run.rounds.length > 24) run.rounds.shift();
          run.phase = 'revising';
          live('UltraAgent is applying the film direction.');
          current = await reviseProject(current.id, {
            revision: current.revision,
            prompt: `Cinema challenge ${round.number}\n\nFilm brief: ${brief.slice(0, 2200)}\n\nCut title: ${direction.title}\nChallenger’s observation: ${direction.observation}\nPurpose: ${direction.purpose}\nDirection: ${direction.challenge}\nOpening: ${direction.sequence.opening}\nTurn: ${direction.sequence.turn}\nEnding: ${direction.sequence.ending}\nVisible movement and timing: ${direction.motion}\nViewer action to sample: ${trigger || 'Opening frame'}\nAcceptance check: ${direction.check}\n\nBuild the complete artistic sequence. Change the related scenes together where the treatment calls for it. Preserve app functions, accessibility and explicit constraints from the film brief.`,
          }, live, cinema);
          Object.assign(round, { revision: current.revision, status: 'saved', summary: revisionNote });
        }
        failures = 0;
        run.phase = 'preview';
        live(`Version ${current.revision} is live in the browser.`);
        await delay(1500, undefined, { signal });
      } catch (error) {
        if (signal.aborted) {
          if (round?.status === 'building') round.status = 'stopped';
          break;
        }
        const message = error.message || 'The cut could not be completed.';
        if (round) Object.assign(round, { status: 'rejected', summary: message });
        run.phase = 'retrying';
        const seconds = Math.min(60, 5 * 2 ** Math.min(failures++, 4));
        live(`${message} Retrying in ${seconds}s.`);
        await delay(seconds * 1000, undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    }
  } finally {
    run.running = false;
    run.phase = signal.aborted ? 'stopped' : 'failed';
    run.activity = signal.aborted ? 'Stopped. The last saved cut is ready to play.' : 'The cinema loop stopped unexpectedly.';
  }
}

function stopCinema(run) {
  if (!run?.running) return;
  run.phase = 'stopping';
  run.activity = 'Stopping the loop. The last saved cut is still available.';
  run.stop.abort();
}

async function startCinema(body) {
  const prompt = promptText(body.prompt);
  const current = body.projectId ? await store.get(body.projectId) : null;
  if (body.projectId && !current) throw new RequestError(404, 'Project not found.');
  if (current && current.revision !== body.revision) throw new RequestError(409, 'This project changed. Reopen it and retry.');
  const active = cinemaRun?.running ? cinemaRun : null;
  if (active && (active.id !== body.replaceId || (current && current.id === active.projectId))) {
    throw new RequestError(409, 'A cinema loop is running. Use Watch running loop or start the loop from a different project.');
  }
  if (current && builds.has(current.id)) throw new RequestError(409, 'This project is already being updated.');
  if (!current && !prompt) throw new RequestError(400, 'Describe the app for the first cut.');
  if (!current) {
    projectFiles(body.files, Boolean(body.files?.length));
    projectFiles(body.components, false);
  }
  const base = current?.messages.find(message => message.role === 'user')?.text.slice(0, 1700);
  const brief = [current?.title, base, prompt].filter(Boolean).join('\n\n');
  const run = { id: randomUUID(), running: true, projectId: current?.id, revision: current?.revision,
    phase: 'first-cut', activity: 'Starting the cinema loop.', rounds: [], stop: new AbortController() };
  stopCinema(active);
  cinemaRun = run;
  void runCinema(run, current, body, brief).catch(error => {
    process.stderr.write(`Cinema loop failed: ${error.message}\n`);
  });
  return cinemaStatus();
}

function clearDesigns(projectId, keep = new Set()) {
  for (const [id, design] of designs) {
    if (design.projectId === projectId && !keep.has(id)) designs.delete(id);
  }
}

async function exploreDesigns(id, body, progress) {
  if (builds.has(id) || cinemaOwns(id)) throw new RequestError(409, 'This project is already in use by a build.');
  const prompt = promptText(body.prompt);
  if (!prompt) throw new RequestError(400, 'Describe the designs you want to explore.');
  builds.add(id);
  const temporary = [];
  try {
    const project = await store.get(id);
    if (!project) throw new RequestError(404, 'Project not found.');
    if (project.revision !== body.revision) throw new RequestError(409, 'This project changed. Reopen it and retry.');
    try {
      const { renderedGeometry, guide: stateMotion } = await originalObservations(project, progress);
      const { candidates, directions, considered, eligible, selectors } = await searchDesigns({
        prompt, project, entry, model, progress, stateMotion, renderedGeometry,
      });
      if (!candidates.length) return { variants: [], directions, considered, eligible, tested: 0, passed: 0, rejected: 0, failures: {} };
      for (const item of candidates) {
        const designId = randomUUID();
        const previewUrl = `${previewOrigin}/preview/${designId}/index.html`;
        const variant = { ...item, files: normalizeFiles(item.files), id: designId, previewUrl,
          projectId: id, revision: project.revision, prompt, approved: false };
        designs.set(designId, variant);
        temporary.push(variant);
      }
      progress('Checking layouts, script selectors, controls, and component motion on phone, tablet, laptop, and desktop.');
      let repairsStarted = 0;
      const checks = await verifyDesignPreviews(expose(project).previewUrl, temporary, {
        selectors,
        repairContrast(variant, repairs) {
          const saved = designs.get(variant.id);
          if (!saved) return false;
          const before = saved.files;
          if (!repairDesignContrast(saved, repairs)) return false;
          try {
            saved.files = normalizeFiles(saved.files);
          } catch {
            saved.files = before;
            return false;
          }
          if (++repairsStarted === 1) progress('Adjusting text colors against the measured backgrounds and running every check again.');
          return true;
        },
        progress({ completed, total, passed }) {
          if (completed === 1 || completed === total || completed % 3 === 0) {
            progress(`Browser checks finished for ${completed} of ${total} designs. ${passed} passed so far.`);
          }
        },
      });
      const testsById = new Map(checks.map(result => [result.id, result]));
      const failures = new Map();
      const variants = [];
      const displayed = new Set();
      let passed = 0;
      let contrastRepaired = 0;
      for (const design of temporary) {
        const result = testsById.get(design.id);
        if (result?.passed) {
          passed += 1;
          if (displayed.has(design.directionId)) {
            designs.delete(design.id);
            continue;
          }
          displayed.add(design.directionId);
          design.approved = true;
          if (result.contrastRepaired) contrastRepaired += 1;
          const { id: designId, label, description, previewUrl, structure, structural, relationship } = design;
          variants.push({ id: designId, label, description, previewUrl, structure, structural, relationship,
            checks: result.checks });
        } else {
          for (const { name } of (result?.checks ?? [{ name: 'Browser check' }]).filter(check => !check.passed)) {
            failures.set(name, (failures.get(name) ?? 0) + 1);
          }
          designs.delete(design.id);
        }
      }
      if (variants.length) clearDesigns(id, new Set(variants.map(variant => variant.id)));
      for (const [designId, design] of designs) {
        if (designs.size <= 96) break;
        if (design.approved && design.projectId !== id) designs.delete(designId);
      }
      const tested = temporary.length, rejected = tested - passed;
      if (contrastRepaired) progress(`${contrastRepaired} designs passed after contrast corrections and a full recheck.`);
      progress(`${passed} of ${tested} versions passed. ${variants.length ? `Showing ${variants.length} distinct design ${variants.length === 1 ? 'direction' : 'directions'}.` : 'The saved design is still available.'}`);
      return { variants, directions, considered, eligible, tested, passed, rejected, contrastRepaired,
        failures: Object.fromEntries(failures) };
    } catch (error) {
      for (const item of temporary) designs.delete(item.id);
      process.stderr.write(`Design exploration failed: ${error.message}\n`);
      throw new RequestError(502, 'Design exploration could not finish. Your saved project is unchanged.');
    }
  } finally {
    builds.delete(id);
  }
}

async function applyDesign(id, designId, body, progress) {
  if (builds.has(id) || cinemaOwns(id)) throw new RequestError(409, 'This project is already in use by a build.');
  builds.add(id);
  try {
    const current = await store.get(id);
    if (!current) throw new RequestError(404, 'Project not found.');
    const design = designs.get(designId);
    if (!design?.approved || design.projectId !== id) throw new RequestError(404, 'Explore designs again to apply a preview.');
    if (current.revision !== body.revision || current.revision !== design.revision) {
      throw new RequestError(409, 'The saved project changed. Explore designs for the new version.');
    }
    progress(`Applying ${design.label} to the saved project.`);
    const project = { ...current, files: design.files, revision: current.revision + 1, updatedAt: new Date().toISOString(),
      messages: [...current.messages, { role: 'user', text: design.prompt },
        { role: 'assistant', text: `Applied ${design.label}. ${design.description}.` }] };
    await store.save(project);
    clearDesigns(id);
    progress(`Saved version ${project.revision} and refreshed the preview.`);
    return expose(project);
  } finally {
    builds.delete(id);
  }
}

function handle(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (!(error instanceof RequestError)) process.stderr.write(`Workspace error: ${error.message}\n`);
      if (!res.headersSent && !res.destroyed) {
        json(res, error.status ?? 500, { error: error.status ? error.message : 'Something went wrong in the workspace.' });
      }
    }
  };
}

const workspace = createServer(handle(async (req, res) => {
  if (req.headers.host !== `${hostname}:${port}`) throw new RequestError(421, 'Use the printed local workspace address.');
  const { pathname } = new URL(req.url, origin);
  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== origin) throw new RequestError(403, 'Invalid request origin.');
  if (req.method === 'GET' && pathname === '/favicon.ico') return send(res, 204, '', 'image/x-icon');
  if (req.method === 'GET' && shellAssets.has(pathname)) {
    const filename = shellAssets.get(pathname);
    const bytes = await readFile(resolve(root, 'public', filename));
    return send(res, 200, bytes, contentTypes.get(extname(filename)), {
      'Content-Security-Policy': `default-src 'self'; frame-src ${previewOrigin}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
    });
  }
  if (pathname === '/api/observations') {
    if (req.method === 'GET') return json(res, 200, await observations.summary());
    if (req.method === 'POST') {
      const body = await requestBody(req);
      return json(res, 200, await withActivity(body, collectSavedObservations));
    }
  }
  if (pathname === '/api/projects') {
    if (req.method === 'GET') return json(res, 200, { projects: await store.list() });
    if (req.method === 'POST') {
      const body = await requestBody(req);
      return json(res, 201, { project: await withActivity(body, progress => createProject(body, progress)) });
    }
  }
  if (pathname === '/api/cinema') {
    if (req.method === 'GET') return json(res, 200, { run: cinemaStatus() });
    if (req.method === 'POST') return json(res, 202, { run: await startCinema(await requestBody(req)) });
  }
  if (pathname === '/api/cinema/stop' && req.method === 'POST') {
    const body = await requestBody(req);
    if (!cinemaRun || body.id !== cinemaRun.id) throw new RequestError(404, 'That cinema run is unavailable.');
    stopCinema(cinemaRun);
    return json(res, 200, { run: cinemaStatus() });
  }
  const progressMatch = /^\/api\/progress\/([a-f\d-]{36})$/.exec(pathname);
  if (req.method === 'GET' && progressMatch) {
    const job = jobs.get(progressMatch[1]);
    if (!job) throw new RequestError(404, 'No activity for this request yet.');
    return json(res, 200, { events: job.events, complete: job.complete, failed: job.failed });
  }
  const designMatch = /^\/api\/projects\/([a-f\d-]{36})\/designs(?:\/([a-f\d-]{36})\/apply)?$/.exec(pathname);
  if (req.method === 'POST' && designMatch) {
    const [, id, designId] = designMatch;
    const body = await requestBody(req);
    if (designId) return json(res, 200, { project: await withActivity(body, progress => applyDesign(id, designId, body, progress)) });
    return json(res, 200, await withActivity(body, progress => exploreDesigns(id, body, progress)));
  }
  const match = /^\/api\/projects\/([a-f\d-]{36})(?:\/(messages|download|values|state-changes|state-recording|rendered-relationships))?$/.exec(pathname);
  if (match) {
    const [, id, action] = match;
    if (req.method === 'POST' && action === 'messages') {
      const body = await requestBody(req);
      return json(res, 200, { project: await withActivity(body, progress => reviseProject(id, body, progress)) });
    }
    if (req.method === 'POST' && (action === 'state-changes' || action === 'state-recording' || action === 'rendered-relationships')) {
      const body = await requestBody(req);
      return json(res, 200, await withActivity(body, async progress => {
        const project = await store.get(id);
        if (!project) throw new RequestError(404, 'Project not found.');
        if (project.revision !== body.revision) throw new RequestError(409, 'This project changed. Reopen it and retry.');
        let recording;
        const selected = action === 'state-changes' ? project : selectCurrentPreview(project, body.previewId);
        if (action === 'state-recording') {
          try {
            recording = normalizeStateRecording(body.report);
          } catch (error) {
            throw new RequestError(400, error.message);
          }
        }
        let result;
        try {
          if (action === 'rendered-relationships') result = await measureProjectLayout(selected, progress, { fresh: true });
          else if (recording) result = await inspectRecordedStateMotion(recording, progress);
          else result = await checkStateMotion(project, progress, true);
        } catch (error) {
          if (action === 'rendered-relationships') {
            process.stderr.write(`Rendered layout check failed: ${error.message}\n`);
            throw new RequestError(502, 'The browser could not complete the rendered layout check.');
          }
          process.stderr.write(`State-change check failed: ${error.message}\n`);
          throw new RequestError(502, 'The browser could not complete the state-change check.');
        }
        if ((await store.get(id))?.revision !== project.revision) {
          throw new RequestError(409, 'The project changed during the check. Open the saved revision and retry.');
        }
        if (recording && selected.id === id) {
          const cached = cachedStateCheck(project);
          if (cached) cached.recording = result;
          else rememberStateCheck(id, { revision: project.revision, result, recording: result, promise: Promise.resolve(result) });
        }
        return { revision: project.revision, valueAudit: result.valueAudit };
      }));
    }
    if (req.method === 'GET' && [undefined, 'download', 'values'].includes(action)) {
      const project = await store.get(id);
      if (!project) throw new RequestError(404, 'Project not found.');
      if (action === 'values') {
        try {
          const { valueAudit } = await measureProjectLayout(project, () => {});
          return json(res, 200, { valueAudit, revision: project.revision });
        } catch (error) {
          process.stderr.write(`Rendered layout check failed: ${error.message}\n`);
          throw new RequestError(502, 'The browser could not complete the rendered layout check.');
        }
      }
      if (action === 'download') {
        const name = project.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
        return send(res, 200, zipFiles(project.files), 'application/zip', { 'Content-Disposition': `attachment; filename="${name}.zip"` });
      }
      return json(res, 200, { project: expose(project) });
    }
  }
  throw new RequestError(404, 'Page not found.');
}));

const preview = createServer(handle(async (req, res) => {
  if (req.headers.host !== `${hostname}:${previewPort}`) throw new RequestError(421, 'Use the workspace preview address.');
  const { pathname, searchParams } = new URL(req.url, previewOrigin);
  if (req.method === 'GET' && pathname === '/favicon.ico') return send(res, 204, '', 'image/x-icon');
  if (req.method === 'GET' && pathname === recorderPath) return send(res, 200, recorderScript, 'text/javascript; charset=utf-8');
  const match = /^\/preview\/([a-f\d-]{36})\/(.*)$/.exec(pathname);
  if (!match || req.method !== 'GET') throw new RequestError(404, 'Preview file not found.');
  const project = designs.get(match[1]) ?? await store.get(match[1]);
  let path;
  try { path = decodeURIComponent(match[2]) || 'index.html'; } catch { throw new RequestError(400, 'Invalid preview URL.'); }
  const file = project?.files.find(item => item.path === path);
  if (!file) throw new RequestError(404, 'Preview file not found.');
  const content = path === 'index.html' && searchParams.get('watch') === '1'
    ? `${file.content}\n<script defer src="${recorderPath}"></script>` : file.content;
  send(res, 200, content, contentTypes.get(extname(file.path).toLowerCase()) ?? 'text/plain; charset=utf-8', {
    'Content-Security-Policy': `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors ${origin}; sandbox allow-scripts allow-same-origin allow-forms; base-uri 'none'; form-action 'none'; worker-src 'none'`,
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  });
}));

function listen(server, serverPort) {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(serverPort, hostname, done);
  });
}

try {
  await listen(preview, previewPort);
  await listen(workspace, port);
  console.log(`Local workspace: ${origin}`);
} catch (error) {
  preview.close();
  console.error(error.message);
  process.exitCode = 1;
}
