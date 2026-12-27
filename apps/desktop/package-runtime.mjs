// SPDX-License-Identifier: MPL-2.0
// Run with --experimental-vm-modules to read static ESM dependencies without executing the app.
import { constants, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const desktop = 'apps/desktop';
const relay = 'prototypes/dual-device-native/relay/peer.mjs';
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));

// Entry points started by a native host, fork, worker, relay process or HTML page.
// Register any new non-import entry points or dynamically loaded assets here.
const entries = [relay, ...[
  'desktop-host.mjs', 'start.mjs', 'native/pet-render.mjs',
  'ui/desktop-setup.mjs', 'ui/status.mjs',
].map(file => posix.join(desktop, file))];
const assets = [
  'package.json', 'pnpm-lock.yaml', 'ui/desktop-setup.html', 'ui/index.html',
  'ui/status.css', 'ui/dawn.jpg', 'ui/hardware.png', 'ui/mo.png', 'ui/cats.png',
  'native/kurocat-renderer.js', 'native/kurocat-spec.js', 'native/kurocat-black.json',
  'native/KuroCat-LICENSE.txt',
];

function source(file) {
  const path = join(root, file);
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) {
    throw Error('Runtime input must be a regular file: ' + file);
  }
  return path;
}

export function runtimeFiles(readModule = file => readFileSync(source(file), 'utf8')) {
  const files = new Set(assets.map(file => posix.join(desktop, file)));
  const { dependencies } = JSON.parse(readFileSync(source('apps/desktop/package.json')));
  const modules = new Set(entries);
  for (const file of modules) {
    if (file !== relay && !/^apps\/desktop\/(?:ui\/|native\/)?[\w-]+\.mjs$/.test(file)) {
      throw Error('Import outside runtime scope: ' + file);
    }
    const mod = new vm.SourceTextModule(readModule(file), { identifier: file });
    for (const specifier of mod.dependencySpecifiers) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        modules.add(posix.join(posix.dirname(file), specifier));
      } else if (specifier.startsWith('/') && file.startsWith('apps/desktop/ui/')) {
        modules.add(posix.join(desktop, 'ui', specifier));
      } else if (!isBuiltin(specifier) && !Object.hasOwn(dependencies, specifier)) {
        throw Error('Undeclared runtime dependency in ' + file + ': ' + specifier);
      }
    }
    files.add(file);
  }
  return [...files];
}

export function includeDependency(path) {
  // pnpm metadata and command shims can appear inside nested node_modules too.
  if (basename(dirname(path)) === 'node_modules' && basename(path).startsWith('.')) return false;
  const entry = lstatSync(path);
  if (!entry.isFile() && !entry.isDirectory()) throw Error('Unsafe dependency entry: ' + basename(path));
  return true;
}

function stage(tree, dependencies, platform) {
  for (const file of runtimeFiles()) {
    const target = join(tree, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source(file), target, constants.COPYFILE_EXCL);
  }
  const dest = join(tree, desktop, 'node_modules');
  cpSync(dependencies, dest, { recursive: true, force: false, errorOnExist: true, filter: includeDependency });
  const { dependencies: required } = JSON.parse(readFileSync(join(tree, desktop, 'package.json')));
  for (const name of Object.keys(required)) {
    if (!lstatSync(join(dest, name, 'package.json')).isFile()) throw Error('Missing module: ' + name);
  }
  const target = platform === 'macos' ? 'darwin-arm64' : 'win32-x64-msvc';
  const canvas = join(dest, '@napi-rs', 'canvas-' + target, 'skia.' + target + '.node');
  if (!lstatSync(canvas).isFile()) throw Error('Missing canvas binary: ' + relative(dest, canvas));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , tree, dependencies, platform] = process.argv;
  if (!tree || !dependencies || !['macos', 'windows'].includes(platform)) throw Error('Use package-field-test.sh');
  stage(tree, dependencies, platform);
}
