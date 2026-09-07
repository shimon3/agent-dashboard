const WebSocket = require('ws');
const ws = new WebSocket('ws://localhost:4173');
ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.type === 'log' && msg.cli === 'codex') process.stdout.write(msg.chunk);
});
