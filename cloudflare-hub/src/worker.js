/**
 * Chibani agent (C/A) Edge Orchestrator (Cloudflare Worker + D1)
 * Zero-cost scalable Swarm Hub with NOCA's 5 Deterministic Safety Guardrails
 * and Collective Swarm Learning.
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Swarm-Token",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function genId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function checkAuth(request, env) {
  if (!env.SWARM_SECRET) return true;
  const token = request.headers.get("X-Swarm-Token") || "";
  return token === env.SWARM_SECRET;
}

async function checkRateLimit(env, userKey) {
  const now = nowSec();
  const windowSec = parseInt(env.RATE_LIMIT_WINDOW_SEC || "5", 10);
  const row = await env.SWARM_DB.prepare(
    "SELECT last_request_ts, active_count FROM rate_limits WHERE user_key = ?"
  ).bind(userKey).first();

  if (row && now - row.last_request_ts < windowSec) {
    return { allowed: false, retryAfter: windowSec - (now - row.last_request_ts) };
  }

  await env.SWARM_DB.prepare(
    `INSERT INTO rate_limits (user_key, last_request_ts, active_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_key) DO UPDATE SET last_request_ts = excluded.last_request_ts`
  ).bind(userKey, now).run();

  return { allowed: true };
}

async function recallCollectiveMemory(env, prompt, limit = 3) {
  const words = prompt
    .toLowerCase()
    .split(/[\s,.;:!?]+/)
    .filter((w) => w.length >= 3)
    .slice(0, 5);

  if (words.length === 0) return [];

  const likeTerm = `%${words[0]}%`;
  const { results } = await env.SWARM_DB.prepare(
    `SELECT memory_id, topic_key, task_pattern, verified_playbook, success_count, confidence_score
     FROM collective_memory
     WHERE lower(topic_key) LIKE ? OR lower(task_pattern) LIKE ?
     ORDER BY confidence_score DESC, success_count DESC
     LIMIT ?`
  ).bind(likeTerm, likeTerm, limit).all();

  return results || [];
}

async function pickBestNode(env) {
  const cutoff = nowSec() - 90;
  const node = await env.SWARM_DB.prepare(
    `SELECT node_id, device_type, capabilities, reputation_score
     FROM swarm_nodes
     WHERE status = 'online' AND last_heartbeat >= ?
     ORDER BY reputation_score DESC, tasks_completed ASC
     LIMIT 1`
  ).bind(cutoff).first();
  return node || null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/stats" && request.method === "GET") {
        const cutoff = nowSec() - 90;
        const nodes = await env.SWARM_DB.prepare(
          "SELECT COUNT(*) as total, SUM(CASE WHEN last_heartbeat >= ? THEN 1 ELSE 0 END) as online FROM swarm_nodes"
        ).bind(cutoff).first();
        const tasks = await env.SWARM_DB.prepare(
          "SELECT status, COUNT(*) as count FROM swarm_tasks GROUP BY status"
        ).all();
        const mem = await env.SWARM_DB.prepare(
          "SELECT COUNT(*) as knowledge_items, COALESCE(SUM(success_count), 0) as total_reinforcements FROM collective_memory"
        ).first();

        return jsonResponse({
          swarm: env.SWARM_NAME || "Chibani agent (C/A)",
          short_name: env.SWARM_SHORT_NAME || "C/A",
          nodes: { total: nodes?.total || 0, online: nodes?.online || 0 },
          tasks: tasks.results || [],
          collective_memory: mem || { knowledge_items: 0, total_reinforcements: 0 },
        });
      }

      if (path === "/api/nodes/heartbeat" && request.method === "POST") {
        if (!checkAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
        const body = await request.json();
        const nodeId = body.node_id || genId("ca_node");
        const deviceType = body.device_type || "android-termux";
        const capabilities = JSON.stringify(body.capabilities || ["ollama", "mcp"]);

        await env.SWARM_DB.prepare(
          `INSERT INTO swarm_nodes (node_id, device_type, capabilities, status, last_heartbeat)
           VALUES (?, ?, ?, 'online', ?)
           ON CONFLICT(node_id) DO UPDATE SET
             device_type = excluded.device_type,
             capabilities = excluded.capabilities,
             status = 'online',
             last_heartbeat = excluded.last_heartbeat`
        ).bind(nodeId, deviceType, capabilities, nowSec()).run();

        return jsonResponse({ ok: true, node_id: nodeId, ts: nowSec() });
      }

      if (path === "/api/nodes" && request.method === "GET") {
        const { results } = await env.SWARM_DB.prepare(
          "SELECT * FROM swarm_nodes ORDER BY last_heartbeat DESC LIMIT 50"
        ).all();
        return jsonResponse({ nodes: results || [] });
      }

      if (path === "/api/tasks" && request.method === "POST") {
        const body = await request.json();
        const userId = String(body.user_id || "anonymous");
        const platform = String(body.platform || "dashboard");
        const prompt = String(body.prompt || "").trim();

        if (!prompt) return jsonResponse({ error: "Prompt is required" }, 400);

        const rl = await checkRateLimit(env, `${platform}:${userId}`);
        if (!rl.allowed) {
          return jsonResponse({ error: "Rate limited", retry_after: rl.retryAfter }, 429);
        }

        const taskId = genId("ca_task");
        const bestNode = await pickBestNode(env);
        const recalled = await recallCollectiveMemory(env, prompt);
        const now = nowSec();

        await env.SWARM_DB.prepare(
          `INSERT INTO swarm_tasks (task_id, user_id, platform, prompt, assigned_node_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`
        ).bind(taskId, userId, platform, prompt, bestNode?.node_id || null, now, now).run();

        return jsonResponse({
          ok: true,
          task_id: taskId,
          assigned_node: bestNode?.node_id || "pending_available_node",
          collective_memory_hits: recalled,
        }, 201);
      }

      if (path === "/api/tasks" && request.method === "GET") {
        const statusFilter = url.searchParams.get("status");
        let stmt = env.SWARM_DB.prepare("SELECT * FROM swarm_tasks ORDER BY created_at DESC LIMIT 40");
        if (statusFilter) {
          stmt = env.SWARM_DB.prepare(
            "SELECT * FROM swarm_tasks WHERE status = ? ORDER BY created_at DESC LIMIT 40"
          ).bind(statusFilter);
        }
        const { results } = await stmt.all();
        return jsonResponse({ tasks: results || [] });
      }

      if (path === "/api/tasks/poll" && request.method === "POST") {
        if (!checkAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
        const { node_id } = await request.json();
        if (!node_id) return jsonResponse({ error: "node_id required" }, 400);

        const task = await env.SWARM_DB.prepare(
          `SELECT * FROM swarm_tasks
           WHERE status = 'queued' AND (assigned_node_id = ? OR assigned_node_id IS NULL)
           ORDER BY created_at ASC LIMIT 1`
        ).bind(node_id).first();

        if (!task) return jsonResponse({ task: null });

        await env.SWARM_DB.prepare(
          "UPDATE swarm_tasks SET status = 'running', assigned_node_id = ?, updated_at = ? WHERE task_id = ?"
        ).bind(node_id, nowSec(), task.task_id).run();

        const memoryHints = await recallCollectiveMemory(env, task.prompt);
        return jsonResponse({ task, memory_hints: memoryHints });
      }

      if (path.startsWith("/api/tasks/") && path.endsWith("/request-approval") && request.method === "POST") {
        if (!checkAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
        const taskId = path.split("/")[3];
        const { action, observation_hash } = await request.json();

        await env.SWARM_DB.prepare(
          `UPDATE swarm_tasks
           SET status = 'awaiting_approval', pending_action_json = ?, observation_hash = ?, updated_at = ?
           WHERE task_id = ?`
        ).bind(JSON.stringify(action), observation_hash || "", nowSec(), taskId).run();

        return jsonResponse({ ok: true, status: "awaiting_approval", task_id: taskId });
      }

      if (path.startsWith("/api/tasks/") && path.endsWith("/decide") && request.method === "POST") {
        const taskId = path.split("/")[3];
        const { decision } = await request.json();
        const newStatus = decision === "approve" ? "queued" : "rejected";

        await env.SWARM_DB.prepare(
          "UPDATE swarm_tasks SET status = ?, updated_at = ? WHERE task_id = ?"
        ).bind(newStatus, nowSec(), taskId).run();

        return jsonResponse({ ok: true, task_id: taskId, status: newStatus });
      }

      if (path.startsWith("/api/tasks/") && path.endsWith("/complete") && request.method === "POST") {
        if (!checkAuth(request, env)) return jsonResponse({ error: "Unauthorized" }, 401);
        const taskId = path.split("/")[3];
        const { node_id, evidence, learned_playbook, topic_key } = await request.json();

        if (!evidence || Object.keys(evidence).length === 0) {
          return jsonResponse(
            { error: "C/A Evidence-Gated Violation: completion rejected without verified evidence payload." },
            422
          );
        }

        const evidenceStr = JSON.stringify(evidence);
        const proofHash = await sha256Hex(`${taskId}:${node_id}:${evidenceStr}`);
        const now = nowSec();

        await env.SWARM_DB.prepare(
          `UPDATE swarm_tasks
           SET status = 'completed', evidence_json = ?, evidence_sha256 = ?, updated_at = ?
           WHERE task_id = ?`
        ).bind(evidenceStr, proofHash, now, taskId).run();

        if (node_id) {
          await env.SWARM_DB.prepare(
            `UPDATE swarm_nodes
             SET tasks_completed = tasks_completed + 1,
                 reputation_score = MIN(10.0, reputation_score + 0.1)
             WHERE node_id = ?`
          ).bind(node_id).run();
        }

        if (learned_playbook && topic_key) {
          const memId = genId("ca_mem");
          const taskRow = await env.SWARM_DB.prepare(
            "SELECT prompt FROM swarm_tasks WHERE task_id = ?"
          ).bind(taskId).first();

          await env.SWARM_DB.prepare(
            `INSERT INTO collective_memory
             (memory_id, topic_key, task_pattern, verified_playbook, contributor_node_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            memId,
            String(topic_key).slice(0, 80),
            taskRow?.prompt || "",
            String(learned_playbook),
            node_id || "unknown",
            now,
            now
          ).run();
        }

        return jsonResponse({ ok: true, task_id: taskId, evidence_sha256: proofHash });
      }

      if (path === "/api/memory" && request.method === "GET") {
        const { results } = await env.SWARM_DB.prepare(
          "SELECT * FROM collective_memory ORDER BY confidence_score DESC, updated_at DESC LIMIT 30"
        ).all();
        return jsonResponse({ memory: results || [] });
      }

      if (path.startsWith("/webhook/") && request.method === "POST") {
        const platform = path.split("/")[2] || "generic";
        const payload = await request.json();

        let userId = "social_user";
        let prompt = "";

        if (platform === "telegram" && payload.message?.text) {
          userId = String(payload.message.from?.id || "tg_user");
          prompt = payload.message.text;
        } else if (platform === "discord" && payload.content) {
          userId = String(payload.author?.id || "dc_user");
          prompt = payload.content;
        } else {
          userId = String(payload.user_id || payload.sender || "ext_user");
          prompt = String(payload.text || payload.prompt || payload.message || "");
        }

        if (!prompt.trim()) return jsonResponse({ ok: true, ignored: true });

        const rl = await checkRateLimit(env, `${platform}:${userId}`);
        if (!rl.allowed) return jsonResponse({ ok: false, error: "Rate limited" }, 429);

        const taskId = genId("ca_task");
        const bestNode = await pickBestNode(env);
        const now = nowSec();

        await env.SWARM_DB.prepare(
          `INSERT INTO swarm_tasks (task_id, user_id, platform, prompt, assigned_node_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`
        ).bind(taskId, userId, platform, prompt.trim(), bestNode?.node_id || null, now, now).run();

        return jsonResponse({ ok: true, queued_task_id: taskId, platform });
      }

      return jsonResponse({ error: "Not Found", path }, 404);
    } catch (err) {
      return jsonResponse({ error: err.message || "Internal C/A Swarm Error" }, 500);
    }
  },
};
