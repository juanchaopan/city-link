/**
 * 探针 #24 构建脚本：复用仓库内已安装的 esbuild 分别打包 Node 基线、网页版探针与微信小游戏探针。
 * 用法：
 *   node spikes/phone-perf/build.mjs node
 *   node spikes/phone-perf/build.mjs client
 *   node spikes/phone-perf/build.mjs all
 */

import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const esbuild = require(path.resolve('apps/server/node_modules/esbuild'));

const ROOT = process.cwd();
const SPIKE_DIR = path.resolve(ROOT, 'spikes/phone-perf');
const MODE = process.argv[2] ?? 'all';

const workspaceAliasPlugin = {
  name: 'workspace-alias',
  setup(build) {
    const map = {
      '@city-link/protocol': path.resolve(ROOT, 'libs/protocol/src/index.ts'),
      '@city-link/sim': path.resolve(ROOT, 'libs/sim/src/index.ts'),
      '@city-link/terrain': path.resolve(ROOT, 'libs/terrain/src/index.ts'),
      '@city-link/terrain/codec': path.resolve(ROOT, 'libs/terrain/src/codec.ts'),
    };
    build.onResolve({ filter: /^@city-link\// }, (args) => {
      const target = map[args.path];
      if (target) return { path: target };
      return null;
    });
  },
};

async function buildNode() {
  const outDir = path.join(SPIKE_DIR, 'dist/node');
  mkdirSync(outDir, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(SPIKE_DIR, 'src/bench-node-entry.ts')],
    outfile: path.join(outDir, 'bench.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    nodePaths: [
      path.resolve(ROOT, 'libs/sim/node_modules'),
      path.resolve(ROOT, 'libs/protocol/node_modules'),
      path.resolve(ROOT, 'libs/terrain/node_modules'),
      path.resolve(ROOT, 'apps/client/node_modules'),
    ],
    plugins: [workspaceAliasPlugin],
  });
  console.log('Node 基线构建完成：spikes/phone-perf/dist/node/bench.mjs');
}

async function buildClient() {
  const wechatConfig = JSON.parse(
    readFileSync(path.resolve(ROOT, 'apps/client/config/wechat.json'), 'utf8'),
  );
  const nodePaths = [
    path.resolve(ROOT, 'apps/client/node_modules'),
    path.resolve(ROOT, 'libs/sim/node_modules'),
    path.resolve(ROOT, 'libs/protocol/node_modules'),
    path.resolve(ROOT, 'libs/terrain/node_modules'),
  ];

  // 1. 网页版探针
  const webDir = path.join(SPIKE_DIR, 'dist/web');
  mkdirSync(webDir, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(SPIKE_DIR, 'src/entry-web.ts')],
    outfile: path.join(webDir, 'bundle.js'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    nodePaths,
    plugins: [workspaceAliasPlugin],
  });
  copyFileSync(path.join(SPIKE_DIR, 'workers/web-worker.js'), path.join(webDir, 'web-worker.js'));
  writeFileSync(
    path.join(webDir, 'index.html'),
    `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
    <title>CityLink #24 性能与跨引擎一致性探针</title>
    <style>
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0f172a; touch-action: none; }
      canvas { display: block; width: 100%; height: 100%; touch-action: none; }
    </style>
  </head>
  <body>
    <script src="./bundle.js"></script>
  </body>
</html>
`,
    'utf8',
  );
  console.log('网页版探针构建完成：spikes/phone-perf/dist/web/index.html');

  // 2. 微信小游戏真机探针
  const wxDir = path.join(SPIKE_DIR, 'dist/wx');
  const wxWorkerDir = path.join(wxDir, 'workers');
  mkdirSync(wxWorkerDir, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(SPIKE_DIR, 'src/entry-wx.ts')],
    outfile: path.join(wxDir, 'game.js'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2018',
    minify: true,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    nodePaths,
    plugins: [workspaceAliasPlugin],
  });
  copyFileSync(
    path.join(SPIKE_DIR, 'workers/sim-worker.js'),
    path.join(wxWorkerDir, 'sim-worker.js'),
  );
  writeFileSync(
    path.join(wxDir, 'game.json'),
    `${JSON.stringify(
      {
        deviceOrientation: 'portrait',
        iOSHighPerformance: true,
        showStatusBar: false,
        workers: 'workers',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    path.join(wxDir, 'project.config.json'),
    `${JSON.stringify(
      {
        appid: wechatConfig.appId,
        compileType: 'game',
        projectname: 'city-link-spike-24',
        setting: {
          es6: false,
          minified: false,
          urlCheck: false,
          enhance: false,
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const gameJsBytes = statSync(path.join(wxDir, 'game.js')).size;
  const workerBytes = statSync(path.join(wxWorkerDir, 'sim-worker.js')).size;
  console.log(
    `微信探针构建完成：spikes/phone-perf/dist/wx/（game.js ${(gameJsBytes / 1024).toFixed(1)} KB + worker ${(workerBytes / 1024).toFixed(1)} KB）`,
  );
}

if (MODE === 'node') {
  await buildNode();
} else if (MODE === 'client') {
  await buildClient();
} else {
  await buildNode();
  await buildClient();
}
