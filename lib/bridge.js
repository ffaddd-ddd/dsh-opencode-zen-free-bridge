/**
 * Local bridge for the OpenCode Zen free tier (2026-12-22).
 *
 * The official `opencode` CLI (a Bun-compiled binary) is accepted by the Zen
 * gateway's free-tier client gate, while Node/Electron `fetch` requests get
 * HTTP 429 `FreeUsageLimitError`. This module drives a private local
 * `opencode serve` child process through its HTTP API and exposes it to DSH
 * as a normal LLM adapter.
 *
 * OpenCode's own tools are never executed: the bridge creates each remote
 * session with the `ask` permission rule and rejects every permission request.
 * DSH tools are offered to the model through a markdown fenced `dsh-call`
 * protocol rendered into the prompt; the bridge parses those blocks out of
 * the reply and emits real DSH `tool-call` stream chunks, so the outer DSH
 * harness executes the tools with its own permissions and sandbox.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Locate the official OpenCode CLI binary. */
export function findOpencodeBinary() {
    const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
    const candidates = [];
    if (process.env.OPENCODE_ZEN_BRIDGE_BIN)
        candidates.push(process.env.OPENCODE_ZEN_BRIDGE_BIN);
    // DSH-local copy installed for this bridge.
    candidates.push(join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'tools', 'opencode-cli', exe));
    // Anything on PATH.
    for (const dir of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
        if (dir)
            candidates.push(join(dir, exe));
    }
    for (const candidate of candidates) {
        try {
            if (existsSync(candidate))
                return candidate;
        }
        catch {
            // keep looking
        }
    }
    return undefined;
}

const sleep = (ms) => new Promise(resolve => { setTimeout(resolve, ms); });

/**
 * Owns one private `opencode serve` child process with isolated data/config
 * directories so the bridge never touches the user's own OpenCode state.
 */
export class OpencodeBridgeServer {
    constructor({ binary, baseDir, logger, getModels }) {
        this.binary = binary;
        this.baseDir = baseDir;
        this.logger = logger;
        this.getModels = getModels;
        this._starting = undefined;
        this._child = undefined;
        this.baseUrl = undefined;
        this.password = undefined;
        this._stopped = false;
    }

    async ensureStarted() {
        if (this._stopped)
            throw new Error('OpenCode bridge server has been stopped');
        if (this._starting === undefined)
            this._starting = this._start();
        return this._starting;
    }

    async _start() {
        const dirs = ['xdg-data', 'xdg-config', 'xdg-cache', 'xdg-state', 'home', 'tmp', 'work'];
        for (const name of dirs)
            await mkdir(join(this.baseDir, name), { recursive: true });
        // OpenCode's own catalogue declares the free tier at 200K context, while
        // DSH trusts the plugin's measured limits (e.g. 1M for
        // deepseek-v4.1-flash-free). Without aligning OpenCode's model limits,
        // a large DSH transcript (~2MB of text) trips OpenCode's auto-compaction
        // and the model silently loses earlier conversation context. Write a
        // private config that matches DSH's model limits and disables OpenCode's
        // own compaction so the full prompt reaches the model intact.
        const models = typeof this.getModels === 'function' ? (this.getModels() ?? []) : [];
        const modelOverrides = {};
        for (const model of models) {
            if (model === null || typeof model !== 'object' || typeof model.id !== 'string')
                continue;
            const context = Number.isFinite(model.contextWindow) && model.contextWindow > 0
                ? Math.floor(model.contextWindow)
                : 1_048_576;
            const output = Number.isFinite(model.maxTokens) && model.maxTokens > 0
                ? Math.min(Math.floor(model.maxTokens), context)
                : 32_768;
            modelOverrides[model.id] = { limit: { context, input: context, output } };
        }
        const configDir = join(this.baseDir, 'xdg-config', 'opencode');
        await mkdir(configDir, { recursive: true });
        const opencodeConfig = {
            $schema: 'https://opencode.ai/config.json',
            compaction: { auto: false },
            ...(Object.keys(modelOverrides).length > 0
                ? { providers: { opencode: { models: modelOverrides } } }
                : {}),
        };
        await writeFile(join(configDir, 'opencode.jsonc'), JSON.stringify(opencodeConfig, null, 2), 'utf8');
        const env = { ...process.env };
        delete env.BUN_BE_BUN;
        delete env.ELECTRON_RUN_AS_NODE;
        env.XDG_DATA_HOME = join(this.baseDir, 'xdg-data');
        env.XDG_CONFIG_HOME = join(this.baseDir, 'xdg-config');
        env.XDG_CACHE_HOME = join(this.baseDir, 'xdg-cache');
        env.XDG_STATE_HOME = join(this.baseDir, 'xdg-state');
        env.USERPROFILE = join(this.baseDir, 'home');
        env.HOME = join(this.baseDir, 'home');
        env.TEMP = join(this.baseDir, 'tmp');
        env.TMP = join(this.baseDir, 'tmp');
        const child = spawn(this.binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
            cwd: join(this.baseDir, 'work'),
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        this._child = child;
        let stdoutBuf = '';
        let stderrBuf = '';
        const parse = (chunk) => {
            stdoutBuf += chunk.toString('utf8');
            const url = /server listening on (http:\/\/\S+)/.exec(stdoutBuf);
            const pass = /server password (\S+)/.exec(stdoutBuf);
            if (url && pass && this.baseUrl === undefined) {
                this.baseUrl = url[1];
                this.password = pass[1];
            }
        };
        child.stdout.on('data', parse);
        child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });
        let exited = false;
        child.once('exit', (code, signal) => {
            exited = true;
            if (this._child === child)
                this._child = undefined;
        });
        const deadline = Date.now() + 40_000;
        while (this.baseUrl === undefined) {
            if (exited)
                throw new Error(`opencode serve exited before becoming ready (${stderrBuf.slice(-400) || 'no output'})`);
            if (this._stopped)
                throw new Error('OpenCode bridge server has been stopped');
            if (Date.now() > deadline) {
                try { child.kill(); } catch { /* ignore */ }
                throw new Error(`opencode serve did not become ready within 40s (${stderrBuf.slice(-400) || 'no output'})`);
            }
            await sleep(100);
        }
        this.logger?.info?.(`[opencode-zen-free-provider] bridge server ready at ${this.baseUrl} (pid ${child.pid})`);
        return this;
    }

    headers(extra = {}) {
        return {
            authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`,
            ...extra,
        };
    }

    /** Perform one local API request; non-2xx responses throw an error carrying `status` and `body`. */
    async request(method, path, { body, signal } = {}) {
        await this.ensureStarted();
        const headers = this.headers(body === undefined ? {} : { 'content-type': 'application/json' });
        let response;
        try {
            response = await fetch(this.baseUrl + path, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal,
            });
        }
        catch (error) {
            if (signal?.aborted)
                throw error;
            throw new Error(`OpenCode bridge request failed: ${error?.message ?? String(error)}`);
        }
        const text = await response.text();
        let parsed;
        if (text.length > 0) {
            try { parsed = JSON.parse(text); }
            catch { parsed = text; }
        }
        if (!response.ok) {
            const failure = new Error(`OpenCode bridge ${method} ${path} failed with HTTP ${response.status}: ${typeof parsed === 'string' ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300)}`);
            failure.status = response.status;
            failure.body = parsed;
            throw failure;
        }
        return parsed;
    }

    dispose() {
        this._stopped = true;
        const child = this._child;
        this._child = undefined;
        if (child !== undefined) {
            try { child.kill(); }
            catch { /* ignore */ }
        }
    }
}

function textOfBlocks(blocks) {
    if (!Array.isArray(blocks))
        return typeof blocks === 'string' ? blocks : '';
    return blocks.map((block) => {
        if (block === null || typeof block !== 'object')
            return '';
        switch (block.type) {
            case 'text': return block.text ?? '';
            case 'reasoning': return ''; // replayed thinking is not re-sent as transcript text
            case 'tool-call': {
                let args = block.arguments;
                try { args = JSON.parse(block.arguments); }
                catch { /* keep raw arguments */ }
                return `\`\`\`dsh-call\n${JSON.stringify({ name: block.name ?? '', arguments: args ?? {} })}\n\`\`\``;
            }
            case 'tool-result': return `[tool result] ${typeof block.content === 'string' ? block.content : textOfBlocks(block.content)}`;
            case 'image': return '[image attachment omitted]';
            default: return '';
        }
    }).filter(Boolean).join('\n');
}

/** Render DSH GenerateOptions into one self-contained prompt for a fresh OpenCode session. */
export function buildBridgePrompt(options, limits = {}) {
    const systemParts = [];
    if (typeof options.system === 'string' && options.system.trim().length > 0)
        systemParts.push(options.system);
    const lines = [];
    for (const message of options.messages ?? []) {
        const text = textOfBlocks(message.content);
        if (message.role === 'system') {
            if (text.trim().length > 0)
                systemParts.push(text);
            continue;
        }
        if (message.role === 'developer') {
            if (text.trim().length > 0)
                lines.push(`[Harness developer note]\n${text}`);
            continue;
        }
        if (message.role === 'user') {
            lines.push(`[User]\n${text}`);
            continue;
        }
        if (message.role === 'assistant') {
            if (text.trim().length > 0)
                lines.push(`[Assistant]\n${text}`);
            continue;
        }
        if (message.role === 'tool') {
            lines.push(`[Tool result${message.toolCallId ? ` ${message.toolCallId}` : ''}${message.isError ? ' (error)' : ''}]\n${text}`);
            continue;
        }
    }
    const tools = Array.isArray(options.tools) ? options.tools.filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string') : [];
    const headParts = [];
    headParts.push('You are running as the LLM backend for another agent harness (DSH). The DSH system prompt and the entire conversation transcript are supplied below as plain text.');
    if (tools.length > 0) {
        const fence = '```';
        headParts.push([
            'TOOL PROTOCOL (important):',
            '- The DSH tools listed below are available to you. Use them whenever the task needs real actions, files, commands or external lookups.',
            '- Do NOT call this OpenCode session\'s own built-in tools (bash, read, edit, shell, etc.). They are disabled and every attempt is rejected.',
            `- To call a DSH tool, emit a markdown fenced code block whose info string is exactly dsh-call (opening line ${fence}dsh-call, closing line ${fence}) containing one JSON object in this shape:`,
            `${fence}dsh-call`,
            '{"name":"<tool name>","arguments":{...valid JSON object matching the tool schema...}}',
            fence,
            '- You may emit several dsh-call code blocks in one reply. Any short text for the user goes outside the blocks.',
            '- Never use XML tags or any other tool-call markup: the surrounding OpenCode runtime would misread them as an unknown OpenCode tool call. Only fenced dsh-call blocks are parsed by the outer harness.',
            '- After emitting tool call blocks, stop and wait. Do not invent tool results; the outer harness executes the tools and sends back [Tool result ...] messages in the next turn.',
            '- If no tool is needed, reply normally in plain text.',
        ].join('\n'));
        headParts.push(`<dsh_tools>\n${tools.map(tool => JSON.stringify({ name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? {} })).join('\n')}\n</dsh_tools>`);
    }
    else {
        headParts.push('IMPORTANT: No DSH tools are available for this request. Never invoke any tool or shell command. Reply in plain text only.');
    }
    headParts.push('Write only the next assistant reply. Do not prefix it with "[Assistant]" and do not continue the user\'s turn.');
    if (systemParts.length > 0)
        headParts.push(`<dsh_system_prompt>\n${systemParts.join('\n\n')}\n</dsh_system_prompt>`);
    const tail = tools.length > 0
        ? 'Now write the next [Assistant] reply (plain text; use a fenced dsh-call code block if tools are needed):'
        : 'Now write the next [Assistant] reply (plain text only):';
    const assemble = (selected) => {
        const parts = [...headParts];
        if (selected.length > 0)
            parts.push(`<dsh_transcript>\n${selected.join('\n\n')}\n</dsh_transcript>`);
        parts.push(tail);
        return parts.join('\n\n');
    };
    const maxChars = limits.maxChars;
    if (!(typeof maxChars === 'number' && maxChars > 0))
        return assemble(lines);
    const prompt = assemble(lines);
    if (prompt.length <= maxChars)
        return prompt;
    // The live upstream gateway enforces the model's published context limit
    // (e.g. 200K tokens for deepseek-v4.1-flash-free), and DSH has no automatic
    // compaction mounted here. Keep the most recent transcript entries that fit
    // the bridge's character budget and state how many older entries were cut.
    const note = (count) => `[Earlier conversation truncated by the bridge to fit the model context window: ${count} earlier message(s) omitted. Recent messages follow.]`;
    const selected = [...lines];
    let dropped = 0;
    while (selected.length > 1) {
        const candidate = dropped === 0 ? selected : [note(dropped), ...selected];
        if (assemble(candidate).length <= maxChars)
            return assemble(candidate);
        selected.shift();
        dropped += 1;
    }
    let last = selected.length > 0 ? selected[0] : '';
    const noteLines = dropped > 0 ? [note(dropped)] : [];
    if (last.length > 0 && assemble([...noteLines, last]).length > maxChars) {
        const marker = '\n…[middle of this message truncated by the bridge]…\n';
        const overhead = assemble([...noteLines, last]).length - last.length;
        const keep = Math.max(0, maxChars - overhead - marker.length);
        if (keep <= 0) {
            last = last.slice(0, Math.max(0, maxChars - overhead));
        }
        else {
            const head = Math.min(Math.ceil(keep * 0.35), keep);
            const tailLen = keep - head;
            last = last.slice(0, head) + marker + (tailLen > 0 ? last.slice(last.length - tailLen) : '');
        }
    }
    return assemble(last.length > 0 ? [...noteLines, last] : noteLines);
}

const DSH_FENCE_OPEN = /^\s*(```|~~~)\s*(dsh-call|dsh_call|dsh-tool-call|dsh_tool_call)\s*$/i;
const DSH_FENCE_CLOSE = /^\s*(```|~~~)\s*$/;

/**
 * Pull complete fenced `dsh-call` code blocks out of the accumulated text of
 * one assistant text part, emitting ordinary text around them. Lines are
 * buffered until their newline arrives so a fence opener is never emitted as
 * visible text by mistake.
 * @returns events for the caller to turn into StreamChunks.
 */
export function drainTextState(state, final = false) {
    const events = [];
    const pushText = (text) => { if (text.length > 0) events.push({ kind: 'text', text }); };
    if (state.mode === undefined)
        state.mode = 'text';
    while (true) {
        if (state.mode === 'fence') {
            const nl = state.pending.indexOf('\n');
            if (nl === -1) {
                if (!final)
                    break;
                const rest = state.pending;
                state.pending = '';
                if (rest.length > 0 && DSH_FENCE_CLOSE.test(rest)) {
                    // Closing fence on the final line without a trailing newline.
                    const body = state.fenceBody;
                    const opener = state.fenceOpener;
                    state.mode = 'text'; state.fenceOpener = ''; state.fenceBody = '';
                    let parsed;
                    try { parsed = JSON.parse(body); }
                    catch { parsed = undefined; }
                    if (parsed !== null && typeof parsed === 'object' && typeof parsed.name === 'string' && parsed.name.length > 0) {
                        let args = parsed.arguments;
                        if (typeof args === 'string') {
                            try { args = JSON.parse(args); }
                            catch { args = {}; }
                        }
                        if (args === null || typeof args !== 'object' || Array.isArray(args))
                            args = {};
                        events.push({ kind: 'tool', name: parsed.name, arguments: args });
                    }
                    else {
                        pushText(opener + body + rest);
                    }
                }
                else {
                    // Unclosed fence at end of reply: keep the literal text visible.
                    pushText(state.fenceOpener + state.fenceBody + rest);
                    state.mode = 'text'; state.fenceOpener = ''; state.fenceBody = '';
                }
                break;
            }
            const line = state.pending.slice(0, nl + 1);
            state.pending = state.pending.slice(nl + 1);
            const bare = line.replace(/\r?\n$/, '');
            if (DSH_FENCE_CLOSE.test(bare)) {
                const body = state.fenceBody;
                const opener = state.fenceOpener;
                state.mode = 'text'; state.fenceOpener = ''; state.fenceBody = '';
                let parsed;
                try { parsed = JSON.parse(body); }
                catch { parsed = undefined; }
                if (parsed !== null && typeof parsed === 'object' && typeof parsed.name === 'string' && parsed.name.length > 0) {
                    let args = parsed.arguments;
                    if (typeof args === 'string') {
                        try { args = JSON.parse(args); }
                        catch { args = {}; }
                    }
                    if (args === null || typeof args !== 'object' || Array.isArray(args))
                        args = {};
                    events.push({ kind: 'tool', name: parsed.name, arguments: args });
                }
                else {
                    pushText(opener + body + line);
                }
                continue;
            }
            state.fenceBody += line;
            continue;
        }
        const nl = state.pending.indexOf('\n');
        if (nl === -1) {
            if (!final)
                break;
            const rest = state.pending;
            state.pending = '';
            if (DSH_FENCE_OPEN.test(rest.replace(/\r$/, ''))) {
                // An opening fence with no body yet: keep literal.
                pushText(rest);
            }
            else {
                pushText(rest);
            }
            break;
        }
        const line = state.pending.slice(0, nl + 1);
        state.pending = state.pending.slice(nl + 1);
        if (DSH_FENCE_OPEN.test(line.replace(/\r?\n$/, ''))) {
            state.mode = 'fence';
            state.fenceOpener = line;
            state.fenceBody = '';
            continue;
        }
        pushText(line);
    }
    return events;
}

/** Map an OpenCode structured error onto a DSH failure. */
export function mapBridgeFailure(error) {
    const detail = error !== null && typeof error === 'object' ? error : {};
    const type = typeof detail.type === 'string' ? detail.type : 'Error';
    const status = typeof detail.status === 'number' ? detail.status : undefined;
    const rawMessage = typeof detail.message === 'string' ? detail.message : String(error);
    let code = 'UNKNOWN';
    if (type === 'provider.free-limit' || /free-limit|quota|usage limit/i.test(type) || (status === 429 && /usage limit/i.test(rawMessage)))
        code = 'QUOTA';
    else if (status === 429)
        code = 'RATE_LIMIT';
    else if (status === 401 || status === 403)
        code = 'AUTH';
    else if (status === 408 || status === 504)
        code = 'TIMEOUT';
    else if (status !== undefined && status >= 500)
        code = 'SERVER';
    else if (status !== undefined && status >= 400)
        code = 'INVALID_REQUEST';
    const failure = {
        message: `[opencode-bridge ${type}] ${rawMessage}`,
        code,
    };
    if (status !== undefined)
        failure.status = status;
    if (typeof detail.retryAfterMs === 'number' && Number.isFinite(detail.retryAfterMs) && detail.retryAfterMs > 0)
        failure.providerRetryAfterMs = detail.retryAfterMs;
    return failure;
}

/**
 * Build the adapter class around the host's `LlmAdapter`/`LlmError` classes
 * (passed in so this module stays importable for plain Node tests).
 */
export function createOpencodeBridgeAdapter({ LlmAdapter, LlmError }) {
    return class OpencodeBridgeAdapter extends LlmAdapter {
        constructor({ getModels, server, logger }) {
            super();
            this.getModels = getModels;
            this.server = server;
            this.logger = logger;
        }

        providerInfo(provider) {
            return { id: provider, name: 'OpenCode Zen Free (bridge)' };
        }

        async listModels(provider) {
            return this.getModels().map(model => ({
                provider,
                id: model.id,
                name: model.name,
                inputModalities: [...model.input],
            }));
        }

        async resolveModel(provider, model) {
            const found = this.getModels().find(entry => entry.id === model);
            if (found === undefined)
                return { provider, id: model, name: model };
            return {
                provider,
                id: found.id,
                name: found.name,
                inputModalities: [...found.input],
                context: { contextWindow: found.contextWindow },
            };
        }

        async *stream(options) {
            const found = this.getModels().find(entry => entry.id === options.model);
            if (found === undefined)
                throw new LlmError(`OpenCode bridge has no model "${options.model}"`, 'UNKNOWN_MODEL');
            const server = this.server;
            const callerSignal = options.signal;
            const session = await server.request('POST', '/api/session', {
                body: {
                    model: { providerID: 'opencode', id: options.model },
                    title: 'DSH bridge',
                    permissions: [{ action: '*', resource: '*', effect: 'ask' }],
                },
                signal: callerSignal,
            });
            const sessionId = session?.data?.id;
            if (typeof sessionId !== 'string')
                throw new LlmError('OpenCode bridge returned no session id', 'INVALID_RESPONSE');
            // Emitted content blocks in stream order: text, reasoning, tool-call.
            const emittedBlocks = [];
            const partStates = new Map();
            const counters = { toolCalls: 0 };
            let usage;
            let finalAssistant;
            let lastError;
            try {
                // Keep oversized transcripts under the upstream model's published
                // context window. Small/medium prompts are left untouched so the
                // model still sees the full conversation; only very large ones are
                // trimmed to a safe character budget (newest messages kept).
                const upstreamWindow = typeof found.upstreamContextWindow === 'number' && found.upstreamContextWindow > 0
                    ? found.upstreamContextWindow
                    : 200_000;
                const trimThreshold = Math.max(650_000, Math.floor(upstreamWindow * 3.2));
                const trimTarget = Math.max(200_000, Math.floor(upstreamWindow * 1.6));
                let promptText = buildBridgePrompt(options);
                if (promptText.length > trimThreshold)
                    promptText = buildBridgePrompt(options, { maxChars: trimTarget });
                await server.request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
                    body: { text: promptText },
                    signal: callerSignal,
                });
                const rejectedPermissions = new Set();
                let idle;
                const pollMessages = async () => {
                    const response = await server.request('GET', `/api/session/${encodeURIComponent(sessionId)}/message`, { signal: callerSignal });
                    return Array.isArray(response?.data) ? response.data : [];
                };
                const applyTextEvents = function* (state, events) {
                    for (const event of events) {
                        if (event.kind === 'text') {
                            if (state.openBlock === null) {
                                const block = { index: emittedBlocks.length, type: 'text', text: '' };
                                emittedBlocks.push(block);
                                state.openBlock = block;
                                yield { type: 'block-start', index: block.index, blockType: 'text' };
                            }
                            state.openBlock.text += event.text;
                            yield { type: 'text-delta', index: state.openBlock.index, text: event.text };
                        }
                        else if (event.kind === 'tool') {
                            state.openBlock = null;
                            const id = `call_${randomUUID().replace(/-/g, '')}`;
                            const argumentsJson = JSON.stringify(event.arguments ?? {});
                            const block = { index: emittedBlocks.length, type: 'tool-call', id, name: event.name, arguments: argumentsJson };
                            emittedBlocks.push(block);
                            counters.toolCalls += 1;
                            yield { type: 'block-start', index: block.index, blockType: 'tool-call' };
                            yield { type: 'tool-call-delta', index: block.index, id, name: block.name, argumentsDelta: argumentsJson };
                            yield { type: 'block-end', index: block.index, block: { type: 'tool-call', id, name: block.name, arguments: argumentsJson } };
                        }
                    }
                };
                const processMessages = async function* (messages) {
                    const assistants = messages.filter(message => message.type === 'assistant').reverse();
                    for (const assistant of assistants) {
                        if (!Array.isArray(assistant.content))
                            continue;
                        finalAssistant = assistant;
                        if (assistant.error !== undefined)
                            lastError = assistant.error;
                        for (let index = 0; index < assistant.content.length; index += 1) {
                            const part = assistant.content[index];
                            if (part === null || typeof part !== 'object')
                                continue;
                            if (part.type !== 'text' && part.type !== 'reasoning')
                                continue;
                            const key = `${assistant.id}#${index}`;
                            const fullText = typeof part.text === 'string' ? part.text : '';
                            if (part.type === 'reasoning') {
                                let state = partStates.get(key);
                                if (state === undefined) {
                                    const block = { index: emittedBlocks.length, type: 'reasoning', text: '' };
                                    emittedBlocks.push(block);
                                    state = { kind: 'reasoning', block };
                                    partStates.set(key, state);
                                    yield { type: 'block-start', index: block.index, blockType: 'reasoning' };
                                }
                                if (fullText.length > state.block.text.length) {
                                    const delta = fullText.slice(state.block.text.length);
                                    state.block.text = fullText;
                                    yield { type: 'reasoning-delta', index: state.block.index, text: delta };
                                }
                                continue;
                            }
                            let state = partStates.get(key);
                            if (state === undefined) {
                                state = { kind: 'text', raw: '', pending: '', openBlock: null, mode: 'text', fenceOpener: '', fenceBody: '' };
                                partStates.set(key, state);
                            }
                            if (fullText.length > state.raw.length) {
                                state.pending += fullText.slice(state.raw.length);
                                state.raw = fullText;
                                yield* applyTextEvents(state, drainTextState(state, false));
                            }
                        }
                        if (assistant.tokens !== undefined && assistant.tokens !== null)
                            usage = assistant.tokens;
                    }
                };
                const rejectPermissions = async () => {
                    let pending;
                    try {
                        pending = await server.request('GET', '/api/permission/request', { signal: callerSignal });
                    }
                    catch {
                        return;
                    }
                    for (const request of pending?.data ?? []) {
                        if (request.sessionID !== sessionId || rejectedPermissions.has(request.id))
                            continue;
                        rejectedPermissions.add(request.id);
                        try {
                            await server.request('POST', `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(request.id)}/reply`, {
                                body: { decision: 'reject', message: 'OpenCode built-in tools are disabled in this bridge. Use a fenced dsh-call code block for DSH tools instead, or reply in plain text.' },
                                signal: callerSignal,
                            });
                        }
                        catch (error) {
                            this.logger?.warn?.('[opencode-zen-free-provider] failed to reject bridge tool request: %s', error?.message ?? String(error));
                        }
                    }
                };
                // Wait for the current execution to finish while polling for text deltas.
                while (idle === undefined) {
                    await rejectPermissions();
                    const messages = await pollMessages();
                    yield* processMessages(messages);
                    idle = messages.find(message => message.type === 'idle');
                    if (idle === undefined)
                        await sleep(250);
                }
                // One last poll to capture trailing text that landed together with the idle marker.
                const tail = await pollMessages();
                yield* processMessages(tail);
                const finalIdle = tail.find(message => message.type === 'idle') ?? idle;
                if (finalIdle?.error !== undefined)
                    lastError = finalIdle.error;
                if (finalIdle?.outcome === 'failed' || lastError !== undefined) {
                    const failure = mapBridgeFailure(lastError ?? { message: 'OpenCode bridge execution failed', type: 'Error' });
                    if (usage !== undefined)
                        yield { type: 'usage', usage: mapUsage(usage) };
                    yield { type: 'finish', reason: { kind: 'error', failure } };
                    return;
                }
                if (callerSignal?.aborted) {
                    const failure = { message: 'OpenCode bridge request aborted by caller', code: 'ABORTED' };
                    if (usage !== undefined)
                        yield { type: 'usage', usage: mapUsage(usage) };
                    yield { type: 'finish', reason: { kind: 'aborted', failure } };
                    return;
                }
                // Flush any held-back trailing text from text parts.
                for (const state of partStates.values()) {
                    if (state.kind !== 'text')
                        continue;
                    yield* applyTextEvents(state, drainTextState(state, true));
                }
                // Close every emitted text/reasoning block with its full text; tool-call blocks were closed when emitted.
                for (const block of emittedBlocks) {
                    if (block.type === 'text')
                        yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } };
                    else if (block.type === 'reasoning')
                        yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } };
                }
                if (usage !== undefined)
                    yield { type: 'usage', usage: mapUsage(usage) };
                const finish = finalAssistant?.finish;
                let reason;
                if (counters.toolCalls > 0)
                    reason = { kind: 'tool-calls' };
                else if (finish === 'length' || finish === 'max-tokens')
                    reason = { kind: 'max-tokens' };
                else
                    reason = { kind: 'stop' };
                yield { type: 'finish', reason };
            }
            catch (error) {
                if (callerSignal?.aborted) {
                    try { await server.request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, { body: {} }); }
                    catch { /* ignore */ }
                    throw new LlmError('OpenCode bridge request aborted by caller', 'ABORTED', { cause: error });
                }
                if (error instanceof LlmError)
                    throw error;
                if (error?.status !== undefined && (error?.body !== undefined)) {
                    const body = error.body;
                    const failure = mapBridgeFailure(typeof body === 'object' && body !== null
                        ? { type: typeof body._tag === 'string' ? body._tag : (typeof body.type === 'string' ? body.type : 'Error'), message: typeof body.message === 'string' ? body.message : String(error.message), status: typeof body.status === 'number' ? body.status : error.status }
                        : { type: 'Error', message: error.message, status: error.status });
                    throw new LlmError(failure.message, failure.code, failure);
                }
                throw new LlmError(`OpenCode bridge failed: ${error?.message ?? String(error)}`, 'TRANSPORT', { cause: error });
            }
            finally {
                try {
                    await server.request('DELETE', `/api/session/${encodeURIComponent(sessionId)}`);
                }
                catch { /* best-effort session cleanup */ }
            }
        }
    };
}

function mapUsage(tokens) {
    const input = typeof tokens?.input === 'number' ? tokens.input : 0;
    const output = typeof tokens?.output === 'number' ? tokens.output : 0;
    const reasoning = typeof tokens?.reasoning === 'number' ? tokens.reasoning : 0;
    const cacheRead = typeof tokens?.cache?.read === 'number' ? tokens.cache.read : 0;
    const cacheWrite = typeof tokens?.cache?.write === 'number' ? tokens.cache.write : 0;
    const usage = {
        inputTokens: Math.max(0, input),
        outputTokens: Math.max(0, output),
        totalTokens: Math.max(0, input + output + reasoning),
    };
    if (reasoning > 0)
        usage.reasoningTokens = reasoning;
    if (cacheRead > 0)
        usage.cacheReadTokens = cacheRead;
    if (cacheWrite > 0)
        usage.cacheWriteTokens = cacheWrite;
    return usage;
}
