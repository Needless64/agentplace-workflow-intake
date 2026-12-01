// POST /api/intake — same contract as automation/server.js, but on Pages.
// Browser -> this Function -> n8n. The webhook URL stays in an env var, never
// in client code, and the page needs no CORS.

const MAX_BODY = 1_000_000;
const TIMEOUT_MS = 20_000;

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export async function onRequestPost({ request, env }) {
  const target = (env.REMOTE_WEBHOOK_URL || '').trim();
  if (!target) {
    return json(500, { ok: false, stage: 'config', error: 'REMOTE_WEBHOOK_URL is not set' });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY) {
    return json(413, { ok: false, stage: 'validation', error: 'body larger than 1 MB' });
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const upstream = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: raw,
      signal: controller.signal,
    });
    const text = await upstream.text();

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { ok: upstream.ok, raw: text.slice(0, 4000) };
    }
    if (Array.isArray(parsed)) {
      parsed = parsed.length ? parsed[0].json ?? parsed[0] : { ok: upstream.ok };
    }

    return json(upstream.status, {
      ok: upstream.ok,
      via: 'n8n-webhook',
      upstream_status: upstream.status,
      elapsed_ms: Date.now() - started,
      response: parsed,
    });
  } catch (err) {
    const timeout = err.name === 'AbortError' || err.name === 'TimeoutError';
    return json(timeout ? 504 : 502, {
      ok: false,
      stage: timeout ? 'upstream_timeout' : 'upstream_unreachable',
      error: err && err.message ? err.message : String(err),
      elapsed_ms: Date.now() - started,
    });
  } finally {
    clearTimeout(timer);
  }
}
