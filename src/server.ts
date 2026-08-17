import { installTimestampedConsole } from "./logTimestamps.js";
import { serve } from "@hono/node-server";
import { loadConfig } from "./config.js";
import { IntelSphereClient } from "./intelsphere.js";
import { createApp } from "./app.js";
import dns from "node:dns";
import net from "node:net";

// First statement that runs: everything logged from here on carries a timestamp.
installTimestampedConsole();

// Node's Happy Eyeballs (autoSelectFamily) uses a short per-attempt connect
// timeout that mass-fails outbound fetches during concurrent bursts. Prefer
// IPv4 so connects get the normal OS timeout instead.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

const config = loadConfig();
const client = new IntelSphereClient(config);
const app = createApp(config, client);

// 127.0.0.1 only: the router holds your API key and performs no auth of its own,
// so binding wider would let anyone on the network spend your quota.
serve({ fetch: app.fetch, port: config.port, hostname: "127.0.0.1" }, (info) => {
  console.log(`claude-intelsphere-router listening on http://127.0.0.1:${info.port}`);
  if (!client.configured) {
    console.warn("[router] NO API KEY — set intelsphere.apiKey in config.local.json or INTELSPHERE_API_KEY");
  } else {
    console.log(`[router] provider order: ${client.providerOrder.join(" → ")}`);
  }
  // Provider names are case-sensitive, so a typo would otherwise show up only as
  // a failing request much later.
  if (client.unknownProviders.length) {
    console.warn(
      `[router] unknown provider name(s) in config, ignored: ${client.unknownProviders.join(", ")}`
    );
  }
  if (!client.providerOrder.length) {
    console.warn("[router] NO USABLE PROVIDERS — every name in intelsphere.providers was unrecognised");
  }
  console.log("Point Claude Code at it:");
  console.log(`  ANTHROPIC_BASE_URL=http://127.0.0.1:${info.port}`);
  console.log("  ANTHROPIC_AUTH_TOKEN=dummy");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => process.exit(0));
}
