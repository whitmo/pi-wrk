import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import YAML from 'yaml';
import { integrateSwarm, cleanupSwarmWorkspaces } from './workspaces.mjs';
import { formatFocus, normalizeFocus } from './focus.mjs';

const CAP = 1024 * 1024;
const abortError = () => new Error('job cancelled');
const assignmentExample = '["Assess security", "Assess maintainability"]';

function assignmentError(proposal) {
  let assignments;
  try { assignments = JSON.parse(proposal); } catch { return 'malformed JSON'; }
  if (!Array.isArray(assignments) || assignments.length !== 2) return 'expected exactly two items';
  if (assignments.some(item => typeof item !== 'string')) return 'items must be strings, not objects or other values';
  if (assignments.some(item => !item.trim())) return 'items must be nonempty, nonblank strings';
  return null;
}

function childFailure(child, result) {
  const detail = result.error || result.summary || '';
  const bounded = typeof detail === 'string' ? detail.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  return `${String(child.id).slice(0, 80)} (${result.status})${bounded ? `: ${bounded}` : ''}`;
}

function processRun(command, args, { cwd, signal, emit = () => {}, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let output = '';
    let line = '';
    const decoder = new StringDecoder('utf8');
    const stream = { settled: false, assistant: null, toolStarted: false, malformed: false };
    const consume = text => {
      line += text;
      let end;
      while ((end = line.indexOf('\n')) !== -1) {
        const record = line.slice(0, end).replace(/\r$/, '');
        line = line.slice(end + 1);
        if (!record.trim()) continue;
        try {
          const event = JSON.parse(record);
          if (event.type === 'tool_execution_start') stream.toolStarted = true;
          if (event.type === 'message_end' && event.message?.role === 'assistant') stream.assistant = event.message;
          if (event.type === 'agent_settled') stream.settled = true;
        } catch { stream.malformed = true; }
      }
    };
    let aborting = false;
    let timer;
    const terminate = (force = false) => {
      if (!child.pid) return;
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, force ? 'SIGKILL' : 'SIGTERM'); }
      catch (error) { if (error.code !== 'ESRCH') reject(error); }
    };
    const onAbort = () => {
      aborting = true;
      terminate();
      timer = setTimeout(() => {
        terminate(true);
        // Escaped descendants can retain pipes. Do not wait forever or claim
        // they stopped: the worker records an uncertain, blocking outcome.
        child.stdout.destroy(); child.stderr.destroy();
        signal?.removeEventListener('abort', onAbort);
        reject(abortError());
      }, 1000);
      timer.unref();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => {
      consume(decoder.write(chunk));
      const text = chunk.toString();
      output = (output + text).slice(-CAP);
      emit(text);
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      output = (output + text).slice(-CAP);
      emit(text);
    });
    child.once('error', error => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); error.uncertain = stream.toolStarted; reject(error); });
    child.once('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      consume(decoder.end());
      if (line.trim()) stream.malformed = true;
      if (aborting || signal?.aborted) { terminate(true); reject(abortError()); }
      else resolve({ code, signal: sig, output, stream });
    });
  });
}

function completed(result) {
  const stream = result.stream ?? (() => {
    // Injected invokers in tests may still return a complete JSONL string.
    const state = { settled: false, assistant: null, toolStarted: false, malformed: false };
    for (const line of result.output.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === 'tool_execution_start') state.toolStarted = true;
        if (event.type === 'message_end' && event.message?.role === 'assistant') state.assistant = event.message;
        if (event.type === 'agent_settled') state.settled = true;
      } catch { state.malformed = true; }
    }
    return state;
  })();
  if (result.code !== 0) {
    const error = new Error(`process exited ${result.code ?? result.signal}: ${result.output.slice(-2000)}`);
    error.uncertain = true;
    throw error;
  }
  if (stream.malformed || !stream.settled || !stream.assistant) {
    const error = new Error('Pi did not report an unambiguous agent_settled assistant result');
    error.uncertain = true;
    throw error;
  }
  if (stream.assistant.stopReason !== 'stop') {
    const error = new Error(stream.assistant.errorMessage || `Pi stopped: ${stream.assistant.stopReason}`);
    error.retryable = stream.assistant.stopReason === 'error' && !stream.toolStarted;
    error.uncertain = stream.toolStarted;
    throw error;
  }
  return stream.assistant.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') || '';
}

function installedDefinitions(cwd) {
  const definitions = {};
  for (const dir of [join(homedir(), '.pi/agent/agents'),
    ...(process.env.PI_CODING_AGENT_DIR ? [join(process.env.PI_CODING_AGENT_DIR, 'agents')] : []),
    join(cwd, '.pi/agents')]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter(n => n.endsWith('.md'))) {
      const source = readFileSync(join(dir, name), 'utf8');
      const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
      if (!match) continue;
      const data = YAML.parse(match[1]);
      const agentName = typeof data?.name === 'string' ? data.name : name.slice(0, -3);
      if (agentName) definitions[agentName] = { ...data, prompt: match[2] };
    }
  }
  return definitions;
}

function installedModels(piCommand) {
  const result = spawnSync(piCommand, ['--offline', '--list-models'], { encoding: 'utf8', timeout: 10000 });
  if (result.error || result.status !== 0) throw new Error(`cannot list Pi models: ${result.error?.message || result.stderr}`);
  return result.stdout.split('\n').slice(1).map(line => line.trim().split(/\s+/).slice(0, 2).join('/'));
}

export function createRunners({ piCommand = 'pi', definitions, availableModels, invoke = processRun, todoAdapter } = {}) {
  async function agent(job, context, extra = {}) {
    const options = { ...job.request.options, ...extra };
    const selected = options.name ? (definitions ?? installedDefinitions(job.cwd))[options.name] : null;
    if (options.name && !selected) throw new Error(`unknown agent: ${options.name}`);
    const model = options.model ?? selected?.model ?? options.defaultModel;
    const models = model ? (availableModels ?? installedModels(piCommand)) : availableModels;
    if (model && !models.includes(model)) throw new Error(`unknown model: ${model}; use a provider/model from pi --offline --list-models`);
    const args = ['--mode', 'json', '--no-extensions', '--no-session', '--offline'];
    const focus = normalizeFocus(job.focus);
    const env = context.storeDir ? { ...process.env, PI_WRK_STORE: context.storeDir, PI_WRK_JOB_ID: job.id, ...(job.name ? { PI_WRK_JOB_NAME: job.name } : {}) } : undefined;
    if (focus?.mode === 'active') {
      const { prepareFocusActivation } = await import('./focus-runtime.mjs');
      await prepareFocusActivation(focus);
      if (!env) throw new Error('pi-focus activation requires a persisted worker job');
      args.push('--extension', fileURLToPath(new URL('../extensions/runner-focus.ts', import.meta.url)));
    }
    if (focus) args.push('--append-system-prompt', formatFocus(focus));
    if (env) args.push('--extension', fileURLToPath(new URL('../extensions/runner-messages.ts', import.meta.url)),
      '--append-system-prompt', 'Use wrk_message for concise questions, blockers, guidance or results for the submitting session. A stored message does not imply a reply.');
    const tools = options.tools ?? selected?.tools;
    if (tools) {
      const enabled = Array.isArray(tools) ? [...tools] : tools.split(',').map(name => name.trim());
      if (env && !enabled.includes('wrk_message')) enabled.push('wrk_message');
      args.push('--tools', enabled.join(','));
    }
    if (selected?.prompt) args.push('--system-prompt', selected.prompt);
    if (options.systemInstruction) args.push('--append-system-prompt', options.systemInstruction);
    args.push('--', job.request.prompt);
    const candidates = [model ?? null, ...(Array.isArray(options.scopedModels) ? options.scopedModels : [])]
      .filter((candidate, index, all) => (candidate === null || typeof candidate === 'string' && candidate && (!models || models.includes(candidate))) && all.indexOf(candidate) === index)
      .slice(0, 3);
    const attempted = [];
    for (const candidate of candidates) {
      if (context.signal?.aborted) throw abortError();
      attempted.push(candidate ?? '(default)');
      context.emit?.(`Model attempt: ${attempted.at(-1)}\n`);
      const runArgs = candidate ? [...args.slice(0, -2), '--model', candidate, ...args.slice(-2)] : args;
      try {
        const summary = completed(await invoke(piCommand, runArgs, { cwd: job.cwd, signal: context.signal, emit: context.emit, env }));
        if (context.signal?.aborted) throw abortError();
        return { summary, output: summary, attemptedModels: attempted };
      } catch (error) {
        if (!error.retryable || attempted.length === candidates.length || context.signal?.aborted) {
          error.message += ` (attempted models: ${attempted.join(', ')})`;
          throw error;
        }
      }
    }
  }
  async function ask(job, context, instruction) {
    return (await agent({ ...job, request: { runner: 'agent', prompt: `${instruction}\n\nTask:\n${job.request.prompt}`, options: {} } }, context, { model: job.request.options?.model, tools: 'read,grep,find,ls' })).summary;
  }
  async function group(job, context, kind) {
    const council = kind === 'council';
    const instruction = `Return ONLY a JSON array of exactly two nonempty JSON STRING items (no objects or markdown), e.g. ${assignmentExample}. ${council ? 'Give two different assessment perspectives.' : 'Give two independent, bounded assignments.'}`;
    let proposal = await ask(job, context, instruction);
    let reason = assignmentError(proposal);
    if (reason) {
      if (context.signal?.aborted) throw abortError();
      proposal = await ask(job, context, `${instruction} Your previous response had an invalid shape: ${reason}. Repeat the original task using only the required JSON string array.`);
      if (context.signal?.aborted) throw abortError();
      reason = assignmentError(proposal);
      if (reason) throw new Error(`invalid ${kind} assignments after one correction: ${reason}`);
    }
    if (context.signal?.aborted) throw abortError();
    const assignments = JSON.parse(proposal);
    const spaces = council ? null : context.createWorkspaces();
    const children = assignments.map((prompt, index) => context.submitChild({ runner: 'agent',
      prompt: council ? `Read-only assessment (${prompt}): ${job.request.prompt}` : prompt,
      options: council ? { tools: 'read,grep,find,ls' } : { systemInstruction: 'Work only in this isolated Git worktree. Commit only your own changes using git -c commit.gpgsign=false commit. Never change the main branch or other worktrees. Report if you made no commits.' },
    }, spaces?.children[index]));
    const results = await Promise.all(children.map(child => context.getChild(child.id)));
    const failures = results.flatMap((result, index) => result.status === 'succeeded' ? [] : [childFailure(children[index], result)]);
    if (failures.length) throw new Error(`${kind} child failed or cancelled: ${failures.join('; ')}${spaces ? `; retained integration ${spaces.integration.branch} at ${spaces.integration.projectRoot}; children ${spaces.children.map(c => `${c.branch} at ${c.projectRoot}`).join(', ')}` : ''}`);
    const report = spaces ? integrateSwarm(spaces) : '';
    const summary = await ask(job, context, `Synthesize these independent ${kind} results. Do not claim unfinished work succeeded.\n${results.map(r => r.summary).join('\n---\n')}\n${report}`);
    if (spaces) {
      const retained = cleanupSwarmWorkspaces(spaces);
      const commits = Number(report.match(/commits: (\d+)/)?.[1] ?? 0);
      const concise = `${commits ? `integration branch ${spaces.integration.branch}` : 'no integration branch (no changes)'}; commits: ${commits}; retained worktrees: ${retained.join(', ') || 'none'}`;
      return { summary: `${summary}\n${concise}` };
    }
    return { summary };
  }
  return {
    agent,
    shell: async (job, context) => {
      const command = job.request.options?.command;
      if (typeof command !== 'string' || !command.trim()) throw new Error('shell requires explicit sh:{command: ...}');
      const result = await invoke('/bin/sh', ['-c', command], { cwd: job.cwd, signal: context.signal, emit: context.emit });
      if (result.code !== 0) throw new Error(`shell exited ${result.code ?? result.signal}: ${result.output.slice(-2000)}`);
      return { summary: `shell exited 0`, output: result.output };
    },
    router: async (job, context) => {
      const selected = (await ask(job, context, 'Select exactly one route from agent, council, swarm. Output ONLY a JSON string such as "agent". Never select shell or todo.')).trim();
      let route;
      try { route = JSON.parse(selected); } catch { throw new Error('invalid route'); }
      if (!['agent', 'council', 'swarm'].includes(route)) throw new Error('invalid route');
      const child = context.submitChild({ runner: route, prompt: job.request.prompt, options: job.request.options });
      const result = await context.getChild(child.id);
      if (result.status !== 'succeeded') throw new Error(`routed child ${childFailure(child, result)}`);
      return { summary: result.summary };
    },
    council: (job, context) => group(job, context, 'council'),
    swarm: (job, context) => group(job, context, 'swarm'),
    todo: async (job, context) => {
      if (!todoAdapter) throw new Error('todo provider unavailable: shared task adapter not configured');
      return todoAdapter(job, context);
    },
  };
}
