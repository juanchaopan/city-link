import { createMemoryServer } from '@city-link/server/memory';
import { startApp } from './app';
import { createWebPlatform } from './platform/web';

const canvas = document.querySelector<HTMLCanvasElement>('#game');
if (!canvas) throw new Error('页面里没有 #game 画布');

const server = createMemoryServer({ now: () => Date.now() });
await startApp(
  createWebPlatform(
    canvas,
    (request) => server.call(request),
    (fileId) => server.readTerrainFile(fileId),
    {
      uploadCloudFile: (cloudPath, bytes) => server.uploadCloudFile(cloudPath, bytes),
      downloadCloudFile: (fileIdOrPath) => server.downloadCloudFile(fileIdOrPath),
    },
  ),
  { enableDemoStarterUtilities: true },
);
document.documentElement.dataset.ready = 'true';
