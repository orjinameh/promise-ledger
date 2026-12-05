// Minimal OpenAI-compatible chat client (works with an otari gateway or any
// /chat/completions endpoint). Token usage comes from the response's own `usage`
// field. If a response has none, usage is reported as unreported rather than invented.

export class LlmError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.body = body;
  }
}

export function createLlm({ baseUrl, apiKey, model, timeoutMs = 25_000, fetchImpl = globalThis.fetch }) {
  if (!baseUrl || !apiKey || !model) {
    throw new Error('createLlm needs baseUrl, apiKey and model (set OTARI_BASE_URL, OTARI_API_KEY, OTARI_MODEL)');
  }
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions';

  return {
    model,
    async chat(messages, { temperature = 0 } = {}) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages, temperature }),
          signal: ctrl.signal,
        });
      } catch (err) {
        throw new LlmError(err.name === 'AbortError' ? `model call timed out after ${timeoutMs}ms` : `network error: ${err.message}`);
      } finally {
        clearTimeout(timer);
      }
      const raw = await res.text();
      if (!res.ok) {
        // Never echo the request (it carries the key); keep only a short slice of the reply.
        throw new LlmError(`model call failed with HTTP ${res.status}`, { status: res.status, body: raw.slice(0, 300) });
      }
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new LlmError('model reply was not valid JSON', { status: res.status, body: raw.slice(0, 300) });
      }
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new LlmError('model reply had no text');
      const u = data.usage;
      const reported = Number.isFinite(u?.prompt_tokens) && Number.isFinite(u?.completion_tokens);
      return {
        text,
        usage: { input: reported ? u.prompt_tokens : 0, output: reported ? u.completion_tokens : 0, reported },
      };
    },
  };
}

// Finds the first balanced {...} object in free text (handles code fences and prose around it).
export function extractJson(text) {
  const s = String(text);
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          break; // not valid JSON from this start; try the next '{'
        }
      }
    }
  }
  return null;
}

// Asks for JSON; if the reply can't be parsed, retries once and adds up the usage of both calls.
export async function askJson(llm, messages) {
  const first = await llm.chat(messages);
  const parsed = extractJson(first.text);
  if (parsed) return { json: parsed, usage: first.usage };
  const second = await llm.chat([
    ...messages,
    { role: 'assistant', content: first.text.slice(0, 2000) },
    { role: 'user', content: 'That was not valid JSON. Reply again with only the JSON object and nothing else.' },
  ]);
  const usage = {
    input: first.usage.input + second.usage.input,
    output: first.usage.output + second.usage.output,
    reported: first.usage.reported && second.usage.reported,
  };
  const again = extractJson(second.text);
  if (!again) throw new LlmError('model did not return valid JSON after one retry');
  return { json: again, usage };
}
