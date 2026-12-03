const { app, BrowserWindow, globalShortcut, shell } = require('electron');
const path = require('path');
const { createCore } = require('./core');

const bridgePath = app.isPackaged
  ? path.join(process.resourcesPath, 'logicbridge')
  : path.join(__dirname, '..', 'bridge', 'logicbridge');

const core = createCore({
  bridgePath,
  port: Number(process.env.LOGICSET_PORT || 8787),
  host: process.env.LOGICSET_HOST || '0.0.0.0',
  settingsFile: path.join(app.getPath('userData'), 'settings.json'),
});

app.whenReady().then(async () => {
  const { url, lan } = await core.start();
  console.log(`LogicSet UI: ${url}`);
  lan.forEach((u) => console.log(`  LAN: ${u}`));

  const win = new BrowserWindow({
    width: 1200,
    height: 760,
    backgroundColor: '#0e0f12',
    title: 'LogicSet',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(url);
  win.webContents.setWindowOpenHandler(({ url: u }) => { shell.openExternal(u); return { action: 'deny' }; });

  // Global shortcuts work even while Logic is focused.
  globalShortcut.register('Control+Alt+Right', () => core.handleCommand({ cmd: 'next' }));
  globalShortcut.register('Control+Alt+Left', () => core.handleCommand({ cmd: 'prev' }));
  globalShortcut.register('Control+Alt+Down', () => core.handleCommand({ cmd: 'cancel' }));
});

app.on('will-quit', () => { globalShortcut.unregisterAll(); core.stop(); });
app.on('window-all-closed', () => app.quit());
