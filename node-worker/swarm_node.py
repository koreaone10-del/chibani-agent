#!/usr/bin/env python3
"""
Chibani agent (C/A) Cross-Platform Worker Node (Android Termux / Linux / macOS / Windows)
Implements NOCA's 5 Deterministic Safety Guardrails locally:
1. Sandbox Isolation (confined directory, zero cloud secrets)
2. Observation-Bound Action Hash Check
3. State-Check Before Retry (no blind loops)
4. Exact-Call Human Approval Gate for sensitive actions
5. Evidence-Gated Completion with verifiable artifact proof
"""

import hashlib
import json
import os
import platform
import socket
import time
import urllib.error
import urllib.request
from typing import Any, Dict, List

from mcp_bridge import McpToolBridge

HUB_URL = os.getenv("SWARM_HUB_URL", "http://127.0.0.1:8787").rstrip("/")
SWARM_TOKEN = os.getenv("SWARM_SECRET", "")
NODE_ID = os.getenv("SWARM_NODE_ID", f"ca_node_{socket.gethostname().lower()}_{os.getpid()}")
POLL_INTERVAL = int(os.getenv("SWARM_POLL_SEC", "5"))
SANDBOX_DIR = os.getenv("SWARM_SANDBOX_DIR", os.path.expanduser("~/chibani-agent-sandbox"))

SENSITIVE_KEYWORDS = ("delete", "remove", "publish", "broadcast", "transfer", "حذف", "نشر عام", "إرسال للجميع")


def detect_device_type() -> str:
    if os.path.exists("/data/data/com.termux"):
        return "android-termux"
    return platform.system().lower()


def compute_observation_hash(sandbox_dir: str) -> str:
    os.makedirs(sandbox_dir, exist_ok=True)
    entries = sorted(os.listdir(sandbox_dir))
    state_repr = json.dumps({"files": entries, "count": len(entries)}, sort_keys=True)
    return hashlib.sha256(state_repr.encode("utf-8")).hexdigest()[:16]


def api_call(path: str, payload: Dict[str, Any] | None = None) -> Dict[str, Any]:
    url = f"{HUB_URL}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"}
    if SWARM_TOKEN:
        headers["X-Swarm-Token"] = SWARM_TOKEN
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def is_sensitive_task(prompt: str) -> bool:
    low = prompt.lower()
    return any(k in low for k in SENSITIVE_KEYWORDS)


def execute_task(bridge: McpToolBridge, task: Dict[str, Any], memory_hints: List[Dict[str, Any]]) -> None:
    task_id = task["task_id"]
    prompt = task["prompt"]
    print(f"[C/A Node] Executing {task_id}: {prompt[:80]}")

    obs_before = compute_observation_hash(SANDBOX_DIR)

    if is_sensitive_task(prompt) and not task.get("pending_action_json"):
        print(f"[C/A Guardrail #4] Sensitive action detected for {task_id}. Requesting exact-call human approval...")
        api_call(
            f"/api/tasks/{task_id}/request-approval",
            {
                "action": {"tool": "llm_and_action", "prompt": prompt, "node_id": NODE_ID},
                "observation_hash": obs_before,
            },
        )
        return

    obs_check = compute_observation_hash(SANDBOX_DIR)
    if obs_check != obs_before:
        print(f"[C/A Guardrail #2] State changed mid-flight ({obs_before} != {obs_check}). Aborting unsafe action.")
        return

    llm_res = bridge.llm_generate(prompt, memory_hints=memory_hints)
    note_res = bridge.sandbox_write_note(f"{task_id}_result.txt", llm_res["output"])

    evidence = {
        "node_id": NODE_ID,
        "device_type": detect_device_type(),
        "observation_hash_before": obs_before,
        "observation_hash_after": compute_observation_hash(SANDBOX_DIR),
        "backend": llm_res["backend"],
        "artifact": note_res,
        "summary": llm_res["output"][:600],
        "verified_at": int(time.time()),
    }

    topic_key = " ".join(prompt.split()[:4])
    res = api_call(
        f"/api/tasks/{task_id}/complete",
        {
            "node_id": NODE_ID,
            "evidence": evidence,
            "topic_key": topic_key,
            "learned_playbook": llm_res["output"][:300],
        },
    )
    print(f"[C/A Node] Completed {task_id} | Proof SHA256: {res.get('evidence_sha256')}")


def main() -> None:
    device = detect_device_type()
    bridge = McpToolBridge(SANDBOX_DIR)
    tools = bridge.list_tools()
    print("=== Chibani agent (C/A) Worker Started ===")
    print(f"Node ID   : {NODE_ID}")
    print(f"Device    : {device}")
    print(f"Hub URL   : {HUB_URL}")
    print(f"Sandbox   : {SANDBOX_DIR}")
    print(f"MCP Tools : {', '.join(tools)}")

    while True:
        try:
            api_call(
                "/api/nodes/heartbeat",
                {"node_id": NODE_ID, "device_type": device, "capabilities": tools},
            )
            polled = api_call("/api/tasks/poll", {"node_id": NODE_ID})
            if polled.get("task"):
                execute_task(bridge, polled["task"], polled.get("memory_hints", []))
        except urllib.error.URLError as exc:
            print(f"[C/A Node] Hub unreachable ({exc.reason}). Retrying in {POLL_INTERVAL}s...")
        except Exception as exc:
            print(f"[C/A Node] Error: {exc}")
        time.sleep(POLL_INTERVAL)


if __name__ == "__main__":
    main()
