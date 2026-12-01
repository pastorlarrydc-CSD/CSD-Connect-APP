// Runs once when the server starts (Next.js "instrumentation hook").
//
// Why this file exists: Claude Sonnet 5.5 (claude-sonnet-5-5) turns "thinking"
// ON by default. When it does, the reply starts with a hidden thinking block,
// so every AI call site that reads `content[0].text` finds nothing and the app
// shows "Could not parse the AI response". Thinking tokens also eat into the
// small max_tokens caps these lookups use.
//
// Fix, in one place: for Sonnet 5.x models only, add
//   thinking: { type: "between_tools" }
// (Anthropic's documented way to switch up-front thinking off) to every request
// the app sends to the Anthropic Messages API, single or batch. Haiku and any
// other model are left completely untouched. A request that already sets its own
// `thinking` value is never changed.
//
// If the app is ever moved off Sonnet 5.x, this file does nothing and can stay.

const SONNET_5 = /^claude-sonnet-5/;

export function addThinkingOff(params) {
  if (
    params &&
    typeof params === "object" &&
    typeof params.model === "string" &&
    SONNET_5.test(params.model) &&
    params.thinking === undefined
  ) {
    return { ...params, thinking: { type: "between_tools" } };
  }
  return params;
}

export function rewriteAnthropicBody(urlString, bodyString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return bodyString;
  }
  if (url.hostname !== "api.anthropic.com") return bodyString;
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "/v1/messages" && path !== "/v1/messages/batches") return bodyString;
  let json;
  try {
    json = JSON.parse(bodyString);
  } catch {
    return bodyString;
  }
  if (!json || typeof json !== "object") return bodyString;

  let changed = false;
  if (path === "/v1/messages") {
    const next = addThinkingOff(json);
    if (next !== json) {
      json = next;
      changed = true;
    }
  } else if (Array.isArray(json.requests)) {
    json = {
      ...json,
      requests: json.requests.map((r) => {
        const params = addThinkingOff(r?.params);
        if (params !== r?.params) {
          changed = true;
          return { ...r, params };
        }
        return r;
      }),
    };
  }
  return changed ? JSON.stringify(json) : bodyString;
}

export async function register() {
  if (typeof globalThis.fetch !== "function") return;
  if (globalThis.__csdAnthropicThinkingPatch) return;
  globalThis.__csdAnthropicThinkingPatch = true;

  const originalFetch = globalThis.fetch;
  const patched = function patchedFetch(input, init) {
    try {
      const method = String(init?.method || "GET").toUpperCase();
      const urlString =
        typeof input === "string" ? input : input instanceof URL ? input.href : null;
      if (method === "POST" && urlString && typeof init?.body === "string") {
        const body = rewriteAnthropicBody(urlString, init.body);
        if (body !== init.body) {
          return originalFetch(input, { ...init, body });
        }
      }
    } catch (err) {
      console.error("anthropic thinking patch skipped", err);
    }
    return originalFetch(input, init);
  };
  globalThis.fetch = patched;
}
