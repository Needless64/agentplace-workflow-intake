// GET /config — tells the form which mode it is running in, exactly like the
// local server does. Only the host is exposed, never the webhook path.

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export async function onRequestGet({ env }) {
  const target = (env.REMOTE_WEBHOOK_URL || '').trim();
  let origin = null;
  if (target) {
    try {
      origin = new URL(target).origin + '/';
    } catch {
      origin = null;
    }
  }
  return json(200, {
    mode: target ? 'n8n' : 'local',
    endpoint: target ? '/api/intake' : '/webhook/agentplace-intake',
    target: origin,
  });
}
