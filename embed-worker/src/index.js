// Cloudflare Worker "law-embed": Workers AI cho embedding (bge-m3) + LLM chat.
//
//   POST /api/embed            body { model?, input: string | string[] }  -> { model, embeddings: [[...]] }  (kiểu Ollama)
//   POST /api/embeddings       body { model?, prompt: string }            -> { embedding: [...] }          (kiểu Ollama cũ)
//   POST /v1/chat/completions  body kiểu OpenAI { model, messages, max_tokens?, temperature?, stream? }
//                              -> stream SSE kiểu OpenAI (chunk có delta.content), như OpenRouter
//   GET  /v1/usage             -> { day, llmNeurons, cap, freeLimit, totalNeurons, byModel, resetAt, ... }
//                              totalNeurons = TỔNG neuron cả tài khoản hôm nay (UTC), lấy từ GraphQL
//                              Analytics (cần secret CF_API_TOKEN quyền Account Analytics:Read +
//                              var CF_ACCOUNT_ID). Số liệu Analytics trễ vài phút.
//
// Gói free 10.000 neuron/ngày chia hai phần (đếm trong KV LLM_USAGE):
//   - LLM tối đa LLM_NEURON_CAP (9000). Vượt -> 429 "llm_quota", askLawAI chuyển sang OpenRouter.
//   - Embedding KHÔNG giới hạn (người dùng chốt 2026-12-07); khi đó KHÔNG tự đếm trong KV (gói free
//     KV chỉ 1.000 lượt ghi/ngày) -> số embed hôm nay chỉ có ở GraphQL Analytics của /v1/usage.
//     Đặt EMBED_NEURON_CAP > 0 nếu muốn chặn lại (vượt -> 429 "embed_quota").
//
// Bảo vệ bằng header `x-key` = secret API_KEY (wrangler secret put API_KEY).

const EMBED_MODEL = "@cf/baai/bge-m3";

// Model LLM được phép + giá (neuron / 1 triệu token) để ước tính phần prompt khi stream không báo.
// 1.000 neuron = 0,011 USD -> neuron/M = USD/M / 0.011 * 1000.
const LLM_MODELS = {
  "@cf/google/gemma-4-26b-a4b-it": { inPerM: 9091, outPerM: 27273 },
  "@cf/qwen/qwen3.8-27b": { inPerM: 40909, outPerM: 290909 },
};
const DEFAULT_CAP = 9000;
const DEFAULT_EMBED_CAP = 0; // 0 = không giới hạn
const FREE_LIMIT = 10000; // neuron miễn phí / ngày (UTC) của Workers AI
// bge-m3: 0,012 USD / 1 triệu token -> ~1091 neuron / 1 triệu token.
const EMBED_NEURON_PER_M = 1091;
// Tiếng Việt qua tokenizer bge-m3 ~1,37 ký tự/token (so Analytics 2026-12-01: ước "ký tự/3" chỉ
// được 57,8 trong khi thực tế 126,5 neuron) -> lấy 1,35 cho chắc, thà chặn sớm còn hơn vượt.
const EMBED_CHARS_PER_TOKEN = 1.35;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, "");

    if (req.method === "GET" && path === "") {
      return new Response("embed-worker OK (bge-m3 + chat)");
    }
    if (!env.API_KEY || req.headers.get("x-key") !== env.API_KEY) {
      return json({ error: "unauthorized" }, 401);
    }
    if (req.method === "GET" && path === "/v1/usage") return usage(env);
    if (req.method !== "POST") return json({ error: "POST only" }, 405);

    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: "body phải là JSON" }, 400);
    }

    if (path === "/v1/chat/completions") return chat(body, env, ctx);
    return embed(body, path, env, ctx);
  },
};

// ── Embedding (giữ nguyên hành vi cũ) ─────────────────────────────────────────
async function embed(body, path, env, ctx) {
  const legacy = path === "/api/embeddings";
  const raw = legacy ? body.prompt : body.input ?? body.prompt;
  const texts = (Array.isArray(raw) ? raw : [raw]).filter(
    (t) => typeof t === "string" && t.length > 0,
  );
  if (texts.length === 0) return json({ error: "thiếu input/prompt" }, 400);

  const day = today();
  const limit = embedCap(env);
  // Không giới hạn (cap 0) -> KHÔNG đọc/ghi KV: gói free KV chỉ 1.000 lượt ghi/ngày, mỗi
  // request embed 1 lượt ghi thì push vài luật là hết ("reached tier limit of 1000 put
  // operations"). Số neuron embed hôm nay xem ở /v1/usage (GraphQL Analytics).
  const used = limit > 0 ? await usedToday(env, day, "embed") : 0;
  if (limit > 0 && used >= limit) {
    return json(
      { error: `embed_quota: bge-m3 đã dùng ${Math.round(used)}/${limit} neuron hôm nay, mở lại lúc 07:00 (giờ VN)`, code: "embed_quota" },
      429,
    );
  }

  try {
    const out = await env.AI.run(EMBED_MODEL, { text: texts });
    const embeddings = out.data;
    // Tự đếm neuron embedding để chặn ở EMBED_NEURON_CAP.
    if (limit > 0) {
      const chars = texts.reduce((t, x) => t + x.length, 0);
      ctx?.waitUntil(
        addUsage(env, day, (chars / EMBED_CHARS_PER_TOKEN / 1e6) * EMBED_NEURON_PER_M, "embed"),
      );
    }
    if (legacy) return json({ embedding: embeddings[0] });
    return json({ model: "bge-m3", embeddings });
  } catch (e) {
    return json({ error: errMsg(e) }, 500);
  }
}

// ── LLM chat ─────────────────────────────────────────────────────────────────
async function chat(body, env, ctx) {
  const price = LLM_MODELS[body.model];
  if (!price) return json({ error: { message: `model không được phép: ${body.model}` } }, 400);
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return json({ error: { message: "thiếu messages" } }, 400);
  }

  const day = today();
  const used = await usedToday(env, day);
  const limit = cap(env);
  if (used >= limit) {
    return json(
      { error: { code: "llm_quota", message: `LLM đã dùng ${Math.round(used)}/${limit} neuron hôm nay (phần còn lại để dành cho embedding)` } },
      429,
    );
  }

  const input = {
    messages: body.messages,
    max_tokens: Math.min(Number(body.max_tokens) || 2048, 4096),
    temperature: body.temperature ?? 0.2,
    stream: true,
    // Tắt "nghĩ" (reasoning): nếu không model nghĩ hết max_tokens, tốn neuron mà không ra chữ.
    chat_template_kwargs: { enable_thinking: false },
  };

  let upstream;
  try {
    upstream = await env.AI.run(body.model, input);
  } catch (e) {
    const msg = errMsg(e);
    // 4006 = hết neuron free trong ngày; capacity = hết GPU tạm thời -> 429 để bên gọi chuyển model.
    const busy = /4006|daily free|neuron|capacity|rate limit|too many/i.test(msg);
    return json({ error: { message: msg } }, busy ? 429 : 502);
  }

  // Chuyển nguyên stream cho bên gọi; đọc lén usage.neurons từng chunk để cộng vào KV khi xong.
  const promptEstimate = (JSON.stringify(body.messages).length / 3 / 1e6) * price.inPerM;
  let neurons = 0; // cộng dồn usage.neurons của từng chunk
  let summary = null; // dòng tổng kết cuối stream ({"response":"","usage":{...}}) = tổng chính xác
  let sawPrompt = false;
  let buf = "";
  const decoder = new TextDecoder();
  const tally = (text) => {
    buf += text;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        const u = j.usage;
        if (!u) continue;
        if (!j.choices && "response" in j) {
          summary = Number(u.neurons) || 0;
        } else {
          neurons += Number(u.neurons) || 0;
          if (u.prompt_tokens > 0) sawPrompt = true;
        }
      } catch {}
    }
  };

  const { readable, writable } = new TransformStream({
    transform(chunk, controller) {
      tally(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    flush() {
      tally("\n");
      const total = summary ?? neurons + (sawPrompt ? 0 : promptEstimate);
      ctx.waitUntil(addUsage(env, day, total));
    },
  });
  upstream.pipeTo(writable).catch(() => {});

  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

// ── Mức dùng neuron hôm nay ──────────────────────────────────────────────────
async function usage(env) {
  const day = today();
  const now = new Date();
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const out = {
    day,
    now: now.toISOString(),
    resetAt: new Date(dayStart + 86400000).toISOString(),
    freeLimit: FREE_LIMIT,
    llmNeurons: await usedToday(env, day),
    embedNeurons: await usedToday(env, day, "embed"),
    cap: cap(env),
    embedCap: embedCap(env) || null, // null = không giới hạn
    totalNeurons: null,
    byModel: [],
    source: "analytics", // "estimate" = Worker tự đếm (Analytics lỗi)
    analyticsError: null,
  };
  // Analytics lỗi -> dùng số Worker tự đếm (thiếu chút so với thực tế).
  const estimate = () => {
    out.source = "estimate";
    out.byModel = [
      { model: "LLM (tự đếm)", neurons: out.llmNeurons },
      { model: "bge-m3 (tự đếm)", neurons: out.embedNeurons },
    ];
    out.totalNeurons = out.llmNeurons + out.embedNeurons;
    return json(out);
  };
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) {
    out.analyticsError = "Chưa cấu hình CF_API_TOKEN / CF_ACCOUNT_ID cho Worker";
    return estimate();
  }
  try {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query:
          "query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){aiInferenceAdaptiveGroups(limit:100,filter:{date:$d}){sum{totalNeurons} dimensions{modelId}}}}}",
        variables: { a: env.CF_ACCOUNT_ID, d: day },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.errors && j.errors.length)) {
      const m = j.errors?.[0]?.message || "";
      throw new Error(
        r.status === 401
          ? `Cloudflare từ chối token (401 ${m}) — kiểm tra quyền Account Analytics:Read và bỏ lọc IP của token`
          : m || `GraphQL HTTP ${r.status}`,
      );
    }
    const groups = j.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups || [];
    out.byModel = groups
      .map((g) => ({ model: g.dimensions?.modelId || "?", neurons: Number(g.sum?.totalNeurons) || 0 }))
      .sort((a, b) => b.neurons - a.neurons);
    out.totalNeurons = out.byModel.reduce((t, m) => t + m.neurons, 0);
  } catch (e) {
    out.analyticsError = errMsg(e);
    return estimate();
  }
  return json(out);
}

// ── Bộ đếm neuron LLM trong KV ───────────────────────────────────────────────
function today() {
  return new Date().toISOString().slice(0, 10); // UTC, trùng mốc reset gói free của Cloudflare
}
function cap(env) {
  return Number(env.LLM_NEURON_CAP) || DEFAULT_CAP;
}
function embedCap(env) {
  const v = Number(env.EMBED_NEURON_CAP);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_EMBED_CAP;
}
async function usedToday(env, day, kind = "llm") {
  if (!env.LLM_USAGE) return 0;
  return Number(await env.LLM_USAGE.get(`${kind}:${day}`)) || 0;
}
async function addUsage(env, day, n, kind = "llm") {
  if (!env.LLM_USAGE || !(n > 0)) return;
  // Đọc-cộng-ghi: có thể hụt chút khi nhiều request cùng lúc, chấp nhận được với lưu lượng hiện tại.
  const key = `${kind}:${day}`;
  try {
    const cur = Number(await env.LLM_USAGE.get(key)) || 0;
    await env.LLM_USAGE.put(key, String(cur + n), { expirationTtl: 3 * 86400 });
  } catch (e) {
    // Hết lượt ghi KV trong ngày -> chỉ mất số tự đếm, không làm hỏng request.
    console.warn("addUsage KV:", errMsg(e));
  }
}

function errMsg(e) {
  return String(e && e.message ? e.message : e);
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
