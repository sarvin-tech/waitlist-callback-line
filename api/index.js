// Serverless entry for hosts like Vercel: runs the front desk's website chat
// (/demo, /demo/chat) and /health. Phone calls need the WebSocket server
// (node src/server.js), which a serverless function can't hold open.
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

const app = createApp(loadConfig({ APP_MODE: 'front-desk', ...process.env }));

export default function handler(req, res) {
  return app.handler(req, res);
}
