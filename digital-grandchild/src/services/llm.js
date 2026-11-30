// One LLM interface: complete({ system, user }) -> string. Provider chosen by LLM_PROVIDER.
// Add a provider by adding a function to PROVIDERS.

async function post(fetchImpl, url, headers, body, timeoutMs) {
  const r = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const text = (await r.text().catch(() => '')).slice(0, 200);
    throw new Error(`LLM HTTP ${r.status}: ${text}`);
  }
  return r.json();
}

const PROVIDERS = {
  async openai(cfg, { system, user }, fetchImpl) {
    const base = (cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
    // api.openai.com's newer models reject max_tokens/temperature; other OpenAI-compatible hosts (Typhoon) expect them.
    const isOpenAI = base.startsWith('https://api.openai.com');
    const body = {
      model: cfg.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    };
    if (isOpenAI) {
      body.max_completion_tokens = cfg.max_tokens;
      if (cfg.reasoningEffort) body.reasoning_effort = cfg.reasoningEffort;
    }
    else { body.max_tokens = cfg.max_tokens; body.temperature = cfg.temperature; }
    if (cfg.json_mode) body.response_format = { type: 'json_object' };
    const j = await post(fetchImpl, `${base}/chat/completions`, { authorization: `Bearer ${cfg.apiKey}` }, body, cfg.timeout_ms);
    return j.choices?.[0]?.message?.content ?? '';
  },
  async anthropic(cfg, { system, user }, fetchImpl) {
    const body = {
      model: cfg.model,
      system,
      max_tokens: cfg.max_tokens,
      temperature: cfg.temperature,
      messages: [{ role: 'user', content: user }],
    };
    const base = (cfg.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '');
    const j = await post(fetchImpl, `${base}/v1/messages`, { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }, body, cfg.timeout_ms);
    return (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  },
};

export function createLlm(cfg, fetchImpl = fetch) {
  const fn = PROVIDERS[cfg.provider];
  const problem = !cfg.provider ? 'LLM_PROVIDER is not set'
    : !fn ? `unknown LLM_PROVIDER "${cfg.provider}" (known: ${Object.keys(PROVIDERS).join(', ')})`
      : !cfg.apiKey || !cfg.model ? 'LLM_API_KEY and LLM_MODEL are required' : null;
  return {
    name: cfg.provider || 'none',
    ready: !problem,
    problem,
    async complete(req) {
      if (problem) throw new Error(problem);
      return fn(cfg, req, fetchImpl);
    },
  };
}
