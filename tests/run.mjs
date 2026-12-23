#!/usr/bin/env node
/** Pure-Node unit tests for the local bridge helpers (no DSH runtime required). */
import assert from 'node:assert/strict';
import { buildBridgePrompt, drainTextState, mapBridgeFailure } from '../lib/bridge.js';

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`PASS ${name}`);
    }
    catch (error) {
        console.error(`FAIL ${name}: ${error?.message ?? error}`);
        process.exitCode = 1;
    }
}
function feed(chunks) {
    const state = { pending: '', mode: 'text', fenceOpener: '', fenceBody: '' };
    const events = [];
    for (const chunk of chunks) {
        state.pending += chunk;
        events.push(...drainTextState(state, false));
    }
    events.push(...drainTextState(state, true));
    return events;
}

test('parses a single-line dsh-call fence', () => {
    const events = feed(['Hello\n', '```dsh-call\n', '{"name":"pwsh","arguments":{"command":"echo hi"}}\n', '```\n', 'Done\n']);
    assert.deepEqual(events, [
        { kind: 'text', text: 'Hello\n' },
        { kind: 'tool', name: 'pwsh', arguments: { command: 'echo hi' } },
        { kind: 'text', text: 'Done\n' },
    ]);
});

test('parses a fence split across streamed chunks', () => {
    const events = feed(['```dsh', '-call\n{"name":"read","arguments":', '{"path":"a.txt"}}\n``', '`\n']);
    assert.deepEqual(events, [{ kind: 'tool', name: 'read', arguments: { path: 'a.txt' } }]);
});

test('parses string arguments as an object', () => {
    const events = feed(['```dsh-call\n{"name":"read","arguments":"{\\"file_path\\":\\"x.txt\\"}"}\n```\n']);
    assert.deepEqual(events, [{ kind: 'tool', name: 'read', arguments: { file_path: 'x.txt' } }]);
});

test('leaves plain text with angle brackets untouched', () => {
    const events = feed(['a < b and c > d\n', 'second line\n']);
    assert.deepEqual(events, [
        { kind: 'text', text: 'a < b and c > d\n' },
        { kind: 'text', text: 'second line\n' },
    ]);
});

test('keeps malformed fences visible as text', () => {
    const events = feed(['```dsh-call\nnot json\n```\n']);
    assert.deepEqual(events, [{ kind: 'text', text: '```dsh-call\nnot json\n```\n' }]);
});

test('prompt includes tool protocol and schema', () => {
    const prompt = buildBridgePrompt({
        system: 'You are DSH.',
        tools: [{ name: 'pwsh', description: 'run command', parameters: { type: 'object' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'run echo hi' }] }],
    });
    assert.match(prompt, /```dsh-call/);
    assert.match(prompt, /"name":"pwsh"/);
    assert.doesNotMatch(prompt, /<dsh_tool_call>/);
});

test('oversized prompt trimming keeps system, tools and latest message', () => {
    const tools = [{ name: 'pwsh', description: 'run command', parameters: { type: 'object' } }];
    const messages = [{ role: 'system', content: [{ type: 'text', text: 'SYSTEM '.repeat(50) }] }];
    for (let i = 0; i < 120; i += 1) {
        messages.push({ role: 'assistant', content: [{ type: 'text', text: `old assistant ${i} ` + 'A'.repeat(4000) }] });
        messages.push({ role: 'user', content: [{ type: 'text', text: `old user ${i} ` + 'U'.repeat(1500) }] });
    }
    messages.push({ role: 'user', content: [{ type: 'text', text: 'LATEST-MESSAGE-MARKER' }] });
    const full = buildBridgePrompt({ messages, tools });
    const trimmed = buildBridgePrompt({ messages, tools }, { maxChars: 200_000 });
    assert.ok(full.length > 200_000);
    assert.ok(trimmed.length <= 200_000, `trimmed length ${trimmed.length}`);
    assert.match(trimmed, /<dsh_system_prompt>/);
    assert.match(trimmed, /<dsh_tools>/);
    assert.match(trimmed, /LATEST-MESSAGE-MARKER/);
    assert.match(trimmed, /Earlier conversation truncated/);
});

test('maps provider.free-limit to QUOTA with retry delay', () => {
    const failure = mapBridgeFailure({ type: 'provider.free-limit', message: 'Free usage limit reached', status: 429, retryAfterMs: 1234 });
    assert.equal(failure.code, 'QUOTA');
    assert.equal(failure.status, 429);
    assert.equal(failure.providerRetryAfterMs, 1234);
    assert.match(failure.message, /^\[opencode-bridge provider\.free-limit\]/);
});

if (process.exitCode === undefined)
    console.log(`\nAll ${passed} tests passed.`);
