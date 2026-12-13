import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
const allowed = new Set(['text', 'click', 'type', 'has', 'visibleCount', 'style']);
const policy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data:', 'font-src data:', 'media-src data:', "connect-src 'none'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "worker-src 'none'",
  'sandbox allow-scripts allow-same-origin allow-forms',
].join('; ');

async function installedBrowser() {
  const installRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const executables = [process.env.RODV7_BROWSER, ...installRoots.flatMap(root => [
    join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Microsoft/Edge/Application/msedge.exe'),
  ])].filter(Boolean);
  for (const executable of executables) {
    try { await access(executable); return executable; }
    catch { /* Try the next installed browser. */ }
  }
  throw new Error('Chrome or Edge was not found.');
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('Browser connection timed out')); }, 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Browser connection failed')); }, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const handlers = new Set();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const call = pending.get(message.id);
    if (!call) {
      for (const handler of handlers) handler(message);
      return;
    }
    clearTimeout(call.timer);
    pending.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message));
    else call.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error('Browser connection closed'));
    }
    pending.clear();
  });
  return {
    handlers,
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Browser connection is unavailable')); return; }
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out`));
        }, 5000);
        pending.set(id, { timer, resolve, reject });
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
  };
}

async function openBrowser(profile, proxyOrigin) {
  const executable = await installedBrowser();
  const processHandle = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--do-not-de-elevate',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    ...(proxyOrigin ? [`--proxy-server=${proxyOrigin}`, '--proxy-bypass-list=<-loopback>',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] : ['--no-proxy-server']),
    '--dns-prefetch-disable',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let startupLog = '';
  processHandle.stderr.setEncoding('utf8');
  processHandle.stderr.on('data', chunk => { startupLog = (startupLog + chunk).slice(-1600); });
  let launchError;
  processHandle.on('error', error => { launchError = error; });
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (launchError) throw launchError;
      if (processHandle.exitCode) throw new Error(`Browser exited during startup (${processHandle.exitCode}): ${startupLog.trim()}`);
      try {
        const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
        if (/^\d+$/.test(port) && path?.startsWith('/devtools/browser/')) {
          return { processHandle, browser: await connect(`ws://${host}:${port}${path}`) };
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
      }
      await delay(60);
    }
    throw new Error('Browser startup timed out');
  } catch (error) {
    if (processHandle.pid) processHandle.kill();
    throw error;
  }
}

function inputError(record) {
  if (typeof record?.html !== 'string' || Buffer.byteLength(record.html, 'utf8') > 128 * 1024 ||
      !/^\s*<!doctype\s+html\s*>\s*<html(?:\s[^>]*)?>[\s\S]*<\/html\s*>\s*$/i.test(record.html)) {
    return 'Expected a complete HTML document without text around it.';
  }
  if (!Array.isArray(record.checks) || !record.checks.length || record.checks.length > 40) {
    return 'Expected 1–40 browser checks.';
  }
  for (const check of record.checks) {
    if (!allowed.has(check?.action) || typeof check.selector !== 'string' || !check.selector || check.selector.length > 240 ||
        (check.action === 'text' && typeof check.text !== 'string') ||
        (check.action === 'type' && typeof check.value !== 'string') ||
        (check.action === 'visibleCount' && (!Number.isInteger(check.count) || check.count < 0)) ||
        (check.action === 'style' && (typeof check.property !== 'string' || typeof check.value !== 'string'))) {
      return 'Unknown or malformed browser check.';
    }
  }
  return null;
}

function checkExpression(check) {
  return String.raw`(() => {
    const check = ${JSON.stringify(check)};
    const {action, selector} = check;
    if (action === 'visibleCount') {
      const actual = [...document.querySelectorAll(selector)].filter(element =>
        element.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})).length;
      return {passed: actual === check.count, actual};
    }
    const element = document.querySelector(selector);
    if (!element) return {passed: false, error: 'Element not found'};
    if (action === 'has') return {passed: true};
    if (action === 'text') {
      const norm = value => value.replace(/\s+/g, ' ').trim();
      const actual = norm(element.textContent);
      return {passed: actual === norm(check.text), actual: actual.slice(0, 500)};
    }
    if (action === 'style') {
      const actual = getComputedStyle(element).getPropertyValue(check.property).trim();
      const scratch = document.createElement('span').style;
      scratch.setProperty(check.property, check.value);
      return {passed: actual === check.value.trim() || actual === scratch.getPropertyValue(check.property).trim(), actual};
    }
    if (action === 'click') {
      if (typeof element.click !== 'function' || element.matches(':disabled')) return {passed: false, error: 'Control cannot be clicked'};
      element.click();
      return {passed: true};
    }
    if (!('value' in element) || element.matches(':disabled, [readonly]')) return {passed: false, error: 'Control cannot be typed into'};
    element.focus();
    element.value = check.value;
    element.dispatchEvent(new InputEvent('input', {bubbles: true, data: check.value, inputType: 'insertText'}));
    element.dispatchEvent(new Event('change', {bubbles: true}));
    return {passed: true};
  })()`;
}

async function checkCase(browser, record, url) {
  const checks = [{ action: 'document', passed: true }];
  let browserContextId, sessionId, onRequest;
  try {
    ({ browserContextId } = await browser.send('Target.createBrowserContext'));
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
    ({ sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true }));
    const send = (method, params) => browser.send(method, params, sessionId);
    let loadedRequest = false;
    onRequest = event => {
      if (event.sessionId !== sessionId || event.method !== 'Fetch.requestPaused') return;
      const { requestId, request, resourceType } = event.params;
      const initial = !loadedRequest && request.url === url && resourceType === 'Document';
      loadedRequest ||= initial;
      const dataAsset = request.url.startsWith('data:') && ['Image', 'Font', 'Media'].includes(resourceType);
      const handling = initial || dataAsset ? send('Fetch.continueRequest', { requestId })
        : send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      void handling.catch(() => { /* Session may already be closed. */ });
    };
    browser.handlers.add(onRequest);
    await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    const { frameId, errorText } = await send('Page.navigate', { url });
    if (errorText) throw new Error(errorText);
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'rodv7-browser-checks' });
    const evaluate = async expression => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression, contextId: executionContextId, returnByValue: true, timeout: 1200,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      return result.value;
    };
    const timeoutAt = Date.now() + 2500;
    while (!(await evaluate("document.readyState === 'complete'"))) {
      if (Date.now() >= timeoutAt) throw new Error('Document did not finish loading');
      await delay(30);
    }
    if ((await evaluate('location.href')) !== url) throw new Error('Unexpected page navigation');
    for (const { action, selector, ...values } of record.checks) {
      try {
        checks.push({ action, selector, ...await evaluate(checkExpression({ action, selector, ...values })) });
        if (action === 'click' || action === 'type') await delay(25);
      } catch (error) {
        checks.push({ action, selector, passed: false, error: error.message });
        break;
      }
    }
    if ((await evaluate('location.href')) !== url) throw new Error('Unexpected page navigation');
  } catch (error) {
    checks.push({ action: 'browser', passed: false, error: error.message });
  } finally {
    if (onRequest) browser.handlers.delete(onRequest);
    if (browserContextId) await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
  return { id: record.id, passed: checks.length === record.checks.length + 1 && checks.every(check => check.passed), checks };
}

export async function withVerificationBrowser(task, { proxyOrigin } = {}) {
  const tempRoot = await realpath(tmpdir());
  const profile = await mkdtemp(join(tempRoot, 'rodv7-browser-'));
  let browser, processHandle;
  try {
    ({ browser, processHandle } = await openBrowser(profile, proxyOrigin));
    return await task(browser);
  } finally {
    if (browser) await browser.send('Browser.close').catch(() => {});
    if (browser) browser.close();
    if (processHandle && processHandle.exitCode === null) {
      await Promise.race([once(processHandle, 'exit'), delay(1500)]);
      if (processHandle.exitCode === null) processHandle.kill();
    }
    const resolved = await realpath(profile).catch(() => null);
    if (resolved && /^rodv7-browser-[a-z\d]+$/i.test(relative(tempRoot, resolved))) {
      await rm(resolved, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const records = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(records)) throw new TypeError('Expected an array of browser verification cases.');
  const errors = records.map(inputError);
  const failure = (record, error) => ({ id: record?.id, passed: false, checks: [{ action: 'document', passed: false, error }] });
  if (errors.every(Boolean)) {
    console.log(JSON.stringify(records.map((record, index) => failure(record, errors[index]))));
    return;
  }
  const pages = new Map();
  const server = createServer((request, response) => {
    const html = request.method === 'GET' && request.headers.host === `${host}:${server.address().port}` && pages.get(request.url);
    if (typeof html !== 'string') { response.writeHead(404).end(); return; }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    }).end(html);
  });
  try {
    server.listen(0, host);
    await once(server, 'listening');
    const origin = `http://${host}:${server.address().port}`;
    const results = await withVerificationBrowser(async browser => {
      const checked = [];
      for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        if (errors[index]) { checked.push(failure(record, errors[index])); continue; }
        const path = `/${randomUUID()}`;
        pages.set(path, record.html);
        checked.push(await checkCase(browser, record, origin + path));
        pages.delete(path);
      }
      return checked;
    });
    console.log(JSON.stringify(results));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
