'use strict';

// No client source file may carry a compiler warning such as a duplicate
// object key (CORTEX-QUAL-002, v2.179.1).
//
// Message.jsx's row style had `transition` twice; the second silently won, so
// a released swipe snapped back instead of settling. Vite printed the warning
// on every build and nobody acted on it. This makes it a failing test instead.
//
// Counterfactual: the detector is first shown the same mistake in a snippet
// and must report it, so a passing run means "no warnings", not "the check
// stopped working".

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const esbuild = createRequire(path.join(root, 'client/package.json'))('esbuild');

const warningsOf = (source, sourcefile) =>
  esbuild.transformSync(source, { loader: 'jsx', sourcefile, logLevel: 'silent' }).warnings;

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(jsx?|mjs)$/.test(e.name) ? [path.join(dir, e.name)] : []);

test('client source compiles without warnings', async (t) => {
  await t.test('the detector reports a duplicate key (counterfactual)', () => {
    const w = warningsOf("const s = { transition: 'a', color: 'red', transition: 'b' };", 'snippet.jsx');
    assert.ok(w.some(x => x.id === 'duplicate-object-key'), JSON.stringify(w));
  });

  await t.test('no file under client/src has one', () => {
    const found = [];
    for (const file of walk(path.join(root, 'client/src'))) {
      for (const w of warningsOf(fs.readFileSync(file, 'utf8'), file)) {
        found.push(`${path.relative(root, file)}:${w.location?.line} ${w.id}: ${w.text}`);
      }
    }
    assert.deepEqual(found, [], found.join('\n'));
  });

  await t.test('the message row has one transition, and it animates a settling swipe', () => {
    const src = fs.readFileSync(path.join(root, 'client/src/components/messages/Message.jsx'), 'utf8');
    const row = src.slice(src.indexOf('className="cortex-msg-row"'));
    const start = row.indexOf('style={{');
    const style = row.slice(start, row.indexOf('\n        }}', start) + 11);
    assert.equal((style.match(/\n\s*transition:/g) || []).length, 1, style);
    assert.match(style, /swipe\.settling \? 'transform 180ms ease-out, background 0\.1s ease' : 'background 0\.1s ease'/);
  });
});
