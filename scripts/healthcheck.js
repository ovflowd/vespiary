#!/usr/bin/env node
// Container health check. It asks the daemon over its unix socket, so it works whatever `listen.host` is, and it
// needs neither curl nor a token: `/healthz` is public, and the socket is only reachable from inside the container.
// The socket path comes from the same bootstrap config the daemon reads, so `home:` or `socket:` there moves both.
import { request } from "node:http";

import { loadBootstrapConfig } from "../src/config/bootstrap.js";

const { socket } = await loadBootstrapConfig();

const req = request({ socketPath: socket, path: "/healthz", method: "GET", timeout: 4000 }, (res) => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.on("timeout", () => req.destroy(new Error("timed out")));
req.on("error", () => {
  process.exitCode = 1;
});
req.end();
