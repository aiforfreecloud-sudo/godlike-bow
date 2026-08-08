/**
 * GODLIKE-BOW v1.1 — Cloudflare Worker
 * MiniMax M2.7 router with .OS Memory Grid (KV + Vectorize)
 * EWMA latency scoring, 429 handling, Discord webhook alerts
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }

    try {
      // Routes
      if (url.pathname === '/health') return handleHealth();
      if (url.pathname === '/api/chat') return await handleChat(request, env);
      if (url.pathname === '/api/models/rank') return handleModelRank(env);
      if (url.pathname === '/api/alerts') return await handleAlerts(request, env);

      return new Response('GODLIKE-BOW v1.1 — OK', {
        headers: { 'Content-Type': 'text/plain' },
      });
    } catch (err) {
      await sendAlert(env, `ERROR: ${err.message}`);
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  },
};

// ─── Health ───────────────────────────────────────────────────────────────────
function handleHealth() {
  return new Response(JSON.stringify({ status: 'OK', service: 'GODLIKE-BOW v1.1' }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─── Model Ranking (EWMA) ────────────────────────────────────────────────────
async function handleModelRank(env) {
  const raw = await env.KV.get('model_performance');
  const perf = raw ? JSON.parse(raw) : {};

  let models = Object.keys(perf).map((k) => {
    const p = perf[k];
    return {
      name: k,
      calls: p.calls || 0,
      successes: p.successes || 0,
      errors: p.errors || 0,
      avg_latency_ms: p.avg_latency_ms || 0,
      score: calculateScore(p),
    };
  });

  models.sort((a, b) => b.score - a.score);

  return new Response(JSON.stringify({ models }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

function calculateScore(p) {
  if (!p.calls || p.calls < 5) return 100; // bootstrap new models
  const successRate = (p.successes || 0) / p.calls;
  const errorRate = (p.errors || 0) / p.calls;
  const latencyScore = Math.max(0, 100 - (p.avg_latency_ms || 0) / 50);
  return successRate * 60 + errorRate * -30 + latencyScore * 10;
}

// ─── Chat ─────────────────────────────────────────────────────────────────────
async function handleChat(request, env) {
  const body = await request.json();
  const { prompt, user_id } = body;

  if (!prompt || !user_id) {
    return new Response(JSON.stringify({ error: 'missing prompt or user_id' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // 1. Load memory
  const memoryKey = `memory:${user_id}`;
  const memoryRaw = await env.KV.get(memoryKey);
  const memory = memoryRaw ? JSON.parse(memoryRaw) : { facts: [], history: [] };

  // 2. Build context
  const recentHistory = (memory.history || []).slice(-10);
  const contextPrompt = buildContextPrompt(recentHistory, prompt);

  // 3. Call MiniMax M2.7
  const start = Date.now();
  let response;
  let success = false;
  let errorType = null;

  try {
    response = await callMiniMax(env, contextPrompt);
    success = true;
  } catch (err) {
    errorType = err.message;
    response = await fallbackToGroq(env, contextPrompt);
    await sendAlert(env, `MiniMax failed, fell back to Groq: ${err.message}`);
  }

  const latency = Date.now() - start;

  // 4. Update memory — extract facts
  const extractedFacts = extractFacts(prompt, response);
  memory.facts = [...(memory.facts || []), ...extractedFacts].slice(-50); // keep last 50
  memory.history.push({ role: 'user', content: prompt });
  memory.history.push({ role: 'assistant', content: response });
  memory.history = memory.history.slice(-20); // keep last 20 turns
  await env.KV.put(memoryKey, JSON.stringify(memory));

  // 5. Update EWMA performance
  await updateModelStats(env, success ? 'minimax' : 'groq', latency, success, errorType);

  // 6. Check alert threshold
  const perfRaw = await env.KV.get('model_performance');
  const perf = perfRaw ? JSON.parse(perfRaw) : {};
  const blockedCount = Object.values(perf).filter((p) => p.blocked).length;
  if (blockedCount >= 4) {
    await sendAlert(env, `ALERT: ${blockedCount} models blocked!`);
  }

  return new Response(
    JSON.stringify({
      response,
      user_id,
      latency_ms: latency,
      memory_count: memory.facts.length,
    }),
    {
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

function buildContextPrompt(history, prompt) {
  let context = 'You are a helpful AI assistant.\n';
  if (history.length > 0) {
    context += 'Conversation history:\n';
    history.forEach((h) => {
      context += `${h.role}: ${h.content}\n`;
    });
  }
  context += `User: ${prompt}\nAssistant:`;
  return context;
}

// ─── MiniMax M2.7 ─────────────────────────────────────────────────────────────
async function callMiniMax(env, prompt) {
  const apiKey = env.MINIMAX_API_KEY;
  if (!apiKey) throw new Error('MINIMAX_API_KEY not set');

  const res = await fetch('https://api.minimax.chat/v1/text/chatcompletion_pro', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'MiniMax-M2.7-64K',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 1024,
    }),
  });

  if (res.status === 429) {
    // Rate limited — mark model and wait
    await env.KV.put('model_blocked:minimax', JSON.stringify({ until: Date.now() + 60000 }));
    throw new Error('MiniMax 429 rate limit');
  }

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`MiniMax error ${res.status}: ${err}`);
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || 'No response';
}

// ─── Groq Fallback ────────────────────────────────────────────────────────────
async function fallbackToGroq(env, prompt) {
  const apiKey = env.GROQ_API_KEY;
  if (!apiKey) return 'Error: No fallback model available';

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'llama-3.1-8b-instant',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 512,
    }),
  });

  if (!res.ok) throw new Error(`Groq fallback failed: ${res.status}`);

  const data = await res.json();
  return data.choices?.[0]?.message?.content || 'No response';
}

// ─── Memory ───────────────────────────────────────────────────────────────────
function extractFacts(prompt, response) {
  const facts = [];
  const text = `${prompt} ${response}`.toLowerCase();

  // Simple keyword extraction — user builds/owns something
  const buildMatch = text.match(/i build ([\w\s]+)/i);
  if (buildMatch) facts.push(`user_builds: ${buildMatch[1].trim()}`);

  const ownMatch = text.match(/i own ([\w\s]+)/i);
  if (ownMatch) facts.push(`user_owns: ${ownMatch[1].trim()}`);

  const interestMatch = text.match(/i like ([\w\s]+)/i);
  if (interestMatch) facts.push(`user_interests: ${interestMatch[1].trim()}`);

  return facts;
}

// ─── EWMA Stats ──────────────────────────────────────────────────────────────
async function updateModelStats(env, model, latencyMs, success, errorType) {
  const key = 'model_performance';
  const raw = await env.KV.get(key);
  const perf = raw ? JSON.parse(raw) : {};

  if (!perf[model]) {
    perf[model] = { calls: 0, successes: 0, errors: 0, latencies: [], avg_latency_ms: 0, blocked: false };
  }

  const p = perf[model];
  p.calls++;

  if (success) {
    p.successes++;
    // EWMA: α = 0.2
    p.avg_latency_ms = 0.8 * (p.avg_latency_ms || latencyMs) + 0.2 * latencyMs;
  } else {
    p.errors++;
    if (errorType === '429' || errorType?.includes('rate limit')) {
      p.blocked = true;
      await env.KV.put(`model_blocked:${model}`, JSON.stringify({ until: Date.now() + 60000 }));
    }
  }

  await env.KV.put(key, JSON.stringify(perf));
}

// ─── Discord Alerts ───────────────────────────────────────────────────────────
async function sendAlert(env, message) {
  const webhookUrl = env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return;

  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `⚠️ **GODLIKE-BOW Alert**\n${message}`,
        username: 'Godlike Bow',
      }),
    });
  } catch (e) {
    console.error('Discord alert failed:', e);
  }
}

// ─── Alerts endpoint (admin) ─────────────────────────────────────────────────
async function handleAlerts(request, env) {
  const auth = request.headers.get('Authorization');
  if (auth !== `Bearer ${env.ADMIN_TOKEN}`) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  const body = await request.json();
  await sendAlert(env, body.message);

  return new Response(JSON.stringify({ ok: true }));
}
