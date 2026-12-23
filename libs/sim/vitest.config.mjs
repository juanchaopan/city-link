import { defineConfig } from 'vitest/config';

const perfTests = 'src/**/*.perf.test.ts';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'], exclude: [perfTests] } },
      {
        // 量耗时的测试等其他测试全部跑完，再一个文件一个文件地跑，免得互相抢 CPU。
        test: {
          name: 'perf',
          include: [perfTests],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
