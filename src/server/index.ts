import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { ClientCommand, WorldSnapshot } from '../sim/types.js';
import { TownWorld } from '../sim/world.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

let world: TownWorld;

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);

  if (reqUrl.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(world.getSnapshot()));
    return;
  }

  let relPath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
  const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
  if (!safePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(safePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(safePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

const wss = new WebSocketServer({ server });

function broadcast(snapshot: WorldSnapshot): void {
  const payload = JSON.stringify({ type: 'snapshot', data: snapshot });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

world = new TownWorld((snapshot) => {
  broadcast(snapshot);
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'snapshot', data: world.getSnapshot() }));

  ws.on('message', (raw) => {
    try {
      const cmd = JSON.parse(raw.toString()) as ClientCommand;
      void world.handleCommand(cmd);
    } catch {
      // Ignore malformed client messages
    }
  });
});

async function bootstrap() {
  await world.start();
  world.ensureCraftsmanResident();
  const snap = world.getSnapshot();
  const status = snap.llmStatus;
  server.listen(PORT, () => {
    console.log(`\n🏘️  Agents Town 已启动: http://localhost:${PORT}`);
    console.log(
      `💾  SQLite 持久化 (${snap.persistence.dbFile}): ${
        world.restoredFromDisk ? '已恢复历史存档' : '已创建新存档'
      } -> 第 ${snap.day} 天 ${snap.timeStr} | 累计记忆 ${snap.persistence.totalMemories} 条 | 累计对话 ${snap.persistence.totalConversations} 段`
    );
    console.log(
      `🧠  推理模式: ${
        status.connected
          ? `本地大模型已连接 (${status.activeModel} @ ${status.activeUrl})`
          : `规则降级预览模式 (${status.lastError})`
      }\n`
    );
  });
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    world.shutdown();
    process.exit(0);
  });
}

void bootstrap();
