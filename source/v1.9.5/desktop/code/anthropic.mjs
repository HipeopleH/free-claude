/**
 * Anthropic Messages API -> OpenAI chat/completions shim.
 *
 * The real Claude Code shell speaks Anthropic's /v1/messages protocol. Both
 * freeclaude lanes speak OpenAI, so this process translates in both directions,
 * including tool_use/tool_result blocks and streaming SSE.
 */

import http from 'node:http';
import { randomBytes } from 'node:crypto';

const json = (res, status, value) => {
    const body = JSON.stringify(value);
    res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
    });
    res.end(body);
};

const sse = (res, event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const asText = (value) => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
        return value
            .map((block) => {
                if (typeof block === 'string') return block;
                if (block?.type === 'text') return block.text || '';
                if (block?.type === 'tool_result') return asText(block.content);
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return '';
};

const estimateTokens = (text) => Math.max(1, Math.ceil(String(text || '').length / 4));

function imagePart(block) {
    const source = block?.source || {};
    if (source.type === 'base64' && source.data) {
        return {
            type: 'image_url',
            image_url: { url: `data:${source.media_type || 'image/png'};base64,${source.data}` },
        };
    }
    if (source.type === 'url' && source.url) {
        return { type: 'image_url', image_url: { url: source.url } };
    }
    return null;
}

function toOpenAIMessages(body) {
    const out = [];
    const system = asText(body.system);
    if (system) out.push({ role: 'system', content: system });

    for (const message of body.messages || []) {
        const blocks = Array.isArray(message.content)
            ? message.content
            : [{ type: 'text', text: String(message.content ?? '') }];

        if (message.role === 'assistant') {
            const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
            const calls = blocks
                .filter((b) => b.type === 'tool_use')
                .map((b) => ({
                    id: b.id,
                    type: 'function',
                    function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
                }));
            const row = { role: 'assistant', content: text || null };
            if (calls.length) row.tool_calls = calls;
            if (row.content != null || calls.length) out.push(row);
            continue;
        }

        // User turn: tool results must arrive as separate `tool` messages, while
        // any remaining text/images stay a normal user message.
        const results = blocks.filter((b) => b.type === 'tool_result');
        for (const result of results) {
            out.push({
                role: 'tool',
                tool_call_id: result.tool_use_id,
                content: asText(result.content) || '(no output)',
            });
        }

        const rest = blocks.filter((b) => b.type !== 'tool_result');
        const parts = [];
        let textOnly = true;
        for (const block of rest) {
            if (block.type === 'text') parts.push({ type: 'text', text: block.text || '' });
            else if (block.type === 'image') {
                const part = imagePart(block);
                if (part) {
                    parts.push(part);
                    textOnly = false;
                }
            }
        }
        if (!parts.length) continue;
        out.push({ role: 'user', content: textOnly ? parts.map((p) => p.text).join('\n') : parts });
    }
    return out;
}

function toOpenAITools(tools) {
    return (tools || []).map((tool) => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || '',
            parameters: tool.input_schema || { type: 'object', properties: {} },
        },
    }));
}

function stopReason(finish, hasCalls) {
    if (hasCalls) return 'tool_use';
    if (finish === 'length') return 'max_tokens';
    return 'end_turn';
}

function messageId() {
    return `msg_${randomBytes(12).toString('hex')}`;
}

/** Non-streaming reply -> Anthropic message JSON. */
async function complete(target, body) {
    const messages = toOpenAIMessages(body);
    const payload = {
        model: target.model,
        messages,
        stream: false,
    };
    const tools = toOpenAITools(body.tools);
    if (tools.length) payload.tools = tools;

    const response = await fetch(`${target.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(target.timeout || 300000),
    });
    const raw = await response.text();
    let data;
    try {
        data = raw ? JSON.parse(raw) : {};
    } catch {
        throw new Error(`Upstream returned non-JSON (${response.status}): ${raw.slice(0, 200)}`);
    }
    if (!response.ok) {
        throw new Error(data?.error?.message || data?.message || `Upstream HTTP ${response.status}`);
    }

    const choice = data.choices?.[0] || {};
    const message = choice.message || {};
    const content = [];
    if (message.content) content.push({ type: 'text', text: String(message.content) });
    for (const call of message.tool_calls || []) {
        let input = {};
        try {
            input = JSON.parse(call.function?.arguments || '{}');
        } catch {
            input = { raw: call.function?.arguments || '' };
        }
        content.push({
            type: 'tool_use',
            id: call.id || `toolu_${randomBytes(10).toString('hex')}`,
            name: call.function?.name || 'unknown',
            input,
        });
    }
    if (!content.length) {
        throw new Error('The model returned no content.');
    }

    return {
        id: messageId(),
        type: 'message',
        role: 'assistant',
        model: target.model,
        content,
        stop_reason: stopReason(choice.finish_reason, (message.tool_calls || []).length > 0),
        stop_sequence: null,
        usage: {
            input_tokens: data.usage?.prompt_tokens || estimateTokens(JSON.stringify(messages)),
            output_tokens: data.usage?.completion_tokens || estimateTokens(message.content || ''),
        },
    };
}

/** Streaming reply: relay text as it arrives, then any tool calls. */
async function stream(target, body, res, signal) {
    const messages = toOpenAIMessages(body);
    const payload = { model: target.model, messages, stream: true };
    const tools = toOpenAITools(body.tools);
    if (tools.length) payload.tools = tools;

    const upstream = await fetch(`${target.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
    });
    if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '');
        throw new Error(text.slice(0, 300) || `Upstream HTTP ${upstream.status}`);
    }

    const input = estimateTokens(JSON.stringify(messages));
    let output = '';
    let textOpen = false;
    let started = false;
    let index = 0;
    let finish = null;
    const calls = [];
    let usage = null;

    // Wait for the first real token before committing to a 200/SSE response.
    // Both lanes sometimes report an upstream error as a 200 SSE error chunk;
    // buffering here lets that become a normal HTTP error instead of a blank
    // "success" (or a crash inside the Claude Code stream reader).
    const commit = () => {
        if (started) return;
        started = true;
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
        });
        sse(res, 'message_start', {
            type: 'message_start',
            message: {
                id: messageId(),
                type: 'message',
                role: 'assistant',
                model: target.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: input, output_tokens: 0 },
            },
        });
    };

    const openText = () => {
        commit();
        if (textOpen) return;
        textOpen = true;
        sse(res, 'content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'text', text: '' },
        });
    };
    const closeText = () => {
        if (!textOpen) return;
        textOpen = false;
        sse(res, 'content_block_stop', { type: 'content_block_stop', index });
        index += 1;
    };

    const handle = (chunk) => {
        if (chunk.error) {
            const message = chunk.error.message || 'The upstream model returned an error.';
            throw new Error(message);
        }
        if (chunk.usage) usage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta || {};
        if (delta.content) {
            openText();
            output += delta.content;
            sse(res, 'content_block_delta', {
                type: 'content_block_delta',
                index,
                delta: { type: 'text_delta', text: delta.content },
            });
        }
        for (const call of delta.tool_calls || []) {
            const slot = calls[call.index ?? 0] || (calls[call.index ?? 0] = { id: '', name: '', args: '' });
            if (call.id) slot.id = call.id;
            if (call.function?.name) slot.name += call.function.name;
            if (call.function?.arguments) slot.args += call.function.arguments;
        }
    };

    let buffer = '';
    const decoder = new TextDecoder();
    for await (const part of upstream.body) {
        buffer += decoder.decode(part, { stream: true });
        let split;
        while ((split = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, split).trim();
            buffer = buffer.slice(split + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let chunk;
            try {
                chunk = JSON.parse(data);
            } catch {
                continue; // keep-alive or partial line
            }
            handle(chunk);
        }
    }

    closeText();
    const used = calls.filter((call) => call.name);
    if (!output && used.length === 0) {
        throw new Error('The model returned no content.');
    }
    for (const call of used) {
        const id = call.id || `toolu_${randomBytes(10).toString('hex')}`;
        sse(res, 'content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'tool_use', id, name: call.name, input: {} },
        });
        sse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: call.args || '{}' },
        });
        sse(res, 'content_block_stop', { type: 'content_block_stop', index });
        index += 1;
    }

    sse(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason(finish, used.length > 0), stop_sequence: null },
        usage: {
            input_tokens: usage?.prompt_tokens || input,
            output_tokens: usage?.completion_tokens || estimateTokens(output),
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
        },
    });
    sse(res, 'message_stop', { type: 'message_stop' });
    res.end();
}

/**
 * @param {object} options
 * @param {number} options.port
 * @param {(requested?: string) => {base:string, model:string}} options.target  resolved per request
 */
export function createAnthropicShim({ port = 8796, target, log = () => {} }) {
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, `http://127.0.0.1:${port}`);
        if (req.method === 'GET' && url.pathname === '/health') {
            return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
            let body = '';
            for await (const part of req) body += part;
            let parsed = {};
            try { parsed = JSON.parse(body); } catch { /* empty */ }
            return json(res, 200, {
                input_tokens: estimateTokens(JSON.stringify(parsed.messages || '') + asText(parsed.system)),
            });
        }
        if (req.method === 'POST' && url.pathname === '/v1/messages') {
            let body = '';
            for await (const part of req) body += part;
            let parsed;
            try {
                parsed = JSON.parse(body);
            } catch {
                return json(res, 400, {
                    type: 'error',
                    error: { type: 'invalid_request_error', message: 'Invalid JSON body.' },
                });
            }
            const resolved = target(parsed.model);
            log(`messages model=${parsed.model} -> ${resolved.model} @ ${resolved.base} stream=${parsed.stream !== false} tools=${(parsed.tools || []).length}`);
            try {
                if (parsed.stream !== false) {
                    const controller = new AbortController();
                    req.on('close', () => controller.abort());
                    await stream(resolved, parsed, res, controller.signal);
                } else {
                    json(res, 200, await complete(resolved, parsed));
                }
            } catch (error) {
                const message = error?.name === 'TimeoutError'
                    ? 'The upstream model took too long to answer.'
                    : error?.message || 'Upstream failure.';
                log(`error: ${message}`);
                if (!res.headersSent) {
                    json(res, 502, {
                        type: 'error',
                        error: { type: 'api_error', message },
                    });
                } else {
                    sse(res, 'error', { type: 'error', error: { type: 'api_error', message } });
                    res.end();
                }
            }
            return;
        }
        json(res, 404, {
            type: 'error',
            error: { type: 'not_found_error', message: `No route ${req.method} ${url.pathname}` },
        });
    });

    return {
        port,
        async listen() {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', resolve);
            });
            return `http://127.0.0.1:${port}`;
        },
        close() {
            return new Promise((resolve) => server.close(() => resolve()));
        },
        server,
    };
}

// Standalone entry: FREECLAUDE_SHIM_TARGET=http://127.0.0.1:8794 \
//   FREECLAUDE_SHIM_MODEL=claude-sonnet-5-5 node anthropic.mjs
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/code/anthropic.mjs')) {
    const base = process.env.FREECLAUDE_SHIM_TARGET || 'http://127.0.0.1:8794';
    const model = process.env.FREECLAUDE_SHIM_MODEL || 'claude-sonnet-5-5';
    const port = Number(process.env.FREECLAUDE_SHIM_PORT || 8796);
    const shim = createAnthropicShim({
        port,
        target: () => ({ base, model }),
        log: (line) => process.stdout.write(`[shim] ${line}\n`),
    });
    shim.listen().then((url) => {
        process.stdout.write(`[shim] ${url} -> ${base} (${model})\n`);
    });
    process.on('SIGTERM', () => shim.close().then(() => process.exit(0)));
}
