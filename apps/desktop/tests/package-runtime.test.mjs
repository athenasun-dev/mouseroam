// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { includeDependency } from '../package-runtime.mjs';

const desktop = new URL('../', import.meta.url);

// Keep the normal node --test command usable without VM flags. Do not run the app.
function parseModules(code) {
  const script = "import { runtimeFiles } from './package-runtime.mjs';\n" + code;
  return execFileSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', script],
    { cwd: desktop, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('runtime covers current processes, browser routes and declarations without build files', () => {
  const files = new Set(JSON.parse(parseModules('console.log(JSON.stringify(runtimeFiles()))')));
  for (const file of files) assert.ok(statSync(new URL('../../' + file, desktop)).isFile(), file);
  assert.ok(files.has('prototypes/dual-device-native/relay/peer.mjs'));
  for (const name of ['start.mjs', 'desktop-host.mjs', 'native/pet-render.mjs', 'native/KuroCat-LICENSE.txt',
    'pnpm-lock.yaml', 'package.json', 'ui/index.html', 'ui/desktop-setup.html']) {
    assert.ok(files.has('apps/desktop/' + name), name);
  }
  for (const server of ['desktop-host.mjs', 'status-server.mjs']) {
    const routes = readFileSync(new URL(server, desktop), 'utf8');
    for (const [, asset] of routes.matchAll(/['"]\/([\w-]+\.(?:css|mjs|png|jpg))['"]/g)) {
      assert.ok(files.has('apps/desktop/ui/' + asset), asset);
    }
  }
  for (const file of ['README.md', 'design-qa.md', 'version.mjs', 'package-runtime.mjs', 'native/localize.mjs']) {
    assert.ok(!files.has('apps/desktop/' + file), file);
  }
});

test('follow new transitive imports, skip commented imports, never evaluate application code', () => {
  const files = JSON.parse(parseModules(`
    const sources = {
      'apps/desktop/start.mjs': "import './added.mjs'; throw Error('must not execute');",
      'apps/desktop/added.mjs': "export * from './next.mjs'; // import './ignored.mjs'",
      'apps/desktop/next.mjs': "import './added.mjs';",
    };
    console.log(JSON.stringify(runtimeFiles(file => sources[file] || '')));
  `));
  assert.ok(files.includes('apps/desktop/next.mjs'));
  assert.ok(!files.includes('apps/desktop/ignored.mjs'));
});

test('fail before staging missing, out-of-scope or undeclared imports', () => {
  for (const [specifier, message] of [
    ['./missing.mjs', /missing module/], ['./tests/local.mjs', /outside runtime scope/],
    ['../../private.mjs', /outside runtime scope/], ['undeclared', /Undeclared runtime dependency/],
  ]) {
    assert.throws(() => parseModules(`
      runtimeFiles(file => {
        if (file === 'apps/desktop/missing.mjs') throw Error('missing module');
        return file === 'apps/desktop/start.mjs' ? "import '${specifier}'" : '';
      });
    `), message);
  }
});

test('filter pnpm metadata and shims at every package boundary', () => {
  for (const name of ['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json', '.package-map.json']) {
    assert.equal(includeDependency('node_modules/' + name), false);
    assert.equal(includeDependency('node_modules/pkg/node_modules/' + name), false);
  }
  assert.equal(includeDependency(fileURLToPath(new URL('native/KuroCat-LICENSE.txt', desktop))), true);
});

test('candidate verification rejects path aliases, replaced notices and dependency changes', () => {
  // Exercise the actual offline verifier with in-memory entries, without producing a ZIP.
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', String.raw`
import runpy, unittest, zipfile
v = runpy.run_path('verify-candidate.py')
case = unittest.TestCase()
seen = set()
def member(name):
    v['check_entry'](zipfile.ZipInfo(name), 'App/', seen)
member('App/Café')
for name in ('App/café', 'App/Cafe\u0301', 'App/../x', 'App//x', 'App/x.', 'App/x ',
             'App/x\x00.txt', 'App/x\n.txt', 'App/x:y', 'App/x\\y', 'app/other'):
    case.assertRaisesRegex(SystemExit, 'archive path', member, name)
case.assertRaisesRegex(SystemExit, 'WebView2-NOTICE', v['check_runtime'], 'WebView2-NOTICE.txt', b'not the SDK notice')
for platform in ('darwin-arm64', 'win32-x64-msvc'):
    case.assertRaisesRegex(SystemExit, 'dependency files', v['verify_dependencies'], platform, {'x/index.js':'0'*64})
`], { cwd: desktop });
});
