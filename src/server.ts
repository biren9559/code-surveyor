import path from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openStore } from './db.ts';
import { createClaudeEngine } from './engine/claude.ts';
import { createRunner } from './review/run.ts';

const config = loadConfig();
const store = openStore(path.join(config.dataDir, 'code-surveyor.db'));
const runner = createRunner({ store, config, engine: createClaudeEngine(config.claude) });
const server = createApp({ store, runner, config });

server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${config.port} is in use. The app may already be running; if not, set another PORT in the .env file.`
    : error.message);
  process.exit(1);
});
// This computer only: the app can read local folders and has no login.
server.listen(config.port, '127.0.0.1', () => {
  store.endUnfinished(); // Not before: a second copy of the app gets no further than the port.
  console.log(`Code Surveyor is running. Open http://localhost:${(server.address() as { port: number }).port}`);
});

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (closing) process.exit(1);
    closing = true;
    await runner.stopAll();
    store.close();
    process.exit(0);
  });
}
