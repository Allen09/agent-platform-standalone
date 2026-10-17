import type { NextConfig } from 'next';
import path from 'path';

const nextConfig: NextConfig = {
  // 自托管：产出 .next/standalone 独立部署包（含精简 node_modules，可用 `node server.js` 直接运行）
  output: 'standalone',
  // 固定文件追踪根目录为项目根，避免在多挂载点/monorepo 环境下 standalone 产物被嵌套到绝对路径
  outputFileTracingRoot: __dirname,
  serverExternalPackages: ['coze-coding-dev-sdk'],
  webpack: (config, { dev }) => {
    if (dev && config.cache && config.cache.type === 'filesystem') {
      config.cache.cacheDirectory = path.resolve(
        'node_modules/.cache/next-webpack',
      );
    }
    return config;
  },
  allowedDevOrigins: ['*.dev.coze.site'],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*',
        pathname: '/**',
      },
    ],
  },
};

export default nextConfig;
