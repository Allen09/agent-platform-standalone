import { defineConfig, devices } from '@playwright/test';

/**
 * 浏览器 E2E（Playwright）。
 *
 * 前置：`pnpm build:standalone`（webServer 启动 standalone 产物，端口默认 3101）。
 * 运行：`pnpm test:e2e`；CI 首次需 `pnpm exec playwright install --with-deps chromium`。
 *
 * 关键约束：
 * - headless + 固定 viewport（1440x900）：规避本机窗口尺寸/缩放导致的点击拦截；
 * - 串行（workers=1）：用例共享种子数据与清理；
 * - 认证通过 globalSetup 里的真实登录接口写入 storageState，不使用任何 mock。
 */
const PORT = Number(process.env.E2E_PORT || 3101);
const BASE_URL = process.env.E2E_BASE_URL || `http://127.0.0.1:${PORT}`;
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT || 18081);

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: 'e2e/report' }]]
    : [['list']],
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: BASE_URL,
    storageState: './e2e/.auth/state.json',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        headless: true,
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
      },
    },
  ],
  webServer: [
    {
      command: 'node ./scripts/start-standalone.mjs',
      url: `${BASE_URL}/login`,
      env: { PORT: String(PORT), HOSTNAME: '127.0.0.1' },
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: 'node ./e2e/mock-runtime-server.mjs',
      url: `http://127.0.0.1:${MOCK_PORT}/health`,
      env: { E2E_MOCK_PORT: String(MOCK_PORT) },
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  ],
});
