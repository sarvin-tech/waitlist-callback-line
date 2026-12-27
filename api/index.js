// Serverless entry for hosts like Vercel: runs the front desk's website chat
// (/demo, /demo/chat) and /health. Phone calls need the WebSocket server
// (node src/server.js), which a serverless function can't hold open.
import { readFileSync, existsSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

// Files are named with new URL(..., import.meta.url) so the host's bundler
// ships them with the function.
const read = (url) => (existsSync(url) ? readFileSync(url, 'utf8') : '');
const business = JSON.parse(read(new URL('../data/business.example.json', import.meta.url)));
const desk = JSON.parse(read(new URL('../data/asamentis.json', import.meta.url)));
// Private knowledge: bundled into the function as a generated module at
// deploy time (never committed, never served as a file).
const knowledge = await import('./_kb.js').then((m) => m.default).catch(() => '');

const config = loadConfig({ APP_MODE: 'front-desk', ...process.env }, { business });
if (!config.deskKnowledge && knowledge) desk.knowledge = knowledge;
const app = createApp(config, { desk });

export default function handler(req, res) {
  return app.handler(req, res);
}
