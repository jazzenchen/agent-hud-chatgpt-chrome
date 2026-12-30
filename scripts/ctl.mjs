#!/usr/bin/env node
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CTL_SOCK =
  process.env.CHATGPT_CTL_SOCK || path.join(os.homedir(), ".agent-hud", "bridges", "chatgpt-ctl.sock");

function printUsage() {
  console.error(`Usage:
  node scripts/ctl.mjs status
  node scripts/ctl.mjs send "<message text>" [--session <id>]
  node scripts/ctl.mjs start ["<initial message>"]
  node scripts/ctl.mjs interrupt [--session <id>]
  node scripts/ctl.mjs focus [--session <id>]`);
}

function parseArgs(argv) {
  const args = [];
  let sessionId = "";
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--session" || token === "-s") {
      sessionId = argv[i + 1] || "";
      i += 1;
    } else {
      args.push(token);
    }
  }
  return { command: args[0], rest: args.slice(1), sessionId };
}

function sendControl(payload) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: CTL_SOCK });
    let buf = "";

    client.on("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });

    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        client.end();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(new Error(`Invalid JSON response: ${err.message}`));
        }
      }
    });

    client.on("error", (err) => {
      reject(err);
    });
  });
}

async function main() {
  const { command, rest, sessionId } = parseArgs(process.argv.slice(2));
  if (!command || command === "-h" || command === "--help") {
    printUsage();
    process.exit(command ? 0 : 1);
  }

  let payload;
  const id = `ctl_${Date.now()}`;

  if (command === "status") {
    payload = { type: "status" };
  } else if (command === "send") {
    const text = rest.join(" ").trim();
    if (!text) {
      console.error("Error: send requires a non-empty message.");
      process.exit(1);
    }
    payload = {
      type: "command",
      id,
      action: "send_message",
      ...(sessionId ? { session_id: sessionId } : {}),
      text,
    };
  } else if (command === "start") {
    const text = rest.join(" ").trim();
    payload = {
      type: "command",
      id,
      action: "start_session",
      ...(text ? { text } : {}),
    };
  } else if (command === "interrupt") {
    payload = {
      type: "command",
      id,
      action: "interrupt",
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  } else if (command === "focus") {
    payload = {
      type: "command",
      id,
      action: "focus",
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  } else {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
  }

  try {
    const res = await sendControl(payload);
    console.log(JSON.stringify(res, null, 2));
    if (res && res.ok === false) {
      process.exit(1);
    }
  } catch (err) {
    console.error(`Failed to reach ${CTL_SOCK}: ${err.message}`);
    process.exit(1);
  }
}

await main();
