// E2E 用的本地 mock 外部计算服务 / HTTP 数据源。
// - GET /health → {ok:true}
// - GET /datasource/bof → {data:{T_in:1650, ratio:0.06}}（数据源端到端用）
// - 其它路径 → {ok:true, outputs:{y:1}, data:{y:1}}
// 由 playwright.config.ts 的 webServer 拉起，随测试进程退出。
import { createServer } from 'node:http';

const port = Number(process.env.E2E_MOCK_PORT || 18081);

const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url?.split('?')[0] === '/datasource/bof') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: { T_in: 1650, ratio: 0.06 } }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, outputs: { y: 1 }, data: { y: 1 } }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[e2e] mock runtime server listening on http://127.0.0.1:${port}`);
});
