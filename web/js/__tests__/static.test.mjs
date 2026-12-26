import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join, normalize } from 'node:path';
import { describe, it } from 'node:test';

import { VENDOR, WEB_DIR } from '#api/routes/web-assets.mjs';
import { PLATFORMS, PROVIDER_IDS } from '#config/constants.mjs';
import { EVENT_TYPES } from '#core/constants.mjs';
import {
  ACTIVE_STATES,
  AUTH_KINDS,
  CHAT_KINDS,
  JOB_STATES,
  PERSON_ACTIONS,
  PERSON_ROLES,
  SYSTEM_APPROVAL_KINDS,
  TOKEN_PERMISSIONS,
  USAGE_GROUPS,
} from '#services/constants.mjs';
import { effectivePermissions } from '#services/permissions.mjs';
import { apiCalls, importSpecifiers, webFiles } from '#test/web-sources.mjs';

/** @import * as WebConstants from '../lib/constants.mjs' */

const files = await webFiles();

/**
 * The constants the dashboard mirrors from the server.
 *
 * @returns {Promise<typeof WebConstants>} The exports of lib/constants.mjs
 */
const webConstants = () => import('../lib/constants.mjs');
const scripts = files.filter(
  entry => entry.file.endsWith('.mjs') && !entry.file.startsWith('vendor/')
);
const markup = files.filter(
  entry => entry.file.endsWith('.html') || entry.file.endsWith('.svg')
);

describe('dashboard sources (strict CSP)', () => {
  it('pages use the shared loading placeholders', () => {
    const pages = scripts.filter(({ file }) => file.startsWith('js/pages/'));
    assert.ok(pages.length);
    for (const { file, text } of pages) {
      assert.doesNotMatch(
        text,
        /\bsk-[a-z]+|class=[^>\n]*(?:skeleton|shimmer)|Loading(?:…|\.\.\.)|(?:function|const) Skeleton\w*/,
        file
      );
    }
  });

  it('reserves spinners for busy buttons and loading messages for screen readers', () => {
    for (const { file, text } of scripts) {
      if (!file.startsWith('js/') || file.startsWith('js/vendor/')) {
        continue;
      }
      const source = text
        .replaceAll(/<button\b[\s\S]*?<\/button>/g, button =>
          button.includes('aria-busy=')
            ? button.replaceAll('busy ? html`<${Spinner} />', '')
            : button
        )
        .replaceAll(
          /<\$\{(?:Skeleton(?:Card|Text|Row)|LoadingStatus)\}[\s\S]*?\/>/g,
          tag =>
            tag.replaceAll(
              /label=(?:"Loading[^"]*"|\$\{`Loading [^`]*`\})/g,
              ''
            )
        )
        .replaceAll(/\/\*[^]*?\*\//g, '');
      assert.doesNotMatch(
        source,
        /<\s*(?:\$\{\s*)?(?:Loading|Spinner)\b/,
        file
      );
      const withoutSpinnerDefinition =
        file === 'js/components/ui/spinner.mjs'
          ? source.replace(
              '<span class="spinner" aria-hidden="true"></span>',
              ''
            )
          : source;
      assert.doesNotMatch(
        withoutSpinnerDefinition,
        /class\s*=\s*["'][^"']*\bspinner\b/,
        file
      );
      if (
        file !== 'js/components/skeleton.mjs' &&
        file !== 'js/components/ui/data-table.mjs'
      ) {
        assert.doesNotMatch(source, /\bLoading\b/, file);
      }
    }
  });

  it('index.html has no inline script, style or event handler besides the import map placeholder', () => {
    const index = files.find(entry => entry.file === 'index.html');
    assert.ok(index, 'web/index.html exists');
    const scriptTags = [
      ...index.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi),
    ];
    assert.ok(scriptTags.length > 0);
    for (const [, attributes, body] of scriptTags) {
      assert.match(
        attributes,
        /\bsrc="\/ui\/[^"]+"/,
        'every script tag loads a file from /ui/'
      );
      assert.equal(body.trim(), '', 'script tags have no inline body');
    }
    assert.match(
      index.text,
      /<!--vespiary:importmap-->/,
      'the server injects the import map here'
    );
  });

  it('no markup carries inline styles, event handler attributes or javascript: URLs', () => {
    for (const { file, text } of markup) {
      assert.doesNotMatch(text, /<style\b/i, `${file}: <style> element`);
      assert.doesNotMatch(text, /\sstyle\s*=/i, `${file}: style attribute`);
      assert.doesNotMatch(
        text,
        /\son[a-z]+\s*=/i,
        `${file}: inline event handler`
      );
      assert.doesNotMatch(text, /javascript:/i, `${file}: javascript: URL`);
    }
  });

  it('templates never set inline styles or raw HTML, and nothing evaluates strings', () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(
        text,
        /\sstyle=\$\{|\sstyle="/,
        `${file}: inline style in a template (blocked by style-src 'self')`
      );
      assert.doesNotMatch(
        text,
        /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML/,
        `${file}: raw HTML`
      );
      assert.doesNotMatch(
        text,
        /\beval\(|new Function\(|setTimeout\(\s*["'`]/,
        `${file}: string evaluation`
      );
      assert.doesNotMatch(text, /javascript:/i, `${file}: javascript: URL`);
      assert.doesNotMatch(
        text,
        /https?:\/\/(?!localhost)[a-z0-9.-]+\.[a-z]{2,}\/[^\s"'`]*\.(?:m?js|css|woff2?)\b/i,
        `${file}: remote asset`
      );
    }
  });

  it('htm templates use no HTML entities (htm does not decode them)', () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(
        text,
        /&(?:lt|gt|amp|nbsp|quot|#\d+);/,
        `${file}: HTML entity in a template`
      );
    }
  });

  it('every relative import resolves to a file and every bare import is in the import map', () => {
    const mapped = new Set(
      VENDOR.flatMap(entry => (entry.specifier ? [entry.specifier] : []))
    );
    for (const { file, text } of scripts) {
      for (const specifier of importSpecifiers(text)) {
        if (specifier.startsWith('.')) {
          const target = normalize(join(WEB_DIR, dirname(file), specifier));
          assert.ok(existsSync(target), `${file}: ${specifier} does not exist`);
        } else {
          assert.ok(
            mapped.has(specifier),
            `${file}: bare import ${specifier} is not in the import map`
          );
        }
      }
    }
  });

  it('every API call uses a literal path, so it can be checked against the routes', () => {
    const { calls, dynamic } = apiCalls(files);
    assert.deepEqual(dynamic, [], 'api.* calls with a computed path');
    assert.ok(calls.length > 60, `found ${calls.length} API calls`);
    for (const call of calls) {
      assert.match(
        call.path,
        /^\/[a-z]/,
        `${call.file}:${call.line}: ${call.raw} is not an /api/v1 path`
      );
      assert.doesNotMatch(
        call.path,
        /^\/api\//,
        `${call.file}:${call.line}: paths are relative to /api/v1`
      );
    }
  });

  it('navigation targets all have a route', () => {
    const navigation = files.find(
      entry => entry.file === 'js/components/navigation.mjs'
    );
    const routes = files.find(entry => entry.file === 'js/routes.mjs');
    assert.ok(navigation && routes);
    const patterns = [
      ...routes.text.matchAll(/\[['"](\/[^'"]*)['"],\s*['"]/g),
    ].map(found => found[1]);
    const targets = [
      ...navigation.text.matchAll(/path: ['"](\/[^'"]*)['"]/g),
    ].map(found => found[1]);
    assert.ok(targets.length >= 10, 'the navigation lists the pages');
    for (const target of targets) {
      const ok = patterns.some(pattern => {
        const regex = new RegExp(
          `^${pattern.replaceAll(/:[a-z]+/gi, '[^/]+')}$`
        );
        return regex.test(target);
      });
      assert.ok(ok, `nav entry ${target} has no route in routes.mjs`);
    }
  });
});

/** Layout classes that make an element a flex or grid container. */
const LAYOUT_CLASSES = new Set([
  'row',
  'row-actions',
  'stack',
  'grid',
  'actions',
]);

describe('dashboard tables', () => {
  it('no table cell carries a layout class (a flex cell stops being a table cell and breaks its row)', () => {
    for (const { file, text } of scripts) {
      for (const found of text.matchAll(/<t[dh]\b[^>]*?\bclass="([^"]*)"/g)) {
        const layout = found[1]
          .split(/\s+/)
          .filter(name => LAYOUT_CLASSES.has(name));
        assert.deepEqual(
          layout,
          [],
          `${file}: ${found[0]}: wrap the content in a <div> instead`
        );
      }
      // DataTable column headers take their class from a column object, whose
      // literal is checked below; any other computed class would slip past.
      for (const found of text.matchAll(
        /<t[dh]\b[^>]*?\bclass=\$\{([^}]*)\}/g
      )) {
        assert.equal(
          found[1],
          'column.class',
          `${file}: ${found[0]}: a computed cell class escapes this check`
        );
      }
      for (const found of text.matchAll(
        /\{\s*label:[^{}]*\bclass:\s*'([^']*)'/g
      )) {
        assert.ok(
          !found[1].split(/\s+/).some(name => LAYOUT_CLASSES.has(name)),
          `${file}: column class '${found[1]}' makes its header a flex box`
        );
      }
    }
  });

  it('uses only small for compact controls', () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(
        text,
        /class="(?:[^"]* )?sm(?: |")|classes\([^)]*['"]sm['"]/,
        file
      );
    }
    for (const { file, text } of files.filter(entry =>
      entry.file.endsWith('.css')
    )) {
      assert.doesNotMatch(text, /\.sm\b/, file);
    }
  });

  it('every actions cell lays its buttons out in a .row-actions box', () => {
    const cells = scripts.flatMap(({ file, text }) =>
      [
        ...text.matchAll(
          /<td class="actions-cell"[^>]*>\s*(<[^\s>]+(?:\s+class="[^"]*")?)/g
        ),
      ].map(found => ({ file, next: found[1] }))
    );
    const shared = cells.filter(
      cell => cell.file === 'js/components/row-actions.mjs'
    );
    assert.equal(shared.length, 1, 'ActionsCell renders the actions cell');
    for (const { file, next } of cells) {
      if (next === '<${JobActions}') {
        continue;
      }
      assert.equal(next, '<div class="row-actions control-row"', file);
    }
    const jobActions = scripts.find(
      entry => entry.file === 'js/components/job-actions.mjs'
    );
    assert.match(
      jobActions?.text ?? '',
      /return html`<\$\{RowActions\} overflow=/,
      'JobActions renders its own .row-actions box'
    );
  });
});

/**
 * @param {string} specifier
 * @returns {string} The package name parsed from the locator.
 */
const packageOf = specifier =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

describe('vendored browser packages', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
  );
  const vendored = [...new Set(VENDOR.map(entry => packageOf(entry.resolve)))];

  it('every one is a direct dependency, so a strict package manager installs it where web.mjs resolves it', () => {
    for (const name of vendored) {
      assert.ok(
        manifest.dependencies[name],
        `${name} is not in package.json dependencies`
      );
    }
  });

  it("a vendored package's vendored dependencies are the copies it imports itself", () => {
    const server = new URL(import.meta.resolve('#api/routes/web.mjs'));
    for (const name of vendored) {
      const own = findPackageJSON(name, server);
      assert.ok(own, name);
      const { dependencies = {} } = JSON.parse(readFileSync(own, 'utf8'));
      for (const dependency of Object.keys(dependencies).filter(item =>
        vendored.includes(item)
      )) {
        assert.equal(
          findPackageJSON(dependency, import.meta.resolve(name)),
          findPackageJSON(dependency, server),
          `${name} imports another copy of ${dependency} than the one served under /vendor`
        );
      }
    }
  });
});

describe('dashboard boot', () => {
  it('the placeholder inside #app is cleared before the app mounts there', () => {
    const index = files.find(entry => entry.file === 'index.html');
    const main = files.find(entry => entry.file === 'js/main.mjs');
    assert.ok(index && main);
    assert.match(
      index.text,
      /<div id="app">\s*<div class="boot-shell"/,
      'the static shell skeleton sits inside #app'
    );
    assert.match(index.text, /class="boot-nav stack"/);
    assert.match(index.text, /class="boot-header"/);
    assert.doesNotMatch(index.text, /Loading Vespiary…/);
    const cleared = main.text.indexOf('root.replaceChildren()');
    assert.ok(
      cleared !== -1,
      'main.mjs empties #app (Preact keeps nodes it cannot reuse)'
    );
    assert.ok(
      cleared < main.text.indexOf('render(html`<${App} />`, root)'),
      'it is emptied before render'
    );
  });
});

describe('dashboard forms', () => {
  it('numeric fields never replace a typed value with a default (a typed 0 is meaningful)', () => {
    for (const { file, text } of scripts) {
      assert.doesNotMatch(
        text,
        /Number\([^)]*\)\s*\|\|/,
        `${file}: use numberInput() from lib/format.mjs`
      );
    }
  });
});

describe('dashboard constants mirror the server', () => {
  it('enums', async () => {
    const web = await webConstants();
    assert.deepEqual(web.EVENT_TYPES.toSorted(), [...EVENT_TYPES].toSorted());
    assert.deepEqual(web.JOB_STATES.toSorted(), [...JOB_STATES].toSorted());
    assert.deepEqual(
      web.ACTIVE_STATES.toSorted(),
      [...ACTIVE_STATES].toSorted()
    );
    assert.deepEqual(web.PERSON_ROLES, [...PERSON_ROLES]);
    assert.deepEqual(web.PERSON_ACTIONS, [...PERSON_ACTIONS]);
    assert.deepEqual(web.CHAT_KINDS, [...CHAT_KINDS]);
    for (const role of PERSON_ROLES) {
      assert.deepEqual(
        web.ROLE_ACTIONS[role],
        effectivePermissions({ roles: [role] }).actions,
        role
      );
    }
    assert.deepEqual(web.TOKEN_PERMISSIONS, [...TOKEN_PERMISSIONS]);
    assert.deepEqual(
      web.SYSTEM_APPROVAL_KINDS.toSorted(),
      [...SYSTEM_APPROVAL_KINDS].toSorted()
    );
    assert.deepEqual(web.AUTH_KINDS, [...AUTH_KINDS]);
    assert.deepEqual(web.USAGE_GROUPS.toSorted(), [...USAGE_GROUPS].toSorted());
    assert.deepEqual(
      web.PROVIDERS.map(provider => provider.id),
      [...PROVIDER_IDS]
    );
    assert.deepEqual(
      web.PLATFORMS.map(platform => platform.id),
      [...PLATFORMS]
    );
  });

  it('platform secret keys, group hints and pairing match the messaging adapters', async () => {
    const web = await webConstants();
    const { PLATFORM_SPECS } = await import('#messaging/platforms/index.mjs');
    for (const platform of web.PLATFORMS) {
      const spec =
        PLATFORM_SPECS[
          /** @type {keyof typeof PLATFORM_SPECS} */ (platform.id)
        ];
      assert.deepEqual(
        platform.secrets.map(secret => secret.key),
        spec.secrets,
        platform.id
      );
      assert.equal(platform.groupHint, spec.groupHint);
      assert.equal(platform.pairs, spec.pairs, platform.id);
    }
  });
});
