import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import ts from 'typescript';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '..');
const packageRoot = join(root, 'packages');
const names = ['core', 'models', 'runtime-wllama', 'ocr', 'pdf'];
const args = process.argv.slice(2);
const keepDist = args.includes('--keep-dist');
const destination = resolve(
  args.find((arg) => !arg.startsWith('--')) ?? join(root, 'artifacts', 'libraries'),
);
const emitRoot = join(root, 'artifacts', 'library-emit');
const distPaths = names.map((name) => join(packageRoot, name, 'dist'));

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
}

function rewriteModulePaths(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const replacements = [];
  function visit(node) {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
          ? node.argument.literal
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
    if (specifier && ts.isStringLiteralLike(specifier) && /^\.\.?\//u.test(specifier.text)) {
      const path = specifier.text;
      const rewritten = path.endsWith('.ts')
        ? path.slice(0, -3) + '.js'
        : /\.[^/]+$/u.test(path)
          ? path
          : path + '.js';
      if (path !== rewritten) {
        replacements.push([specifier.getStart(source) + 1, specifier.getEnd() - 1, rewritten]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const [start, end, value] of replacements.sort((a, b) => b[0] - a[0])) {
    code = code.slice(0, start) + value + code.slice(end);
  }
  return code;
}

const config = ts.parseJsonConfigFileContent(
  {
    include: ['packages/*/src/**/*.ts'],
    compilerOptions: {
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ESNext', 'DOM', 'DOM.Iterable', 'WebWorker'],
      types: ['node', 'vite/client'],
      allowImportingTsExtensions: true,
      rewriteRelativeImportExtensions: true,
      declaration: true,
      strict: true,
      skipLibCheck: true,
      rootDir: packageRoot,
      outDir: emitRoot,
      noEmitOnError: true,
    },
  },
  ts.sys,
  root,
);
const compilation = ts.createProgram(config.fileNames, config.options);
const errors = [...config.errors, ...ts.getPreEmitDiagnostics(compilation)];
if (errors.length) {
  const host = {
    getCurrentDirectory: () => root,
    getCanonicalFileName: (name) => name,
    getNewLine: () => '\n',
  };
  throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, host));
}

run(process.execPath, ['scripts/verify-wllama.mjs']);
await mkdir(destination, { recursive: true });
for (const name of names) {
  await rm(join(packageRoot, name, 'dist'), { recursive: true, force: true });
}

const writes = [];
compilation.emit(undefined, (file, code) => {
  const [name, src, ...paths] = file.slice(emitRoot.length + 1).split(sep);
  if (!names.includes(name) || src !== 'src') throw new Error(`Unexpected emit path: ${file}`);
  if (name === 'models' && paths[0] === 'sha256-worker-factory.js') return;
  const path = join(packageRoot, name, 'dist', ...paths);
  writes.push(
    mkdir(dirname(path), { recursive: true }).then(() =>
      writeFile(path, rewriteModulePaths(file, code)),
    ),
  );
});
await Promise.all(writes);

const modelsDist = join(packageRoot, 'models', 'dist');
await build({
  root,
  configFile: false,
  publicDir: false,
  build: {
    outDir: modelsDist,
    emptyOutDir: false,
    lib: {
      entry: join(packageRoot, 'models', 'src', 'sha256-worker.ts'),
      name: 'SakuttoSha256',
      formats: ['iife'],
      fileName: () => 'sha256-worker.js',
    },
  },
});
await writeFile(
  join(modelsDist, 'sha256-worker-factory.js'),
  "export function createSha256Worker() { return new Worker(new URL('./sha256-worker.js', import.meta.url), { type: 'module' }); }\n",
);

async function copyAssets(name, source, files) {
  for (const relative of files) {
    const target = join(packageRoot, name, 'dist', 'assets', relative);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(source, relative), target);
  }
}

const wllama = join(root, 'vendor', 'wllama', 'dist');
await copyAssets('runtime-wllama', wllama, await readdir(wllama));
await copyAssets('ocr', join(root, 'public', 'ocr'), ['pp-ocrv6-chars.txt']);

const licenses = {
  models: [
    'PLaMo-Community-License-en.txt',
    'PLaMo-Community-License-ja.txt',
    'PaddleOCR-Apache-2.0.txt',
  ],
  'runtime-wllama': [
    'llama.cpp-LICENSE.txt',
    'wllama-LICENSE.txt',
    'emscripten-LICENSE.txt',
    'dawn-LICENSE.txt',
  ],
  ocr: ['warpocr-LICENSE.txt', 'PaddleOCR-Apache-2.0.txt'],
};
for (const name of names) {
  const folder = join(packageRoot, name);
  const notices = join(folder, 'dist', 'licenses');
  await mkdir(notices, { recursive: true });
  await copyFile(join(root, 'LICENSE'), join(notices, 'LICENSE'));
  for (const file of licenses[name] ?? []) {
    await copyFile(join(root, 'licenses', file), join(notices, file));
  }
  run('pnpm', ['--dir', folder, 'pack', '--pack-destination', destination]);
}

// The publish workflow runs pnpm publish from each package directory after this script.
if (!keepDist) {
  await Promise.all(distPaths.map((path) => rm(path, { recursive: true, force: true })));
}
