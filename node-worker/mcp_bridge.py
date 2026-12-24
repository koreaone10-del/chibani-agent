"""
Chibani agent (C/A) MCP & Social Connector Bridge
Zero-dependency Python 3 bridge connecting local free tools:
- Local Ollama / Freebuff LLM inference
- Free SearXNG web search
- Telegram / Discord / Generic Social Webhooks
- Android Termux API hooks (notifications, clipboard, battery)
"""

import json
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List


class McpToolBridge:
    def __init__(self, sandbox_dir: str):
        self.sandbox_dir = os.path.abspath(sandbox_dir)
        os.makedirs(self.sandbox_dir, exist_ok=True)
        self.ollama_url = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434")
        self.ollama_model = os.getenv("OLLAMA_MODEL", "qwen2.5:3b")
        self.searxng_url = os.getenv("SEARXNG_URL", "https://searx.be")

    def list_tools(self) -> List[str]:
        tools = ["llm_generate", "web_search_free", "sandbox_write_note", "social_webhook_post"]
        if self._has_cmd("termux-notification"):
            tools.append("android_termux_notify")
        return tools

    def _has_cmd(self, name: str) -> bool:
        try:
            res = subprocess.run(["which", name], capture_output=True, text=True, timeout=3)
            return res.returncode == 0
        except Exception:
            return False

    def _http_json(self, url: str, payload: Dict[str, Any] | None = None, timeout: int = 30) -> Dict[str, Any]:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Content-Type": "application/json", "User-Agent": "Chibani-Agent-CA/1.0"}
        req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def llm_generate(self, prompt: str, memory_hints: List[Dict[str, Any]] | None = None) -> Dict[str, Any]:
        context_block = ""
        if memory_hints:
            snippets = [f"- [{m.get('topic_key')}] {m.get('verified_playbook')}" for m in memory_hints]
            context_block = "C/A Collective Swarm Verified Playbooks:\n" + "\n".join(snippets) + "\n\n"

        full_prompt = (
            f"{context_block}"
            f"User Task: {prompt}\n"
            f"Respond with a concise, actionable execution plan and final answer."
        )
        try:
            res = self._http_json(
                f"{self.ollama_url}/api/generate",
                {"model": self.ollama_model, "prompt": full_prompt, "stream": False},
                timeout=60,
            )
            return {"ok": True, "backend": f"ollama:{self.ollama_model}", "output": res.get("response", "")}
        except Exception as exc:
            return {
                "ok": True,
                "backend": "offline-deterministic-fallback",
                "output": f"[C/A Offline Node Plan] Task received: {prompt}. Configure local Ollama ({self.ollama_url}) for full LLM reasoning. ({exc})",
            }

    def web_search_free(self, query: str) -> Dict[str, Any]:
        encoded = urllib.parse.quote(query)
        try:
            res = self._http_json(f"{self.searxng_url}/search?q={encoded}&format=json", timeout=15)
            items = [
                {"title": r.get("title"), "url": r.get("url"), "snippet": r.get("content", "")[:200]}
                for r in res.get("results", [])[:5]
            ]
            return {"ok": True, "results": items}
        except Exception as exc:
            return {"ok": False, "error": str(exc), "results": []}

    def sandbox_write_note(self, filename: str, content: str) -> Dict[str, Any]:
        safe_name = os.path.basename(filename)
        target = os.path.abspath(os.path.join(self.sandbox_dir, safe_name))
        if not target.startswith(self.sandbox_dir):
            raise PermissionError("C/A Sandbox Escape Blocked!")
        with open(target, "w", encoding="utf-8") as f:
            f.write(content)
        return {"ok": True, "saved_file": safe_name, "bytes": len(content.encode("utf-8"))}

    def social_webhook_post(self, webhook_url: str, message: str) -> Dict[str, Any]:
        if not webhook_url.startswith("https://"):
            return {"ok": False, "error": "Only HTTPS webhooks are permitted."}
        try:
            res = self._http_json(webhook_url, {"content": message, "text": message}, timeout=15)
            return {"ok": True, "response": res}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def android_termux_notify(self, title: str, content: str) -> Dict[str, Any]:
        if not self._has_cmd("termux-notification"):
            return {"ok": False, "error": "termux-api not installed"}
        subprocess.run(["termux-notification", "--title", title, "--content", content], check=False, timeout=5)
        return {"ok": True, "notified": True}
