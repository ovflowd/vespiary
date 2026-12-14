import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { AGENT_NAMES } from "../../src/cli/installers.js";
import { humanize, mebibytes } from "../../web/js/components/schema-form.js";
import { INSTALLABLE_AGENTS } from "../../web/js/lib/constants.js";
import { actorLabel, numberInput } from "../../web/js/lib/format.js";
import { withJobs } from "../../web/js/lib/node-stats.js";
import { passkeySupportProblem } from "../../web/js/lib/session.js";

/**
 * @param {{ secure?: boolean, hostname?: string, port?: string, protocol?: string, webauthn?: boolean }} options
 * @returns {any}
 */
const scope = ({ secure = true, hostname = "localhost", port = "", protocol = "http:", webauthn = true }) => ({
  isSecureContext: secure,
  location: { hostname, port, protocol },
  PublicKeyCredential: webauthn ? class {} : undefined,
});

describe("numeric form fields", () => {
  test("a typed 0 stays 0 instead of falling back", () => {
    assert.equal(numberInput("0", 3), 0);
    assert.equal(numberInput(" 12 ", 3), 12);
  });

  test("only a blank field takes the fallback", () => {
    assert.equal(numberInput("", 3), 3);
    assert.equal(numberInput("  ", 3), 3);
  });

  test("an invalid value reaches the server's validation unchanged", () => {
    assert.equal(numberInput("1.5", 3), 1.5);
    assert.equal(numberInput("-1", 3), -1);
  });
});

describe("passkey support notice", () => {
  test("the tunnel hint uses the port the dashboard is served on", () => {
    const problem = passkeySupportProblem(scope({ secure: false, hostname: "myhost", port: "8080" }));
    assert.match(problem ?? "", /http:\/\/localhost:8080\)/);
    assert.doesNotMatch(problem ?? "", /7700/);
  });

  test("without a port in the URL the hint has none either", () => {
    const problem = passkeySupportProblem(scope({ secure: false, hostname: "myhost" }));
    assert.match(problem ?? "", /http:\/\/localhost\)/);
  });

  test("an IP address and a browser without WebAuthn are explained, a secure host name is fine", () => {
    assert.match(passkeySupportProblem(scope({ hostname: "127.0.0.1", port: "7701" })) ?? "", /localhost:7701 instead/);
    assert.match(passkeySupportProblem(scope({ webauthn: false })) ?? "", /does not support passkeys/);
    assert.equal(passkeySupportProblem(scope({})), null);
  });
});

describe("nodes", () => {
  test("each node gets the jobs it holds, and none of another node's", () => {
    const nodes = withJobs(
      [{ id: "n1" }, { id: "n2" }, { id: "n3" }],
      [
        { id: "j1", leaseNode: "n1" },
        { id: "j2", leaseNode: "n2" },
        { id: "j3", leaseNode: "n1" },
        { id: "j4", leaseNode: null },
      ],
    );
    assert.deepEqual(
      nodes.map((node) => [node.id, node.jobs.map((job) => job.id)]),
      [
        ["n1", ["j1", "j3"]],
        ["n2", ["j2"]],
        ["n3", []],
      ],
    );
  });
});

describe("labels", () => {
  test("settings keys read as words", () => {
    assert.equal(humanize("apiKey"), "API Key");
    assert.equal(humanize("openai"), "OpenAI");
    assert.equal(humanize("opencode"), "OpenCode");
    assert.equal(humanize("diskPressurePct"), "Disk Pressure (%)");
    assert.equal(humanize("instance"), "Instance");
  });

  test("byte counts are shown and entered in MiB", () => {
    assert.equal(mebibytes.show(15_728_640), "15");
    assert.equal(mebibytes.parse("15"), 15_728_640);
    assert.equal(mebibytes.parse(mebibytes.show(1_500_000)), 1_499_464);
    assert.equal(mebibytes.show(null), "");
  });

  test("the signed-in passkey shows by its label", () => {
    assert.equal(actorLabel("passkey:Linux PC"), "Linux PC");
    assert.equal(actorLabel("token:ci"), "token:ci");
    assert.equal(actorLabel(undefined), "");
  });

  test("the install hint offers exactly the agents the installer knows", () => {
    assert.deepEqual(INSTALLABLE_AGENTS, AGENT_NAMES);
  });
});
