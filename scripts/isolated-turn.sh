#!/usr/bin/env bash
# One real embedded agent turn against a throwaway OpenClaw state dir, with this plugin in the memory
# slot, a loopback mock LLM, and capture into the scratch wing. Never touches ~/.openclaw.
# Usage: MEMPALACE_URL=https://.../mcp MEMPALACE_API_KEY=... scripts/isolated-turn.sh "prompt"
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d /tmp/mempalace-isolated-XXXX)
# Channel credentials in the environment would let bundled/installed channel plugins log in as a real
# bot. Scrub them all before starting anything.
for v in $(env | grep -iE '^(DISCORD|SLACK|TELEGRAM|CHANNELS_)' | cut -d= -f1); do unset "$v"; done
export HOME="$dir/home" OPENCLAW_STATE_DIR="$dir/state" OPENCLAW_CONFIG_PATH="$dir/state/openclaw.json"
export NO_PROXY=127.0.0.1,localhost,::1 MOCK_LLM_LOG="$dir/llm-requests.jsonl" MOCK_LLM_PORT=19878
mkdir -p "$HOME" "$OPENCLAW_STATE_DIR" "$dir/workspace"
cat > "$OPENCLAW_CONFIG_PATH" <<JSON
{
  "logging": { "file": "$dir/openclaw.log", "level": "debug" },
  "models": { "providers": { "mockllm": { "baseUrl": "http://127.0.0.1:19878/v1", "apiKey": "mock", "api": "openai-completions",
    "models": [{ "id": "m1", "name": "Mock", "reasoning": false, "input": ["text"], "contextWindow": 128000, "maxTokens": 4096,
                 "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } }] } } },
  "agents": { "defaults": { "model": { "primary": "mockllm/m1" }, "workspace": "$dir/workspace" } },
  "tools": { "alsoAllow": ["memory_recall", "memory_store"] },
  "plugins": {
    "load": { "paths": ["$repo"] },
    "slots": { "memory": "mempalace-memory" },
    "entries": { "mempalace-memory": { "enabled": true,
      "hooks": { "allowConversationAccess": true, "allowPromptInjection": true },
      "config": { "url": "${MEMPALACE_URL:?set MEMPALACE_URL}",
                  "apiKey": { "source": "env", "provider": "default", "id": "MEMPALACE_API_KEY" },
                  "archiveWing": "openclaw_plugin_test", "archiveRoom": "isolated-turn", "logLevel": "debug" } } }
  }
}
JSON
node "$repo/scripts/mock-llm.mjs" & llm=$!
trap 'kill $llm 2>/dev/null || true' EXIT
sleep 1
openclaw agent exec --config "$OPENCLAW_CONFIG_PATH" --state-dir "$OPENCLAW_STATE_DIR" --model mockllm/m1 \
  --cwd "$dir/workspace" --json "${1:-What did we decide about the MemPalace plugin rollout?}" > "$dir/result.json"
grep -o 'mempalace-memory: [^"]*' "$dir/openclaw.log" | grep -E 'auto-recall|captured' || true
grep -c '<mempalace-recall>' "$MOCK_LLM_LOG" | sed 's/^/requests with recall block: /'
echo "state: $dir (delete captured drawers from wing openclaw_plugin_test afterwards)"
