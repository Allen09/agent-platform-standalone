import type { NextConfig } from 'next';
import path from 'path';

const nextConfig: NextConfig = {
  // 自托管：产出 .next/standalone 独立部署包（含精简 node_modules，可用 `node server.js` 直接运行）
  output: 'standalone',
  // 固定文件追踪根目录为项目根，避免在多挂载点/monorepo 环境下 standalone 产物被嵌套到绝对路径
  outputFileTracingRoot: __dirname,
  // 告诉 Next.js 把这些 Node-only 包视为外部依赖（避免 webpack 在客户端 bundle 里尝试解析 fs/net 等原生模块）
  serverExternalPackages: ['pg', 'pg-connection-string', 'pgpass', 'bcryptjs', 'unpdf', 'mammoth', 'exceljs', '@grpc/grpc-js', '@grpc/proto-loader', 'protobufjs', 'pgsql-parser', 'pgsql-deparser', 'libpg-query'],
  webpack: (config, { dev, isServer }) => {
    if (dev && config.cache && config.cache.type === 'filesystem') {
      config.cache.cacheDirectory = path.resolve(
        'node_modules/.cache/next-webpack',
      );
    }
    // Next.js instrumentation.ts 虽然只在 Node 服务端运行，
    // 但 webpack 仍会预解析其依赖树（pg/crypto/fs 等）。
    // 对所有 bundle 加空 polyfill：生产 standalone 运行时这些模块天然存在。
    config.resolve.fallback = {
      ...(config.resolve.fallback || {}),
      fs: false,
      path: false,
      net: false,
      tls: false,
      dns: false,
      http: false,
      https: false,
      http2: false,
      zlib: false,
      crypto: false,
      stream: false,
      util: false,
      url: false,
      os: false,
      'fs/promises': false,
      child_process: false,
      buffer: false,
      string_decoder: false,
      'pg-connection-string': false,
      pgpass: false,
      semver: false,
    };
    return config;
  },
  allowedDevOrigins: ['*.dev.coze.site', '*.cpolar.top'],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*',
        pathname: '/**',
      },
    ],
  },
  // 关键：允许外部域名触发 Server Actions（生产环境必须）
  experimental: {
    serverActions: {
      allowedOrigins: ['*.cpolar.top', 'localhost:3000'],
    },
  },
};

export default nextConfig;
