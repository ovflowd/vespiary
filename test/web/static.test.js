import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, normalize } from "node:path";
import { describe, test } from "node:test";

import { VENDOR, WEB_DIR } from "../../src/api/routes/web.js";
import { PLATFORMS, PROVIDER_IDS } from "../../src/config/settings.js";
import { EVENT_TYPES } from "../../src/core/events.js";
import { AUTH_KINDS } from "../../src/services/accounts.js";
import { ACTIVE_STATES, JOB_STATES } from "../../src/services/job-model.js";
import { PERSON_ROLES } from "../../src/services/people.js";
import { TOKEN_ROLES } from "../../src/services/tokens.js";
import { USAGE_GROUPS } from "../../src/services/usage.js";
import { apiCalls, importSpecifiers, webFiles } from "./sources.js";

const files = await webFiles();

async function webConstants() {
  const constants = await import("../../web/js/lib/constants.js");
  const live = await import("../../web/js/lib/live.js");
  return { ...constants, EVENT_TYPES: live.EVENT_TYPES };
}
const scripts = files.filter((entry) => entry.file.endsWith(".js"));
const markup = files.filter((entry) => entry.file.endsWith(".html") || entry.file.endsWith(".svg"));

describe("dashboard sources (strict CSP)", () => {
  test("index.html has no inline script, style or event handler besides the import map placeholder", () => {
    const index = files.find((entry) => entry.file === "index.html");
    assert.ok(index, "web/index.html exists");
    const scriptTags = [...index.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptTags.length > 0);
    for (const [, attributes, body] of scriptTags) {
      assert.match(attributes, /\bsrc="\/ui\/[^"]+"/, "every script tag loads a file from /ui/");
      assert.equal(body.trim(), "", "script tags have no inline body");
    }
    assert.match(index.text, /<!--vespiary:importmap-->/, "the server injects the import map here");
  });

  test("no markup carries inline styles, event handler attributes or javascript: URLs", () => {
    for (const { file, text } of markup) {
      assert.doesNotMatch(text, /<style\b/i, `${file}: <style> element`);
      assert.doesNotMatch(text, /\sstyle\s*=/i, `${file}: style attribute`);
      assert.doesNotMatch(text, /\son[a-z]+\s*=/i, `${file}: inline event handler`);
      assert.doesNotMatch(text, /javascript:/i, `${file}: javascript: URL`);
    }
  });

  test("templates never set inline styles or raw HTML, and nothing evaluates strings", () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(
        text,
        /\sstyle=\$\{|\sstyle="/,
        `${file}: inline style in a template (blocked by style-src 'self')`,
      );
      assert.doesNotMatch(
        text,
        /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML/,
        `${file}: raw HTML`,
      );
      assert.doesNotMatch(text, /\beval\(|new Function\(|setTimeout\(\s*["'`]/, `${file}: string evaluation`);
      assert.doesNotMatch(text, /javascript:/i, `${file}: javascript: URL`);
      assert.doesNotMatch(
        text,
        /https?:\/\/(?!localhost)[a-z0-9.-]+\.[a-z]{2,}\/[^\s"'`]*\.(?:js|css|woff2?)\b/i,
        `${file}: remote asset`,
      );
    }
  });

  test("htm templates use no HTML entities (htm does not decode them)", () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(text, /&(?:lt|gt|amp|nbsp|quot|#\d+);/, `${file}: HTML entity in a template`);
    }
  });

  test("every relative import resolves to a file and every bare import is in the import map", () => {
    const mapped = new Set(VENDOR.flatMap((entry) => (entry.specifier ? [entry.specifier] : [])));
    for (const { file, text } of scripts) {
      for (const specifier of importSpecifiers(text)) {
        if (specifier.startsWith(".")) {
          const target = normalize(join(WEB_DIR, dirname(file), specifier));
          assert.ok(existsSync(target), `${file}: ${specifier} does not exist`);
        } else {
          assert.ok(mapped.has(specifier), `${file}: bare import ${specifier} is not in the import map`);
        }
      }
    }
  });

  test("every API call uses a literal path, so it can be checked against the routes", () => {
    const { calls, dynamic } = apiCalls(files);
    assert.deepEqual(dynamic, [], "api.* calls with a computed path");
    assert.ok(calls.length > 60, `found ${calls.length} API calls`);
    for (const call of calls) {
      assert.match(call.path, /^\/[a-z]/, `${call.file}:${call.line}: ${call.raw} is not an /api/v1 path`);
      assert.doesNotMatch(call.path, /^\/api\//, `${call.file}:${call.line}: paths are relative to /api/v1`);
    }
  });

  test("navigation targets all have a route", () => {
    const layout = files.find((entry) => entry.file === "js/components/layout.js");
    const main = files.find((entry) => entry.file === "js/main.js");
    assert.ok(layout && main);
    const patterns = [...main.text.matchAll(/\["(\/[^"]*)", "/g)].map((found) => found[1]);
    const targets = [...layout.text.matchAll(/path: "(\/[^"]*)"/g)].map((found) => found[1]);
    assert.ok(targets.length >= 10, "the navigation lists the pages");
    for (const target of targets) {
      const ok = patterns.some((pattern) => {
        const regex = new RegExp(`^${pattern.replace(/:[a-z]+/gi, "[^/]+")}$`);
        return regex.test(target);
      });
      assert.ok(ok, `nav entry ${target} has no route in main.js`);
    }
  });
});

/** @param {string} specifier */
const packageOf = (specifier) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

describe("vendored browser packages", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const vendored = [...new Set(VENDOR.map((entry) => packageOf(entry.resolve)))];

  test("every one is a direct dependency, so a strict package manager installs it where web.js resolves it", () => {
    for (const name of vendored) assert.ok(manifest.dependencies[name], `${name} is not in package.json dependencies`);
  });

  test("a vendored package's vendored dependencies are the copies it imports itself", () => {
    const server = new URL("../../src/api/routes/web.js", import.meta.url);
    for (const name of vendored) {
      const own = findPackageJSON(name, server);
      assert.ok(own, name);
      const { dependencies = {} } = JSON.parse(readFileSync(own, "utf8"));
      for (const dependency of Object.keys(dependencies).filter((item) => vendored.includes(item))) {
        assert.equal(
          findPackageJSON(dependency, import.meta.resolve(name)),
          findPackageJSON(dependency, server),
          `${name} imports another copy of ${dependency} than the one served under /vendor`,
        );
      }
    }
  });
});

describe("dashboard boot", () => {
  test("the placeholder inside #app is cleared before the app mounts there", () => {
    const index = files.find((entry) => entry.file === "index.html");
    const main = files.find((entry) => entry.file === "js/main.js");
    assert.ok(index && main);
    assert.match(index.text, /<div id="app">\s*<p class="boot">/, "the boot text sits inside #app");
    const cleared = main.text.indexOf("root.replaceChildren()");
    assert.ok(cleared !== -1, "main.js empties #app (Preact keeps nodes it cannot reuse)");
    assert.ok(cleared < main.text.indexOf("render(html`<${App} />`, root)"), "it is emptied before render");
  });
});

describe("dashboard forms", () => {
  test("numeric fields never replace a typed value with a default (a typed 0 is meaningful)", () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(text, /Number\([^)]*\)\s*\|\|/, `${file}: use numberInput() from lib/format.js`);
    }
  });
});

describe("dashboard constants mirror the server", () => {
  test("enums", async () => {
    const web = await webConstants();
    assert.deepEqual(web.EVENT_TYPES.toSorted(), [...EVENT_TYPES].toSorted());
    assert.deepEqual(web.JOB_STATES.toSorted(), [...JOB_STATES].toSorted());
    assert.deepEqual(web.ACTIVE_STATES.toSorted(), [...ACTIVE_STATES].toSorted());
    assert.deepEqual(web.PERSON_ROLES, [...PERSON_ROLES]);
    assert.deepEqual(web.TOKEN_ROLES, [...TOKEN_ROLES]);
    assert.deepEqual(web.AUTH_KINDS, [...AUTH_KINDS]);
    assert.deepEqual(web.USAGE_GROUPS.toSorted(), [...USAGE_GROUPS].toSorted());
    assert.deepEqual(
      web.PROVIDERS.map((provider) => provider.id),
      [...PROVIDER_IDS],
    );
    assert.deepEqual(
      web.PLATFORMS.map((platform) => platform.id),
      [...PLATFORMS],
    );
  });

  test("platform secret keys match what the messaging adapters require", async () => {
    const web = await webConstants();
    const { PLATFORM_SPECS } = await import("../../src/messaging/platforms/index.js");
    for (const platform of web.PLATFORMS) {
      assert.deepEqual(
        platform.secrets.map((secret) => secret.key),
        PLATFORM_SPECS[/** @type {keyof typeof PLATFORM_SPECS} */ (platform.id)].secrets,
        platform.id,
      );
      assert.equal(
        platform.groupHint,
        PLATFORM_SPECS[/** @type {keyof typeof PLATFORM_SPECS} */ (platform.id)].groupHint,
      );
    }
  });
});
