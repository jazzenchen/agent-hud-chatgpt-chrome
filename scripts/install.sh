#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
HOST_SCRIPT="${REPO_ROOT}/host/bridge.mjs"
WRAPPER_SCRIPT="${REPO_ROOT}/host/run-bridge.sh"
HOST_NAME="app.agenthud.chatgpt"
AGENT_ID="custom-chatgpt"
AGENT_NAME="ChatGPT"

EXT_ID="${1:-}"
if [[ -z "${EXT_ID}" ]]; then
  read -r -p "Enter your unpacked Chrome Extension ID (32 chars from chrome://extensions): " EXT_ID
fi

EXT_ID="$(echo "${EXT_ID}" | tr -d '[:space:]')"
if [[ -z "${EXT_ID}" ]]; then
  echo "Error: Chrome Extension ID is required." >&2
  exit 1
fi

if [[ ! "${EXT_ID}" =~ ^[a-p]{32}$ ]]; then
  echo "Warning: '${EXT_ID}' does not match the standard 32-character [a-p] Chrome Extension ID format. Continuing anyway." >&2
fi

if [[ ! -f "${HOST_SCRIPT}" ]]; then
  echo "Error: Host bridge script not found at ${HOST_SCRIPT}" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" || ! -x "${NODE_BIN}" ]]; then
  echo "Error: Node.js (>= 20) is required and must be on PATH." >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p 'Number(process.versions.node.split(".")[0])')"
if [[ "${NODE_MAJOR}" -lt 20 ]]; then
  echo "Error: Node.js >= 20 is required (found v${NODE_MAJOR} at ${NODE_BIN})." >&2
  exit 1
fi

chmod +x "${HOST_SCRIPT}"

cat > "${WRAPPER_SCRIPT}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec "${NODE_BIN}" "${HOST_SCRIPT}" "\$@"
EOF
chmod +x "${WRAPPER_SCRIPT}"

OS_NAME="$(uname -s)"
if [[ -n "${CHROME_NMH_DIR:-}" ]]; then
  NMH_DIR="${CHROME_NMH_DIR}"
elif [[ "${OS_NAME}" == "Darwin" ]]; then
  NMH_DIR="${HOME}/Library/Application Support/Google/Chrome/NativeMessagingHosts"
elif [[ "${OS_NAME}" == "Linux" ]]; then
  NMH_DIR="${HOME}/.config/google-chrome/NativeMessagingHosts"
else
  echo "Unsupported OS: ${OS_NAME}. Set CHROME_NMH_DIR manually." >&2
  exit 1
fi

mkdir -p "${NMH_DIR}"
MANIFEST_PATH="${NMH_DIR}/${HOST_NAME}.json"

cat > "${MANIFEST_PATH}" <<EOF
{
  "name": "${HOST_NAME}",
  "description": "Agent HUD Native Messaging bridge for ChatGPT (including Dot)",
  "path": "${WRAPPER_SCRIPT}",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://${EXT_ID}/"
  ]
}
EOF

echo "Generated Native Messaging wrapper: ${WRAPPER_SCRIPT} (using ${NODE_BIN})"
echo "Installed Native Messaging host manifest: ${MANIFEST_PATH}"

# Locate Agent HUD data directory and register custom-chatgpt in custom-agents.json if missing.
DATA_DIR=""
if [[ -n "${AGENTHUD_DATA_DIR:-}" ]]; then
  DATA_DIR="${AGENTHUD_DATA_DIR}"
elif [[ -n "${AGENT_HUD_DATA_DIR:-}" ]]; then
  DATA_DIR="${AGENT_HUD_DATA_DIR}"
elif [[ "${OS_NAME}" == "Darwin" ]]; then
  for candidate in \
    "${HOME}/Library/Application Support/app.agenthud.mac" \
    "${HOME}/Library/Application Support/app.agenthud.next" \
    "${HOME}/Library/Application Support/AgentHUD" \
    "${HOME}/Library/Application Support/AgentHUDPrivate"; do
    if [[ -d "${candidate}" ]]; then
      DATA_DIR="${candidate}"
      break
    fi
  done
  if [[ -z "${DATA_DIR}" ]]; then
    DATA_DIR="${HOME}/Library/Application Support/app.agenthud.mac"
  fi
else
  XDG_DATA="${XDG_DATA_HOME:-${HOME}/.local/share}"
  if [[ -d "${XDG_DATA}/app.agenthud.linux" ]]; then
    DATA_DIR="${XDG_DATA}/app.agenthud.linux"
  elif [[ -d "${XDG_DATA}/agent-hud" ]]; then
    DATA_DIR="${XDG_DATA}/agent-hud"
  else
    DATA_DIR="${XDG_DATA}/app.agenthud.linux"
  fi
fi

mkdir -p "${DATA_DIR}"
REGISTRY_PATH="${DATA_DIR}/custom-agents.json"

node - "${REGISTRY_PATH}" "${AGENT_ID}" "${AGENT_NAME}" <<'NODE'
const fs = require("fs");
const [registryPath, agentId, agentName] = process.argv.slice(2);

let data = {};
if (fs.existsSync(registryPath)) {
  const raw = fs.readFileSync(registryPath, "utf8").trim();
  if (raw) {
    data = JSON.parse(raw);
  }
}

if (!Object.prototype.hasOwnProperty.call(data, agentId)) {
  data[agentId] = agentName;
  fs.writeFileSync(registryPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  console.log(`Registered ${agentId} ("${agentName}") in ${registryPath}`);
} else {
  console.log(`${agentId} is already registered in ${registryPath}`);
}
NODE

echo "Done. Reload the extension in chrome://extensions and open https://chatgpt.com/"
