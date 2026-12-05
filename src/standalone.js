// Run the server without Electron (open the printed URL in any browser).
const path = require('path');
const os = require('os');
const { createCore } = require('./core');

const core = createCore({
  bridgePath: process.env.LOGICSET_BRIDGE || path.join(__dirname, '..', 'bridge', 'logicbridge'),
  port: Number(process.env.LOGICSET_PORT || 8787),
  host: process.env.LOGICSET_HOST || '0.0.0.0',
  settingsFile: path.join(process.env.LOGICSET_HOME || path.join(os.homedir(), '.logicset'), 'settings.json'),
});
core.start().then(({ url, lan }) => {
  console.log(`LogicSet UI: ${url}`);
  lan.forEach((u) => console.log(`  LAN: ${u}`));
});
process.on('SIGINT', () => { core.stop(); process.exit(0); });
