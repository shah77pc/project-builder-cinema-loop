import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_CALLS_PER_ROUND = 4;
const MAX_ARGUMENT_BYTES = 2_000_000;
const MAX_RESULT_BYTES = 250_000;

function checkArguments(args) {
  if (typeof args !== 'string' || Buffer.byteLength(args) > MAX_ARGUMENT_BYTES) {
    throw new Error('Endpoint tool arguments are missing or too large');
  }
}

function textFromResponse(response) {
  return (response?.output ?? []).filter(item => item.type === 'message')
    .flatMap(item => item.content ?? []).filter(item => item.type === 'output_text')
    .map(item => item.text).join('');
}

export async function infer(entry, request, {
  timeout = 60_000, onOutputStarted, onToolCall, maxToolRounds = 2, signal,
} = {}) {
  signal?.throwIfAborted();
  if (onToolCall && (!Number.isInteger(maxToolRounds) || maxToolRounds < 1 || maxToolRounds > 8)) {
    throw new Error('Set a tool round limit from 1 to 8');
  }
  const { connectResponses } = await import(pathToFileURL(join(dirname(resolve(entry)), 'ultraagent-endpoint.mjs')));
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const socket = connectResponses(randomUUID());
    const allowedTools = new Set((request.tools ?? []).filter(tool => tool.type === 'function').map(tool => tool.name));
    const callLimit = request.parallel_tool_calls === false ? 1 : MAX_CALLS_PER_ROUND;
    const pending = new Map(), calls = new Map(), completedResponses = new Set();
    let answer = '', settled = false, continuing = false, rounds = 0;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (socket.readyState === 0) socket.terminate();
      else socket.close();
      if (error) reject(error); else accept(answer);
    }
    const abort = () => finish(signal.reason);

    function send(payload) {
      socket.send(JSON.stringify(payload), error => { if (error) finish(error); });
    }

    function recordCall({ name, call_id, arguments: providedArgs }) {
      if (typeof call_id !== 'string' || !call_id || typeof name !== 'string' || !name) {
        throw new Error('Endpoint returned an incomplete tool call');
      }
      const args = providedArgs ?? calls.get(call_id)?.arguments;
      checkArguments(args);
      if (!calls.has(call_id) && calls.size >= callLimit) {
        throw new Error('Endpoint returned too many tools in one round');
      }
      calls.set(call_id, { name, call_id, arguments: args });
    }

    function trackCall(event) {
      const { item, item_id } = event;
      switch (event.type) {
        case 'response.output_item.added':
          if (item?.type !== 'function_call' || pending.has(item.id)) break;
          if (pending.size >= callLimit) throw new Error('Endpoint opened too many tool calls');
          checkArguments(item.arguments ?? '');
          pending.set(item.id, { name: item.name, call_id: item.call_id, args: item.arguments ?? '',
            bytes: Buffer.byteLength(item.arguments ?? '') });
          break;
        case 'response.function_call_arguments.delta': {
          const call = pending.get(item_id);
          if (!call || typeof event.delta !== 'string') break;
          call.bytes += Buffer.byteLength(event.delta);
          if (call.bytes > MAX_ARGUMENT_BYTES) throw new Error('Endpoint tool arguments exceeded the size limit');
          call.args += event.delta;
          break;
        }
        case 'response.function_call_arguments.done': {
          const call = pending.get(item_id);
          if (call) recordCall({ ...call, arguments: event.arguments ?? call.args });
          break;
        }
        case 'response.output_item.done':
          if (item?.type === 'function_call') {
            recordCall({ ...item, arguments: item.arguments ?? pending.get(item.id)?.args });
          }
          break;
      }
    }

    async function dispatch(call) {
      let output;
      try {
        if (!allowedTools.has(call.name)) throw new Error('This tool is unavailable');
        const result = await onToolCall(call);
        output = JSON.stringify(result ?? null);
        if (Buffer.byteLength(output) > MAX_RESULT_BYTES) throw new Error('Tool result exceeded the response limit');
      } catch (error) {
        output = JSON.stringify({ error: String(error?.message ?? 'The tool failed').slice(0, 1000) });
      }
      return { type: 'function_call_output', call_id: call.call_id, output };
    }

    async function complete(response) {
      const id = response?.id;
      if (id && completedResponses.has(id)) return;
      if (id) completedResponses.add(id);
      if (onToolCall) {
        for (const item of response?.output ?? []) {
          if (item.type === 'function_call') recordCall(item);
        }
        if ([...pending.values()].some(call => !calls.has(call.call_id))) {
          throw new Error('Endpoint did not complete all tool arguments');
        }
      }
      if (!calls.size) {
        const completeText = answer || textFromResponse(response);
        if (!answer && completeText) onOutputStarted?.();
        answer = completeText;
        finish();
        return;
      }
      if (rounds >= maxToolRounds) throw new Error('Endpoint exceeded the tool round limit');
      if (typeof id !== 'string' || !id) throw new Error('Endpoint did not return a continuation ID');
      continuing = true;
      const input = await Promise.all([...calls.values()].map(dispatch));
      if (settled) return;
      rounds += 1;
      answer = '';
      pending.clear();
      calls.clear();
      continuing = false;
      send({ ...request, input, previous_response_id: id, tool_choice: rounds < maxToolRounds ? 'auto' : 'none' });
    }

    const timer = setTimeout(() => finish(new Error('Endpoint timeout')), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    socket.once('open', () => {
      if (!settled) send(request);
    });
    socket.once('error', error => finish(error));
    socket.once('close', code => finish(new Error(`Endpoint closed before completion (${code})`)));
    socket.on('message', data => {
      if (settled) return;
      try {
        const event = JSON.parse(data.toString());
        if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
          finish(new Error(`Endpoint returned ${event.error?.code ?? event.type}`));
        } else if (!continuing) {
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
            if (!answer && event.delta && !calls.size && !pending.size) onOutputStarted?.();
            answer += event.delta;
          }
          if (onToolCall) trackCall(event);
          if (event.type === 'response.completed') void complete(event.response).catch(finish);
        }
      } catch (error) { finish(error); }
    });
  });
}
