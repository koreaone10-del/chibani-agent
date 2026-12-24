-- Chibani agent (C/A) Collective Swarm Database (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS swarm_nodes (
    node_id TEXT PRIMARY KEY,
    device_type TEXT NOT NULL, -- 'android-termux', 'linux', 'windows', 'macos', 'browser'
    capabilities TEXT NOT NULL, -- JSON array e.g. ["ollama", "searxng", "telegram", "mcp"]
    reputation_score REAL DEFAULT 1.0,
    tasks_completed INTEGER DEFAULT 0,
    status TEXT DEFAULT 'online',
    last_heartbeat INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS swarm_tasks (
    task_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    platform TEXT NOT NULL, -- 'dashboard', 'telegram', 'discord', 'whatsapp', 'x', 'mcp'
    prompt TEXT NOT NULL,
    assigned_node_id TEXT,
    status TEXT DEFAULT 'queued', -- 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'rejected'
    observation_hash TEXT,
    pending_action_json TEXT, -- Exact-Call Approval payload
    evidence_json TEXT,       -- Evidence-Gated completion proof
    evidence_sha256 TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS collective_memory (
    memory_id TEXT PRIMARY KEY,
    topic_key TEXT NOT NULL,
    task_pattern TEXT NOT NULL,
    verified_playbook TEXT NOT NULL,
    contributor_node_id TEXT NOT NULL,
    success_count INTEGER DEFAULT 1,
    confidence_score REAL DEFAULT 0.85,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON swarm_tasks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_topic ON collective_memory(topic_key, confidence_score DESC);
CREATE INDEX IF NOT EXISTS idx_nodes_status ON swarm_nodes(status, reputation_score DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
    user_key TEXT PRIMARY KEY,
    last_request_ts INTEGER NOT NULL,
    active_count INTEGER DEFAULT 0
);
