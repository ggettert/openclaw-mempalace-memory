#!/usr/bin/env bash
# One real embedded agent turn against a throwaway OpenClaw state dir, with this plugin in the memory
# slot, a loopback mock LLM, and capture into the scratch wing. Never touches ~/.openclaw.
# Usage: MEMPALACE_URL=https://.../mcp MEMPALACE_API_KEY=... [MEMPALACE_AUTH_SCHEME=x-api-key] scripts/isolated-turn.sh "prompt"
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d /tmp/mempalace-isolated-XXXX)
: "${MEMPALACE_URL:?set MEMPALACE_URL}" "${MEMPALACE_API_KEY:?set MEMPALACE_API_KEY}"
# Credentials in the environment would let bundled/installed channel and provider plugins log in as a
# real bot or account. Everything below runs under `env -i` with an explicit allow list; on top of
# that, any *_TOKEN/*_KEY/*_SECRET-style or channel variable is dropped even if allow-listed.
secret_like='(_TOKEN|_TOKENS|_KEY|_KEYS|_SECRET|_SECRETS|_PASSWORD|_PASS|_PAT|_CREDENTIALS?|_COOKIE|_AUTH|_ADMIN)$'
channel_like='^(DISCORD|SLACK|TELEGRAM|WHATSAPP|SIGNAL|MATRIX|FEISHU|LARK|LINE|MATTERMOST|MSTEAMS|TEAMS|GOOGLECHAT|IMESSAGE|BLUEBUBBLES|ZALO|NOSTR|TWITCH|IRC|WECHAT|QQ|NEXTCLOUD|SYNOLOGY|TLON|CHANNELS)_'
clean_env=()
for v in PATH LANG LC_ALL TERM TMPDIR NODE_OPTIONS NODE_EXTRA_CA_CERTS SSL_CERT_FILE HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; do
  [[ -n "${!v:-}" ]] || continue
  if [[ "$v" =~ $secret_like || "$v" =~ $channel_like ]]; then continue; fi
  clean_env+=("$v=${!v}")
done
clean_env+=(
  "HOME=$dir/home" "OPENCLAW_STATE_DIR=$dir/state" "OPENCLAW_CONFIG_PATH=$dir/state/openclaw.json"
  "NO_PROXY=127.0.0.1,localhost,::1" "no_proxy=127.0.0.1,localhost,::1"
  "MOCK_LLM_LOG=$dir/llm-requests.jsonl" "MOCK_LLM_PORT=19878"
  # The only credential the throwaway Gateway gets.
  "MEMPALACE_API_KEY=$MEMPALACE_API_KEY"
)
config="$dir/state/openclaw.json"
mkdir -p "$dir/home" "$dir/state" "$dir/workspace"
cat > "$config" <<JSON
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
      "config": { "url": "$MEMPALACE_URL",
                  "apiKey": { "source": "env", "provider": "default", "id": "MEMPALACE_API_KEY" },
                  "authScheme": "${MEMPALACE_AUTH_SCHEME:-bearer}",
                  "archiveWing": "openclaw_plugin_test", "archiveRoom": "isolated-turn", "logLevel": "debug" } } }
  }
}
JSON
env -i "${clean_env[@]}" node "$repo/scripts/mock-llm.mjs" & llm=$!
trap 'kill $llm 2>/dev/null || true' EXIT
sleep 1
env -i "${clean_env[@]}" openclaw agent exec --config "$config" --state-dir "$dir/state" --model mockllm/m1 \
  --cwd "$dir/workspace" --json "${1:-What did we decide about the MemPalace plugin rollout?}" > "$dir/result.json"
grep -o 'mempalace-memory: [^"]*' "$dir/openclaw.log" | grep -E 'auto-recall|captured' || true
grep -c '<mempalace-recall-' "$dir/llm-requests.jsonl" | sed 's/^/requests with recall block: /'
echo "state: $dir (delete captured drawers from wing openclaw_plugin_test afterwards)"
