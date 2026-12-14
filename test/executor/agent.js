#!/usr/bin/env node
// The shared fake agent, but answering provider detection (`--version`, `auth status`) at once: detection runs the
// command with the job's environment, and a FAKE_AGENT_SLEEP_MS meant for the job would otherwise stall it.
const [first, second] = process.argv.slice(2);
if (first === "--version") {
  process.stdout.write("9.9.9 (fake)\n");
} else if (first === "auth" && second === "status") {
  process.stdout.write('{"loggedIn": true}\n');
} else {
  await import("../helpers/fake-agent.js");
}
