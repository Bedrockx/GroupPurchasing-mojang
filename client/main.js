const { app, BrowserWindow, ipcMain, dialog, screen, desktopCapturer, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const os = require('os');

// Electron 27 在部分 Windows 环境中会反复崩溃 GPU 进程，软件渲染进程也无法通过 GPU 沙箱启动。
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.disableHardwareAcceleration();
if (process.platform === 'win32') app.setAppUserModelId('com.mojang.app');

let mainWindow;
const remoteWhitelistFile = path.join(app.getPath('userData'), 'remote-whitelist.json');
const remoteExecutableCache = new Map();
let remoteCmdProcess = null;
let remoteCmdPending = null;
let remoteCmdStdout = '';
const REMOTE_CMD_CAPTURE_LIMIT = 2 * 1024 * 1024;

function readRemoteWhitelist() {
  try {
    const values = JSON.parse(fs.readFileSync(remoteWhitelistFile, 'utf8'));
    return Array.isArray(values) ? values.filter(item => typeof item === 'string') : [];
  } catch (_) {
    return [];
  }
}

function writeRemoteWhitelist(values) {
  fs.mkdirSync(path.dirname(remoteWhitelistFile), { recursive: true });
  fs.writeFileSync(remoteWhitelistFile, JSON.stringify(values, null, 2), 'utf8');
}

function getClientLogDirectory() {
  let appPath = app.getAppPath();
  if (app.isPackaged) appPath = path.resolve(appPath, '..');
  return path.join(appPath, 'log');
}

function isWithinRoot(filePath, rootPath) {
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const file = normalize(filePath);
  const root = normalize(rootPath);
  return file === root || file.startsWith(`${root}${path.sep}`);
}

function collectExecutables(rootPath, result = [], depth = 0, baseRootPath = rootPath) {
  if (depth > 2 || !fs.existsSync(rootPath)) return result;
  let entries;
  try {
    entries = fs.readdirSync(rootPath, { withFileTypes: true });
  } catch (_) {
    return result;
  }
  for (const entry of entries) {
    const fullPath = path.join(rootPath, entry.name);
    if (entry.isDirectory()) {
      collectExecutables(fullPath, result, depth + 1, baseRootPath);
    } else if (/\.(exe|bat|cmd|ps1|lnk)$/i.test(entry.name)) {
      try {
        const stat = fs.statSync(fullPath);
        const id = crypto.createHash('sha256').update(path.resolve(fullPath).toLowerCase()).digest('hex').slice(0, 24);
        remoteExecutableCache.set(id, fullPath);
        result.push({ id, name: entry.name, relativePath: path.relative(baseRootPath, fullPath), size: stat.size });
      } catch (_) {}
    }
  }
  return result;
}

function resetRemoteCmdSession(reason = 'CMD会话已刷新') {
  const child = remoteCmdProcess;
  remoteCmdProcess = null;
  remoteCmdStdout = '';
  if (remoteCmdPending) {
    clearTimeout(remoteCmdPending.timer);
    remoteCmdPending.reject(new Error(reason));
    remoteCmdPending = null;
  }
  if (child && !child.killed) {
    child.removeAllListeners();
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    if (process.platform === 'win32' && Number.isInteger(child.pid)) {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.unref();
    } else {
      child.kill();
    }
  }
}

function ensureRemoteCmdSession(cwd) {
  if (remoteCmdProcess && !remoteCmdProcess.killed) return remoteCmdProcess;
  const workingDirectory = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  const child = spawn('cmd.exe', ['/Q', '/D'], {
    cwd: workingDirectory,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  remoteCmdProcess = child;
  remoteCmdStdout = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', data => {
    remoteCmdStdout += data;
    if (Buffer.byteLength(remoteCmdStdout, 'utf8') > REMOTE_CMD_CAPTURE_LIMIT) {
      resetRemoteCmdSession('CMD输出超过2MB，会话已重置');
      return;
    }
    const pending = remoteCmdPending;
    if (!pending) return;
    const markerIndex = remoteCmdStdout.indexOf(pending.marker);
    if (markerIndex < 0) return;
    const markerEnd = remoteCmdStdout.indexOf('\n', markerIndex);
    if (markerEnd < 0) return;
    const output = remoteCmdStdout.slice(0, markerIndex).replace(/[\r\n]+$/, '');
    const exitCodeText = remoteCmdStdout.slice(markerIndex + pending.marker.length, markerEnd).trim();
    remoteCmdStdout = remoteCmdStdout.slice(markerEnd + 1);
    clearTimeout(pending.timer);
    remoteCmdPending = null;
    pending.resolve({ output, exitCode: Number.parseInt(exitCodeText, 10) || 0 });
  });
  child.stderr.on('data', data => {
    remoteCmdStdout += data;
    if (Buffer.byteLength(remoteCmdStdout, 'utf8') > REMOTE_CMD_CAPTURE_LIMIT) {
      resetRemoteCmdSession('CMD输出超过2MB，会话已重置');
    }
  });
  const handleClose = error => {
    if (remoteCmdProcess !== child) return;
    remoteCmdProcess = null;
    remoteCmdStdout = '';
    if (remoteCmdPending) {
      clearTimeout(remoteCmdPending.timer);
      remoteCmdPending.reject(error instanceof Error ? error : new Error('CMD会话已结束'));
      remoteCmdPending = null;
    }
  };
  child.once('error', handleClose);
  child.once('exit', () => handleClose(new Error('CMD会话已结束')));
  child.stdin.write('chcp 65001>nul\r\n');
  return child;
}

function executeRemoteCommand(command, cwd) {
  const value = String(command || '');
  if (!value.trim() || /[\r\n]/.test(value)) return Promise.reject(new Error('CMD命令必须为单行内容'));
  if (remoteCmdPending) return Promise.reject(new Error('上一条CMD命令仍在执行'));
  const child = ensureRemoteCmdSession(cwd);
  return new Promise((resolve, reject) => {
    const marker = `__MOJANG_CMD_DONE_${crypto.randomBytes(12).toString('hex')}__:`;
    const timer = setTimeout(() => {
      resetRemoteCmdSession('CMD命令执行超时，会话已重置');
    }, 110 * 1000);
    remoteCmdPending = { marker, resolve, reject, timer };
    child.stdin.write(`${value}\r\necho ${marker}%errorlevel%\r\n`, error => {
      if (error && remoteCmdPending?.marker === marker) resetRemoteCmdSession(`CMD命令写入失败：${error.message}`);
    });
  });
}

// 更新器只向本次启动传入目录名，不传给后续启动的程序。
const updateSession = process.env.MOJANG_UPDATE_SESSION;
delete process.env.MOJANG_UPDATE_SESSION;

async function loadClientWindow(win) {
  const page = path.join(app.getAppPath(), 'index.html');
  if (process.platform !== 'win32' || !app.isPackaged || !/^\.mojang-[a-f0-9]{12}$/.test(updateSession || '')) {
    win.loadFile(page).catch(error => console.error(error));
    return;
  }

  const onCrash = () => app.exit(1);
  win.webContents.once('render-process-gone', onCrash);
  try {
    // 等窗口完成首次显示和本地初始化，未登录或断网也能更新。
    const painted = new Promise(resolve => win.once('ready-to-show', resolve));
    await Promise.all([painted, win.loadFile(page)]);
    const version = await win.webContents.executeJavaScript('window.mojangStartup');
    if (version !== app.getVersion() || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
      throw new Error('更新后窗口初始化失败');
    }
    const dir = path.join(clientFolder, updateSession);
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('更新目录无效');
    const marker = path.join(dir, 'window-ready');
    fs.writeFileSync(marker, String(process.pid), { flag: 'wx', encoding: 'ascii' });
    // 更新器确认窗口能正常运行后才删除标记。此时再登录，避免回滚时重复自动更新。
    for (let i = 0; fs.existsSync(marker); i++) {
      if (i >= 600) throw new Error('等待更新确认超时');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } catch (error) {
    console.error(error);
    app.exit(1);
    return false;
  } finally {
    if (!win.isDestroyed()) win.webContents.removeListener('render-process-gone', onCrash);
  }
}

let clientStartup;
ipcMain.handle('wait-client-startup', () => clientStartup);

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: path.join(app.getAppPath(), 'icon.ico'),
    webPreferences: {
      preload: path.join(app.getAppPath(), 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  loadDesktopPermissions();
  clientStartup = loadClientWindow(mainWindow);

  mainWindow.on('closed', function () {
    mainWindow = null;
  });
}

app.on('ready', createWindow);

// 首次显示前最小化可能导致 ready-to-show 不触发。更新启动时先等窗口确认完成。
ipcMain.on('minimize-window', async event => {
  const win = mainWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  if (updateSession && (await clientStartup) === false) return;
  if (win === mainWindow && !win.isDestroyed() && !win.isMinimized()) {
    win.minimize();
  }
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', function () {
  if (mainWindow === null) createWindow();
});

// 获取应用数据路径
ipcMain.on('get-app-data-path', (event) => {
  const appDataPath = path.join(app.getPath('userData'), 'genshin-assistant');
  // 确保目录存在
  if (!fs.existsSync(appDataPath)) {
    fs.mkdirSync(appDataPath, { recursive: true });
  }
  event.returnValue = appDataPath;
});

const clientFolder = path.dirname(app.getPath('exe'));
const configPath = path.join(clientFolder, 'config.json');
const selectedFolders = new Set();
const selectedFiles = new Set();
const typedExecutables = new Set();
ipcMain.on('typed-schedule-executable', (_event, file) => {
  if (validPath(file)) typedExecutables.add(key(file));
});
let desktopConfig = {};

function key(file) { return path.resolve(file).toLowerCase(); }
function validPath(file) { return typeof file === 'string' && path.isAbsolute(file); }
function loadDesktopPermissions() {
  try { desktopConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (_) { return; }
  if (validPath(desktopConfig.bgiFolder)) selectedFolders.add(key(desktopConfig.bgiFolder));
  for (const schedule of desktopConfig.schedules || []) {
    const folder = schedule.action?.config?.jsFolder;
    if (validPath(folder)) selectedFolders.add(key(folder));
    for (const file of [schedule.trigger?.config?.filePath, schedule.action?.config?.filePath]) {
      if (validPath(file)) selectedFiles.add(key(file));
    }
  }
}

function jarDirectories(config = desktopConfig) {
  const folders = (config.schedules || []).filter(s => s.trigger?.type === 'trigger-ride' &&
    s.trigger.config?.roomType === 'jar').map(s => s.action?.config?.jsFolder).filter(validPath);
  if (validPath(config.bgiFolder)) folders.push(path.join(config.bgiFolder, 'User', 'JsScript', 'ArtifactsJarRaiding'));
  return [...new Map(folders.map(folder => [key(folder), folder])).values()];
}

function groupDirectories() {
  const folders = (desktopConfig.schedules || []).filter(s => s.trigger?.type === 'trigger-ride' &&
    s.trigger.config?.roomType !== 'jar').map(s => s.action?.config?.jsFolder).filter(validPath);
  if (validPath(desktopConfig.bgiFolder)) folders.push(path.join(desktopConfig.bgiFolder, 'User', 'JsScript', 'ArtifactsGroupPurchasing'));
  const jars = new Set(jarDirectories().map(key));
  return folders.filter(dir => !jars.has(key(dir)));
}

function rideDirectories() {
  return [...groupDirectories(), ...jarDirectories()];
}

function canUpdateGroup(folder) {
  if (!validPath(folder) || !groupDirectories().some(dir => key(dir) === key(folder))) return false;
  const manifest = path.join(folder, 'manifest.json');
  try {
    if (!fs.existsSync(folder)) return isDefaultGroup(folder, desktopConfig.bgiFolder);
    if (fs.lstatSync(folder).isSymbolicLink()) return false;
    if (!fs.existsSync(manifest)) return path.basename(folder).toLowerCase() === 'artifactsgrouppurchasing';
    const data = readLocalJson(manifest);
    return !data.jarProtocol && data.name === 'AAA狗粮联机团购';
  } catch { return false; }
}

function isDefaultGroup(folder, bgi) {
  return validPath(folder) && validPath(bgi) && key(folder) === key(path.join(bgi, 'User', 'JsScript', 'ArtifactsGroupPurchasing'));
}

function isDefaultJar(folder, bgi) {
  return validPath(folder) && validPath(bgi) && key(folder) === key(path.join(bgi, 'User', 'JsScript', 'ArtifactsJarRaiding'));
}

function isScriptCommand(file, bgi) {
  return validPath(bgi) && ['AutoMojang', 'AAA-Artifacts-Bulk-Supply', 'ArtifactsGroupPurchasing']
    .some(script => key(file) === key(path.join(bgi, 'User', 'JsScript', script, 'command.json')));
}

function validateDesktopConfig(config) {
  const bgi = config.bgiFolder;
  if (bgi && (!validPath(bgi) || !selectedFolders.has(key(bgi)))) throw new Error('请在本机选择 BetterGI 文件夹');
  for (const schedule of config.schedules || []) {
    const folder = schedule.action?.config?.jsFolder;
    if (validPath(folder) && schedule.trigger?.type === 'trigger-ride') {
      const jar = schedule.trigger.config?.roomType === 'jar';
      if ((jar && isDefaultGroup(folder, bgi)) ||
          (!jar && jarDirectories(config).some(dir => key(dir) === key(folder)))) throw new Error('团购和盗罐目录不能混用');
      if (jar && isDefaultJar(folder, bgi)) continue;
    }
    if (validPath(folder) && !selectedFolders.has(key(folder)) && !isDefaultGroup(folder, bgi)) throw new Error('未选择联机脚本目录');
    for (const file of [schedule.trigger?.config?.filePath, schedule.action?.config?.filePath]) {
      if (validPath(file) && !selectedFiles.has(key(file)) && !(schedule.action?.config?.filePath === file && typedExecutables.has(key(file))) && !isScriptCommand(file, bgi)) throw new Error('未选择调度文件');
    }
  }
}

function desktopFile(file, writing) {
  if (typeof file !== 'string' || !file) throw new Error('文件路径无效');
  const absolute = path.resolve(file);
  if (key(absolute) === key(configPath) || selectedFiles.has(key(absolute)) || isScriptCommand(absolute, desktopConfig.bgiFolder)) return absolute;
  const template = /^modelUser[\\/](OneDragon|ScriptGroup)[\\/]([^\\/:]+\.json)$/i.exec(file);
  if (template && !writing) {
    const roots = [clientFolder, app.getAppPath()];
    return roots.map(root => path.join(root, file)).find(p => fs.existsSync(p)) || path.join(clientFolder, file);
  }
  if (validPath(desktopConfig.bgiFolder)) {
    const relative = path.relative(path.join(desktopConfig.bgiFolder, 'User'), absolute);
    if (/^(OneDragon|ScriptGroup)[\\/][^\\/:]+\.json$/i.test(relative)) return absolute;
  }
  if (writing && jarDirectories().some(dir => key(absolute) === key(path.join(dir, 'jar-response.json')))) return absolute;
  if (!writing && validPath(desktopConfig.bgiFolder) && ['回到单人', '世界权限', 'AutoMojang', 'AAA-Artifacts-Bulk-Supply'].some(
    name => key(absolute) === key(path.join(desktopConfig.bgiFolder, 'User', 'JsScript', name, 'manifest.json')))) return absolute;
  if (rideDirectories().some(dir => key(absolute) === key(path.join(dir, writing ? '匹配信息.json' : 'manifest.json')))) return absolute;
  throw new Error('文件不属于本机配置');
}

ipcMain.on('get-app-path', event => { event.returnValue = clientFolder; });

ipcMain.handle('capture-desktop', async (_event, options = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('主窗口不可用');
  const display = screen.getDisplayMatching(mainWindow.getBounds());
  const scaleFactor = Math.max(1, Number(display.scaleFactor) || 1);
  const sourceWidth = Math.max(1, Math.round(display.bounds.width * scaleFactor));
  const sourceHeight = Math.max(1, Math.round(display.bounds.height * scaleFactor));
  const maxWidth = Math.max(360, Math.min(3840, Math.round(Number(options.maxWidth) || 1080)));
  const scale = Math.min(1, maxWidth / sourceWidth);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: sourceWidth, height: sourceHeight }
  });
  const displayId = String(display.id);
  const source = sources.find(item => item.display_id === displayId) || (sources.length === 1 ? sources[0] : null);
  if (!source || source.thumbnail.isEmpty()) throw new Error('无法获取桌面画面');
  const image = source.thumbnail.resize({ width, height, quality: 'good' });
  return { base64: image.toJPEG(72).toString('base64'), width, height };
});

ipcMain.handle('list-log-files', async (_event, { kind = 'client', bgiFolder = '' } = {}) => {
  if (kind === 'bgi' && !bgiFolder) return [];
  if (kind === 'bgi' && key(bgiFolder) !== key(desktopConfig.bgiFolder || '.')) throw new Error('未选择 BetterGI 目录');
  const root = kind === 'bgi' ? path.join(String(bgiFolder || ''), 'log') : getClientLogDirectory();
  if (!root || !fs.existsSync(root)) return [];
  const files = [];
  const walk = (dir, depth = 0) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (/\.(log|txt|json)$/i.test(entry.name)) {
        try {
          const stat = fs.statSync(full);
          files.push({ path: path.relative(root, full), size: stat.size, modifiedAt: stat.mtimeMs });
        } catch (_) {}
      }
    }
  };
  walk(root);
  return files.sort((a, b) => b.modifiedAt - a.modifiedAt);
});

ipcMain.handle('read-log-tail', async (_event, { kind = 'client', bgiFolder = '', filePath, bytes = 64 } = {}) => {
  if (kind === 'bgi' && !bgiFolder) throw new Error('未配置BetterGI文件夹');
  if (kind === 'bgi' && key(bgiFolder) !== key(desktopConfig.bgiFolder || '.')) throw new Error('未选择 BetterGI 目录');
  const root = kind === 'bgi' ? path.join(String(bgiFolder || ''), 'log') : getClientLogDirectory();
  const resolved = path.resolve(root, String(filePath || ''));
  if (!isWithinRoot(resolved, root) || !fs.existsSync(resolved)) throw new Error('日志文件不存在');
  const realRoot = fs.realpathSync(root);
  const realResolved = fs.realpathSync(resolved);
  if (!isWithinRoot(realResolved, realRoot)) throw new Error('日志路径无效');
  const stat = fs.statSync(resolved);
  const length = Math.min(Math.max(1, Number(bytes) || 64) * 1024, stat.size, 4 * 1024 * 1024);
  const fd = fs.openSync(resolved, 'r');
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, stat.size - length);
    return { filePath, bytes: length, base64: buffer.toString('base64') };
  } finally {
    fs.closeSync(fd);
  }
});

// 解冻只由本机窗口确认。渲染页只拿到本次文件编号，不能指定读取路径。
let unfreezeConsent;
const maxUnfreezeBgiBytes = 5 * 1024 * 1024;
const gzipUnfreezeLog = require('util').promisify(require('zlib').gzip);

function unfreezeLogDays(times) {
  const client = new Set(), bgi = new Set();
  for (const value of times) {
    const at = new Date(value);
    client.add(at.toISOString().slice(0, 10));
    bgi.add([at.getFullYear(), String(at.getMonth() + 1).padStart(2, '0'), String(at.getDate()).padStart(2, '0')].join('-'));
  }
  return { client, bgi };
}

ipcMain.handle('confirm-self-unfreeze', async (event, { account, times }) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !Array.isArray(times) || !times.length ||
      times.length > 100 || !times.every(n => Number.isSafeInteger(n) && n > 0 && n <= 8640000000000000)) return null;
  const days = unfreezeLogDays(times);
  const bgiFolder = desktopConfig.bgiFolder;
  const choice = await dialog.showMessageBox(mainWindow, {
    type: 'question', title: '申请解冻', message: '确认已检查电脑，申请解除账号 ' + account + ' 的自动冻结？',
    detail: '每个账号每周一次，北京时间周一 04:00 重置。解冻后请自行上线。\n\n' +
      '将上传本机以下日期的日志原文，供管理员下载核对。单个超过 5 MiB 的 BGI 日志不上传。日志可能包含其他账号和本机路径，当前连接未加密。\n' +
      '莫酱（UTC） ' + [...days.client].join('、') + '\nBGI（本地） ' + [...days.bgi].join('、'),
    buttons: ['确认申请并上传日志', '取消'], defaultId: 1, cancelId: 1, noLink: true
  });
  if (choice.response !== 0) return null;
  const token = crypto.randomUUID();
  unfreezeConsent = { token, days, bgiFolder, files: [], expires: Date.now() + 120000 };
  return token;
});

function currentUnfreezeConsent(event, token) {
  if (!mainWindow || event.sender !== mainWindow.webContents || !unfreezeConsent ||
      token !== unfreezeConsent.token || Date.now() >= unfreezeConsent.expires) throw new Error('本次申请已结束');
  unfreezeConsent.expires = Date.now() + 120000;
  return unfreezeConsent;
}

ipcMain.handle('list-unfreeze-logs', async (event, token) => {
  const consent = currentUnfreezeConsent(event, token);
  const { days, bgiFolder } = consent;
  const files = [];
  let incomplete = false, bgiTooLarge = false;
  for (const kind of ['client', 'bgi']) {
    const root = kind === 'client' ? getClientLogDirectory() :
      bgiFolder && bgiFolder === desktopConfig.bgiFolder && path.join(bgiFolder, 'log');
    const missing = new Set(days[kind]);
    try {
      if (root) {
        const entries = await fs.promises.readdir(root, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const match = kind === 'client' ? /^log-(\d{4}-\d{2}-\d{2})\.txt$/.exec(entry.name) :
            /^better-genshin-impact(\d{4})(\d{2})(\d{2})(?:_\d{3})*\.log$/i.exec(entry.name);
          if (!match) continue;
          const date = match.slice(1).join('-');
          if (!days[kind].has(date)) continue;
          const file = path.join(root, entry.name);
          try {
            const stat = await fs.promises.lstat(file);
            if (!stat.isFile() || !stat.size) { incomplete = true; continue; }
            missing.delete(date);
            if (kind === 'bgi' && stat.size > maxUnfreezeBgiBytes) {
              bgiTooLarge = true;
              continue;
            }
            files.push({ kind, name: entry.name, file, size: stat.size, dev: stat.dev, ino: stat.ino });
          } catch { incomplete = true; }
        }
      }
    } catch { incomplete = true; }
    if (missing.size) incomplete = true;
  }
  consent.files = files;
  return { incomplete, bgiTooLarge, files: files.map(({ name, size }) => ({ name, size })) };
});

ipcMain.handle('read-unfreeze-chunk', async (event, { token, index, offset }) => {
  const consent = currentUnfreezeConsent(event, token);
  const file = Number.isSafeInteger(index) && consent.files[index];
  if (!file || !Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) throw new Error('日志位置无效');
  const fd = await fs.promises.open(file.file, 'r');
  try {
    // 日志还在写入，只上传列出文件时的内容，不追读新追加的行。
    const stat = await fd.stat();
    if (stat.dev !== file.dev || stat.ino !== file.ino || stat.size < file.size) throw new Error('日志已变化');
    if (file.kind === 'bgi' && stat.size > maxUnfreezeBgiBytes) return { bgiTooLarge: true };
    const bytes = Buffer.alloc(Math.min(96 * 1024, file.size - offset));
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, offset);
    if (bytesRead !== bytes.length) throw new Error('日志读取不完整');
    const packed = await gzipUnfreezeLog(bytes);
    const chunk = packed.length < bytes.length ? packed : bytes;
    return { chunk, gzip: chunk !== bytes, bytesRead };
  } finally { await fd.close(); }
});

ipcMain.on('end-unfreeze-logs', (event, token) => {
  if (event.sender === mainWindow?.webContents && unfreezeConsent?.token === token) unfreezeConsent = null;
});

ipcMain.handle('list-remote-executables', async () => {
  remoteExecutableCache.clear();
  const folders = readRemoteWhitelist();
  const existingFolders = folders.filter(folder => fs.existsSync(folder));
  return { folders, files: existingFolders.flatMap(folder => collectExecutables(folder).map(item => ({ ...item, folder })) ) };
});

ipcMain.handle('add-remote-whitelist-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return readRemoteWhitelist();
  const selected = path.resolve(result.filePaths[0]);
  const folders = readRemoteWhitelist();
  if (!folders.some(folder => path.resolve(folder).toLowerCase() === selected.toLowerCase())) folders.push(selected);
  writeRemoteWhitelist(folders);
  return folders;
});

ipcMain.handle('remove-remote-whitelist-folder', async (_event, folderPath) => {
  const target = path.resolve(String(folderPath || ''));
  const folders = readRemoteWhitelist();
  const remaining = folders.filter(folder => path.resolve(folder).toLowerCase() !== target.toLowerCase());
  writeRemoteWhitelist(remaining);
  remoteExecutableCache.clear();
  return remaining;
});

ipcMain.handle('run-remote-executable', async (_event, { id } = {}) => {
  const filePath = remoteExecutableCache.get(String(id || ''));
  const folders = readRemoteWhitelist().filter(folder => fs.existsSync(folder));
  if (!filePath || !folders.some(folder => isWithinRoot(filePath, folder)) || !fs.existsSync(filePath)) throw new Error('可执行文件不在白名单中');
  const realFile = fs.realpathSync(filePath);
  if (!folders.some(folder => isWithinRoot(realFile, fs.realpathSync(folder)))) throw new Error('可执行文件不在白名单中');
  if (path.extname(filePath).toLowerCase() === '.lnk') {
    const error = await shell.openPath(filePath);
    if (error) throw new Error(`快捷方式启动失败: ${error}`);
    return { pid: null, name: path.basename(filePath) };
  }
  const ext = path.extname(filePath).toLowerCase();
  const command = ext === '.bat' || ext === '.cmd' || ext === '.ps1' ? 'cmd.exe' : filePath;
  const args = ext === '.bat' || ext === '.cmd'
    ? ['/d', '/s', '/c', filePath]
    : ext === '.ps1'
      ? ['/d', '/s', '/c', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', filePath]
      : [];
  const child = spawn(command, args, { cwd: path.dirname(filePath), detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return { pid: child.pid, name: path.basename(filePath) };
});

ipcMain.handle('execute-remote-command', async (_event, { command, cwd } = {}) => {
  if (desktopConfig.allowRemoteCmd !== true) throw new Error('本机未允许远程命令');
  return executeRemoteCommand(command, cwd);
});

ipcMain.handle('reset-remote-command-session', async () => {
  resetRemoteCmdSession();
  return true;
});

// 本机选定的调度与 BetterGI 文件。
ipcMain.handle('read-file', (_event, file) => fs.readFileSync(desktopFile(file, false), 'utf8'));
ipcMain.handle('write-file', (_event, { filePath, content }) => {
  const file = desktopFile(filePath, true);
  let next;
  if (key(file) === key(configPath)) {
    next = JSON.parse(content);
    validateDesktopConfig(next);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const preset = validPath(desktopConfig.bgiFolder) &&
    /^(OneDragon|ScriptGroup)[\\/][^\\/:]+\.json$/i.test(path.relative(path.join(desktopConfig.bgiFolder, 'User'), file));
  if (next || preset || path.basename(file) === 'jar-response.json') {
    // 同目录写完再替换，磁盘写满或目标被占用时保留旧配置和模板。
    const temporary = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, content, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch (_) {}
      throw error;
    }
  } else {
    fs.writeFileSync(file, content, 'utf8');
  }
  if (next) {
    desktopConfig = next;
    // 当前会话也要记住已验证的预设路径。切换主目录后，原调度仍指向填充时的目录。
    for (const schedule of next.schedules || []) {
      const folder = schedule.action?.config?.jsFolder;
      if (isDefaultGroup(folder, next.bgiFolder) || (schedule.trigger?.type === 'trigger-ride' &&
          schedule.trigger.config?.roomType === 'jar' && isDefaultJar(folder, next.bgiFolder))) selectedFolders.add(key(folder));
      for (const file of [schedule.trigger?.config?.filePath, schedule.action?.config?.filePath]) {
        if (validPath(file) && isScriptCommand(file, next.bgiFolder)) selectedFiles.add(key(file));
      }
    }
  }
  return true;
});

ipcMain.handle('consume-keyword', (_event, { file, content, keyword }) => {
  if (typeof content !== 'string' || !keyword || typeof keyword !== 'string' || !content.includes(keyword)) return false;
  const target = desktopFile(file, true);
  if (!selectedFiles.has(key(target)) || fs.readFileSync(target, 'utf8') !== content) return false;
  fs.writeFileSync(target, content.replace(keyword, ''), 'utf8');
  return true;
});

function commandPath(file) {
  if (validPath(file) && rideDirectories().some(dir => key(file) === key(path.join(dir, 'command.json')))) return file;
  if (validPath(file) && jarDirectories().some(dir =>
      ['jar-request.json','jar-activation.json','jar-proof.json'].some(name => key(file) === key(path.join(dir, name))))) return file;
  if (validPath(file) && validPath(desktopConfig.bgiFolder) &&
      key(file) === key(path.join(desktopConfig.bgiFolder, 'User', 'JsScript', 'AAA-Artifacts-Bulk-Supply', 'jar-activation.json'))) return file;
  return desktopFile(file, true);
}

function commandSnapshot(filePath) {
  const file = commandPath(filePath);
  const content = fs.readFileSync(file, 'utf8');
  if (!content.trim() || content.trim() === '{}') return null;
  const modified = fs.statSync(file).mtimeMs;
  const id = crypto.createHash('sha256').update(key(file)).update(String(modified)).update(content).digest('hex');
  return { id, modified, content };
}

// 仅能读取已配置联机脚本目录中的小型进度快照，不扩大通用文件读写范围。
ipcMain.handle('read-ride-progress', (_event, folder) => {
  if (!validPath(folder) || !groupDirectories().some(dir => key(dir) === key(folder))) return null;
  const file = path.join(folder, 'ride-progress.json');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size < 2 || info.size > 8192) return null;
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
});

// 预设先检查用户选中的目录，不覆盖同名的日常与既有配置。
ipcMain.handle('check-jar-preset', (_event, folder) => {
  if (!validPath(folder) || !selectedFolders.has(key(folder))) return '请重新选择 BGI 目录';
  const user = path.join(folder, 'User');
  for (const name of ['回到单人','世界权限','AutoMojang','AAA-Artifacts-Bulk-Supply','ArtifactsGroupPurchasing','ArtifactsJarRaiding']) {
    try {
      const dir = path.join(user, 'JsScript', name);
      const manifest = readLocalJson(path.join(dir, 'manifest.json'));
      if (!manifest.main || !fs.existsSync(path.join(dir, manifest.main))) return name + ' 入口缺失';
      if (name === 'ArtifactsJarRaiding' && manifest.jarProtocol !== 1) return '请安装支持盗罐的脚本';
      const option = name === 'AutoMojang' ? 'hostOnly' : name === 'AAA-Artifacts-Bulk-Supply' ? 'activateJar' : null;
      if (option && !readLocalJson(path.join(dir,manifest.settings_ui)).some(setting=>setting.name===option))
        return name + ' 需更新到支持盗罐的版本';
    } catch { return '请检查脚本安装 ' + name; }
  }
  for (const [dir, names] of [['OneDragon',['狗粮批发','联机等待','联机后','联机团购','盗罐']],
      ['ScriptGroup',['狗粮批发','联机狗粮','联机盗罐','额外狗粮','异常处理']]]) {
    for (const name of names) if (fs.existsSync(path.join(user, dir, name+'.json')))
      return '已有同名配置 ' + name + '，为保留现有设置，请手动添加盗罐调度或使用新预设目录';
  }
  return '';
});

// 内置监听只读本机已登记的盗罐目录及批发激活文件，不让脚本指定回写位置。
ipcMain.handle('jar-inbox', () => {
  const rows = [];
  function read(folder, name, source) {
    const file = path.join(folder, name);
    if (!fs.existsSync(file)) return;
    const snapshot = commandSnapshot(file);
    if (snapshot) rows.push({ file, name, folder, source, ...snapshot });
  }
  const configured = (desktopConfig.schedules || []).filter(schedule =>
    schedule.trigger?.type === 'trigger-ride' && schedule.trigger.config?.roomType === 'jar');
  if (!configured.length) return rows;
  for (const dir of jarDirectories().filter(dir => configured.some(s =>
    validPath(s.action?.config?.jsFolder) && key(s.action.config.jsFolder) === key(dir)))) {
    for (const name of ['command.json','jar-activation.json','jar-proof.json','jar-request.json']) read(dir, name, 'jar');
  }
  if (validPath(desktopConfig.bgiFolder))
    read(path.join(desktopConfig.bgiFolder, 'User', 'JsScript', 'AAA-Artifacts-Bulk-Supply'), 'jar-activation.json', 'bulk');
  return rows;
});

ipcMain.handle('read-command', (_event, file) => commandSnapshot(file));
ipcMain.handle('consume-command', (_event, { file, id }) => {
  if (commandSnapshot(file)?.id !== id) return false;
  fs.writeFileSync(commandPath(file), '{}', 'utf8');
  return true;
});

// 占位交接单独记录本次发车的子进程。
let activeBgi = null;
function launchDragon(name, folder, channel = '') {
  if (!name || !validPath(folder) || key(folder) !== key(desktopConfig.bgiFolder || '.')) throw new Error('BetterGI 配置无效');
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(folder, 'BetterGI.exe'), ['startOneDragon', name], {
      cwd: folder, detached: true, stdio: 'ignore', windowsHide: true
    });
    child.once('error', reject);
    child.once('spawn', () => {
      activeBgi = { child, channel, folder };
      child.once('exit', () => { if (activeBgi?.child === child) activeBgi = null; });
      child.unref();
      resolve(child.pid);
    });
  });
}

ipcMain.handle('start-dragon', (_event, { name, folder, channel }) => {
  // 桌面已等过本页的关闭。若有跨页面的旧请求，直接拒绝并保留现场，不能等待后越过取消再启动。
  if (closingProcesses.size) return { reasonCode: 'CLOSE_PENDING' };
  return launchDragon(name, folder, channel);
});

function readLocalJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

// 只核对已保存的本机调度，不接受服务端传入的文件名或目录。
ipcMain.handle('check-ride-setup', async (_event, { username, uid, folder, jsFolder, configName, roomType }) => {
  const current = desktopConfig;
  const schedule = current.schedules?.find(s => s?.trigger?.type === 'trigger-ride' &&
    (s.trigger.config?.roomType === 'jar') === (roomType === 'jar') &&
    s.action?.type === 'start-online-dragon' && s.trigger.config?.username === username &&
    String(s.trigger.config.uid) === String(uid));
  const settings = schedule?.action?.config;
  if (!settings || current.bgiFolder !== folder || settings.jsFolder !== jsFolder ||
      settings.configName !== configName || !validPath(folder) || !validPath(jsFolder)) return 'CONFIG_CHANGED';

  const isFile = async file => {
    try { return (await fs.promises.stat(file)).isFile(); } catch { return false; }
  };
  if (!await isFile(path.join(folder, 'BetterGI.exe'))) return 'BGI_MISSING';
  try {
    const raw = await fs.promises.readFile(path.join(jsFolder, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if ((manifest.jarProtocol === 1) !== (roomType === 'jar')) return 'SCRIPT_MISSING';
    const entry = manifest.main ?? manifest.Main;
    if (typeof entry !== 'string' || !entry.trim() || path.isAbsolute(entry)) return 'SCRIPT_MISSING';
    const file = path.resolve(jsFolder, entry);
    const relative = path.relative(jsFolder, file);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        !await isFile(file)) return 'SCRIPT_MISSING';
  } catch { return 'SCRIPT_MISSING'; }

  // BGI 按 JSON 内的 Name 精确选择一条龙，配置文件名可以不同。
  const dir = path.join(folder, 'User', 'OneDragon');
  let files;
  try { files = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch (error) { return error.code === 'ENOENT' ? 'DRAGON_MISSING' : 'DRAGON_INVALID'; }
  const configs = files.filter(file => file.isFile() && /\.json$/i.test(file.name));
  configs.sort((a, b) => Number(b.name === configName + '.json') - Number(a.name === configName + '.json'));
  let matched = 0;
  let invalid = false;
  for (const file of configs) {
    try {
      const content = await fs.promises.readFile(path.join(dir, file.name), 'utf8');
      const dragon = JSON.parse(content.replace(/^\uFEFF/, ''));
      if ((dragon?.Name ?? dragon?.name) === configName) { if (roomType !== 'jar') return ''; matched++; }
      if (file.name === configName + '.json') invalid = true;
    } catch { invalid = true; }
  }
  if (matched) return matched === 1 ? '' : 'DRAGON_INVALID';
  return invalid ? 'DRAGON_INVALID' : 'DRAGON_MISSING';
});

// BetterGI 找不到指定名称时可能运行原来选中的一条龙。交接前和恢复前都核对。
function checkPlaceholder(task) {
  const { folder, jsFolder, channel, rideId, uid, dragonName } = task;
  if (!validPath(folder) || key(folder) !== key(desktopConfig.bgiFolder || '.') ||
      !validPath(jsFolder) || !(task.roomType === 'jar' ? jarDirectories() : groupDirectories()).some(dir => key(dir) === key(jsFolder)) ||
      !channel || !rideId || !uid || typeof dragonName !== 'string' || !dragonName.trim() ||
      /[<>:"/\\|?*\x00-\x1f]/.test(dragonName)) throw new Error('占位任务配置无效');
  const match = readLocalJson(path.join(jsFolder, '匹配信息.json'));
  const info = match.onlineInfo;
  if (match.placeholderChannel !== channel || info?.rideIdentifier !== rideId ||
      String(info.uid) !== uid) throw new Error('占位车次已变更');
  if (task.roomType === 'jar') {
    if (info.roomType !== 'jar' || info.hostOnly !== true || Number(match.myPosition) !== 1)
      throw new Error('仅允许不跟跑地主接管');
    const dir = path.join(folder, 'User', 'OneDragon');
    const matches = fs.readdirSync(dir).filter(name => {
      if (!/\.json$/i.test(name)) return false;
      try {
        const config = readLocalJson(path.join(dir, name));
        return (config.Name ?? config.name) === dragonName;
      } catch { return false; }
    });
    if (matches.length !== 1) throw new Error('地主结束一条龙不存在或名称重复');
    return info;
  }
  if (info.roomType === 'jar' || !(Number(match.myPosition) > 1)) throw new Error('占位车次已变更');
  const dragon = readLocalJson(path.join(folder, 'User', 'OneDragon', dragonName + '.json'));
  if ((dragon.Name ?? dragon.name) !== dragonName) throw new Error('未找到占位结束的一条龙');
  return info;
}

// 渲染页重载时可继续等待同一次关闭，不再次结束进程。
let lastTake = null;
ipcMain.handle('take-placeholder', (_event, task) => {
  checkPlaceholder(task);
  const { channel, rideId, uid } = task;
  if (task.roomType === 'jar') {
    // 仅凭本车实际退出回执恢复，重启后绝不按进程名重新执行接管。
    try {
      const receipt = readLocalJson(path.join(app.getPath('userData'), 'jar-closed.json'));
      if (channel === receipt.channel && rideId === receipt.rideId && uid === receipt.uid) return true;
    } catch { /* 本机尚未接管或没有可用回执 */ }
  }
  if (lastTake?.channel !== channel || lastTake.rideId !== rideId || lastTake.uid !== uid) {
    lastTake = { channel, rideId, uid, result: closeRideBgi(task) };
  }
  return lastTake.result;
});

async function closeRideBgi(task) {
  const current = activeBgi;
  const elapsed = Date.now() - task.startedAt;
  if (!current || current.channel !== task.channel || key(current.folder) !== key(task.folder) ||
      current.child.exitCode !== null || current.child.signalCode !== null || current.child.killed ||
      !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 45000) throw new Error('本车 BGI 已变更或交接超时');
  await new Promise((resolve, reject) => {
    const child = current.child;
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      child.off('exit', done);
      reject(new Error('等待本车 BGI 退出超时'));
    }, 8000);
    child.once('exit', done);
    try {
      if (!child.kill()) throw new Error('无法关闭本车 BGI');
    } catch (error) {
      child.off('exit', done);
      clearTimeout(timer);
      reject(error);
    }
  });
  if (task.roomType === 'jar') {
    const { channel, rideId, uid } = task;
    try {
      fs.writeFileSync(path.join(app.getPath('userData'), 'jar-closed.json'), JSON.stringify({ channel, rideId, uid }), 'utf8');
    } catch { /* 本次已确认退出，仍交由页面保存待恢复状态 */ }
  }
  return true;
}

function recordPlaceholderEnd(jsFolder, info, abnormal) {
  if (typeof info.gameName !== 'string' || !info.gameName || /[<>:"/\\|?*\x00-\x1f]/.test(info.gameName)) {
    throw new Error('游戏名无效');
  }
  const dir = path.join(jsFolder, 'records');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('运行记录目录无效');
  const file = path.join(dir, info.gameName + '.json');
  const record = fs.existsSync(file) ? readLocalJson(file) : { todayRecords: [] };
  if (!Array.isArray(record.todayRecords)) throw new Error('运行记录无效');
  const now = new Date();
  const day = time => Math.floor((new Date(time).getTime() + 4 * 3600000) / 86400000);
  if (record.todayRecords.some(entry => entry?.onlineInfo?.rideIdentifier === info.rideIdentifier &&
      String(entry.onlineInfo.uid ?? '').trim() === String(info.uid).trim())) return;
  record.todayRecords = record.todayRecords.filter(entry => entry && day(entry.endTime || record.lastRunTime) === day(now));
  record.lastRunTime = now.toISOString();
  record.todayRecords.push({ onlineInfo: info, isHost: false, isCrash: abnormal, endTime: record.lastRunTime });
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { flag: 'wx' });
  fs.renameSync(tmp, file);
}

ipcMain.handle('finish-placeholder', (_event, task) => {
  const info = checkPlaceholder(task);
  if (task.roomType !== 'jar' && task.reason === 'released') {
    try { recordPlaceholderEnd(task.jsFolder, info, task.abnormal === true); }
    catch { return { recordError: true }; }
  }
  return { recordError: false };
});

for (const [channel, type, allowed] of [
  ['select-folder', 'openDirectory', selectedFolders], ['select-file', 'openFile', selectedFiles]
]) {
  ipcMain.handle(channel, async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: [type] });
    const file = result.filePaths[0];
    if (result.canceled || !file) return null;
    allowed.add(key(file));
    return file;
  });
}

// 执行文件
ipcMain.handle('execute-file', (_event, file) => {
  if (!validPath(file) || !(selectedFiles.has(key(file)) || typedExecutables.has(key(file)))) throw new Error('未选择执行文件');
  const ext = path.extname(file).toLowerCase();
  if (ext === '.lnk') return shell.openPath(file).then(error => !error);
  const script = ext === '.ps1', batch = ext === '.cmd' || ext === '.bat';
  const command = script ? 'powershell.exe' : batch ? 'cmd.exe' : file;
  const args = script ? ['-ExecutionPolicy', 'Bypass', '-File', file] : batch ? ['/d', '/s', '/c', '"' + file + '"'] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    // 应用程序以进程启动为准，脚本仍需根据退出码判断执行结果。
    if (ext === '.exe') child.once('spawn', () => resolve(true));
    else child.once('exit', code => resolve(code === 0));
    child.unref();
  });
});

// 关闭进程。只查询指定程序，不将命令输出或其他用户的进程信息写入日志。
const PROCESS_TIMEOUT = 2000;
const CLOSE_BUDGET = 10000;
const processClock = () => typeof performance === 'undefined' ? Date.now() : performance.now();

function processCommand(tool, args, timeout) {
  const file = tool === 'taskkill'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    : path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, 'node_modules', '.cache', 'mojang'),
        'mojang-process-query.exe');
  return new Promise(resolve => {
    const done = (error, stdout) => {
      if (!error) return resolve({ output: stdout.toString('utf8').trim() });
      if (error.killed) return resolve({ error: '超时' });
      if (tool === 'snapshot') {
        const reason = { ENOENT: '缺少进程查询组件', EACCES: '查询组件启动被拒绝',
          3: '读取系统快照失败', 4: '快照未确认当前客户端', 5: '进程归属或状态未确认' }[error.code];
        if (reason) return resolve({ error: reason });
      }
      resolve({ error: '退出码 ' + (Number.isInteger(error.code) ? error.code : '未知') });
    };
    try {
      execFile(file, args, { windowsHide: true, timeout, encoding: 'buffer', maxBuffer: 64 * 1024 }, done);
    } catch (error) { done(error); }
  });
}

// 只接受本客户端的计数。查询失败与确认查空分开记录。
function processSnapshot(output, name) {
  const pair = /^PAIR:(\d+):(\d{1,7}):(\d{1,7})$/.exec(output);
  if (!pair || Number(pair[1]) !== process.pid) return null;
  const counts = { 'BetterGI.exe': Number(pair[2]), 'YuanShen.exe': Number(pair[3]) };
  if (name !== 'both' && (name === 'BetterGI.exe' ? counts['YuanShen.exe'] : counts['BetterGI.exe'])) return null;
  return counts;
}

async function closeLocalProcess(name, validate, budget) {
  const programs = ['BetterGI.exe', 'YuanShen.exe'];
  if (name !== 'both' && !programs.includes(name)) throw new Error('进程名无效');
  const targets = name === 'both' ? programs : [name];
  const domain = process.env.USERDOMAIN;
  const user = os.userInfo().username;
  if (!domain || !user || /[\\/*?"]/.test(domain + user)) throw new Error('无法确认当前 Windows 用户');
  const filter = 'USERNAME eq ' + domain + '\\' + user;
  const label = name === 'both' ? 'BGI 和原神' : name;
  const deadline = processClock() + (Number.isSafeInteger(budget) && budget > 0 ? Math.min(budget, CLOSE_BUDGET) : CLOSE_BUDGET);
  const remaining = () => Math.max(0, Math.ceil(deadline - processClock()));
  const log = (message, warning = false) => {
    try { writeClientLog(warning ? 'warning' : 'info', message); }
    catch { /* 诊断失败不改变关闭流程。 */ }
  };
  const elapsed = start => Math.round(processClock() - start) + ' ms';
  let round = 0, queryRetried = false;
  let lastStatus = '尚未确认退出';
  let retryOnUnknown = targets;
  // 两个目标共用一个截止时间。查到同一用户重新打开的同名程序，仍按原勾选继续关闭。
  while (true) {
    const start = processClock();
    const queryTimeout = Math.min(PROCESS_TIMEOUT, remaining());
    if (!queryTimeout) break;
    const result = await processCommand('snapshot', [String(process.pid), name], queryTimeout);
    const counts = !result.error && processSnapshot(result.output, name);
    const pending = counts ? targets.filter(target => counts[target] > 0) : retryOnUnknown;
    lastStatus = counts ? targets.map(target => target + ' ' + counts[target] + ' 个').join('，') : result.error || '查询结果无效';
    log(label + ' ' + (++round === 1 ? '首次查询' : '退出复核') + '，耗时 ' + elapsed(start) + '，' + lastStatus, !counts);
    if (counts && !pending.length) return queryRetried ? { closed: true, queryRetried } : true;

    // 首查失败仍按用户和名称关闭。复核不明时只重试失败的命令，已查空或已成功的目标等查到残留再关。
    retryOnUnknown = [];
    if (round > 1 || !counts) queryRetried = true;
    for (const target of pending) {
      if (!remaining()) break;
      if (validate && !await validate(queryRetried, remaining(), target)) return { cancelled: true };
      const timeout = Math.min(PROCESS_TIMEOUT, remaining());
      if (!timeout) break;
      const started = processClock();
      const kill = await processCommand('taskkill', ['/F', '/FI', filter, '/IM', target], timeout);
      if (kill.error) retryOnUnknown.push(target);
      log(target + ' 关闭命令 taskkill，耗时 ' + elapsed(started) + '，' + (kill.error || '退出码 0'), !!kill.error);
    }
    if (round > 1 && remaining()) {
      await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining())));
    }
  }
  log(label + ' 清理已满 10 秒，未确认退出，按成功处理。最后一次查询：' + lastStatus, true);
  return { closed: true, queryRetried: true, timedOut: true };
}

// 每次实际关闭前核对原始页面和任务。窗口重载后即使沿用相同 webContents 也不得继续。
const closeChecks = new Map();
let closeCheckSequence = 0;
function guardCloseRequest(event, requestId, name) {
  const { sender, senderFrame } = event;
  let active = true, waiting;
  const invalidate = () => {
    active = false;
    waiting?.finish(false);
  };
  const navigate = (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) invalidate();
  };
  sender.on('did-start-navigation', navigate);
  sender.on('render-process-gone', invalidate);
  sender.on('destroyed', invalidate);
  return {
    check(retrying, remaining, target) {
      if (!active || remaining <= 0 || sender.isDestroyed()) return false;
      return new Promise(resolve => {
        const token = ++closeCheckSequence;
        const finish = allowed => {
          clearTimeout(timer);
          closeChecks.delete(token);
          waiting = null;
          resolve(allowed && active);
        };
        const timer = setTimeout(() => finish(false), Math.min(remaining, 2000));
        waiting = { sender, senderFrame, requestId, name, finish };
        closeChecks.set(token, waiting);
        try { sender.send('check-process-close', requestId, token, name, retrying, target); }
        catch { finish(false); }
      });
    },
    dispose() {
      invalidate();
      sender.removeListener('did-start-navigation', navigate);
      sender.removeListener('render-process-gone', invalidate);
      sender.removeListener('destroyed', invalidate);
    }
  };
}

ipcMain.handle('confirm-process-close', (event, token, requestId, name, allowed) => {
  const check = closeChecks.get(token);
  if (check && check.sender === event.sender && check.senderFrame === event.senderFrame &&
      check.requestId === requestId && check.name === name) check.finish(allowed === true);
});

// 重复点击和一条龙启动同时关闭同一程序时，等待同一份核验结果。
const closingProcesses = new Map();
ipcMain.handle('close-process', (event, name, requestId, budget) => {
  if (closingProcesses.has(name)) return closingProcesses.get(name);
  const guard = requestId ? guardCloseRequest(event, requestId, name) : null;
  const result = closeLocalProcess(name, guard?.check, budget).finally(() => {
    guard?.dispose();
    closingProcesses.delete(name);
  });
  closingProcesses.set(name, result);
  return result;
});

// 日志功能
ipcMain.handle('write-log', (_event, { level, message }) => writeClientLog(level, message));

function writeClientLog(level, message) {
  try {
    // 创建log文件夹
    const logDir = getClientLogDirectory();
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    
    // 生成按天分界的日志文件名
    const today = new Date().toISOString().split('T')[0];
    const logFilePath = path.join(logDir, `log-${today}.txt`);
    
    // 生成日志内容
    const timestamp = new Date().toISOString();
    const logContent = `[${timestamp}] [${level.toUpperCase()}] ${message}\n`;
    
    // 写入日志文件
    fs.appendFileSync(logFilePath, logContent, 'utf8');
    
    return true;
  } catch (error) {
    console.error('写入日志失败:', error);
    throw error;
  }
}

function memberImagePath(filePath) {
  const dir = path.join(clientFolder, 'namePng');
  if (!validPath(filePath) || key(path.dirname(filePath)) !== key(dir) || !/\.png$/i.test(filePath)) throw new Error('无效的队员图片路径');
  return filePath;
}

ipcMain.handle('read-image-file', (_event, filePath) => {
  const file = memberImagePath(filePath);
  if (fs.statSync(file).size > 100 * 1024) throw new Error('文件大小超过100KB限制');
  const data = fs.readFileSync(file);
  return { success: true, fileName: path.basename(file), base64: data.toString('base64'), sha256: crypto.createHash('sha256').update(data).digest('hex') };
});

// 读取图片元数据（仅返回文件名、大小和 SHA-256，不读取正文）
ipcMain.handle('read-image-metadata', async (_event, filePath) => {
  try {
    memberImagePath(filePath);
    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) throw new Error('路径不是文件');
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(filePath);
      stream.on('data', chunk => hash.update(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
    return {
      success: true,
      filePath,
      fileName: path.basename(filePath),
      fileSize: stats.size,
      sha256: hash.digest('hex')
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// 扫描目录中的 PNG 图片并返回元数据清单
ipcMain.handle('list-image-metadata', async (_event, directoryPath) => {
  try {
    if (!rideDirectories().some(dir => key(directoryPath) === key(path.join(dir, 'targets')))) throw new Error('未选择联机脚本目录');
    const entries = await fs.promises.readdir(directoryPath, { withFileTypes: true });
    const files = entries
      .filter(entry => entry.isFile() && /\.png$/i.test(entry.name))
      .map(entry => path.join(directoryPath, entry.name));
    const metadata = [];
    for (const filePath of files) {
      const result = await new Promise(resolve => {
        const hash = crypto.createHash('sha256');
        let size = 0;
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => { size += chunk.length; hash.update(chunk); });
        stream.on('end', () => resolve({
          filePath,
          fileName: path.basename(filePath),
          fileSize: size,
          sha256: hash.digest('hex')
        }));
        stream.on('error', () => resolve(null));
      });
      if (result) metadata.push(result);
    }
    return { success: true, files: metadata };
  } catch (error) {
    return { success: false, error: error.message, files: [] };
  }
});

// 保存图片文件（二进制）
ipcMain.handle('save-image-file', async (_event, { filePath, base64 }) => {
  const dir = path.dirname(filePath);
  if (!rideDirectories().some(folder => key(dir) === key(path.join(folder, 'targets'))) ||
      !/^[^<>:"/\\|?*\u0000-\u001f]+\.png$/i.test(path.basename(filePath))) throw new Error('无效的队员图片路径');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > 100 * 1024 || !bytes.length) throw new Error('图片大小无效');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(filePath, bytes);
  return true;
});

// 只接受两种固定发布包。下载、校验和启动更新器均由主进程完成。
const releaseOrigin = 'http://121.41.2.163:41013';
let activeUpdate = null;

// 路径只通过参数传入。重启的新客户端必须按正常 Electron 模式启动。
const updaterHost = `
  delete process.env.ELECTRON_RUN_AS_NODE;
  const result = require('node:child_process').spawnSync('powershell.exe',
    [...process.argv.slice(1), String(process.pid)], { windowsHide: true, stdio: 'ignore' });
  process.exitCode = result.status ?? 1;
`;

ipcMain.handle('cancel-update', (_event, id) => {
  if (activeUpdate?.id === id && !activeUpdate.committed) activeUpdate.controller.abort();
});

ipcMain.handle('install-update', async (event, { id, kind, folder }) => {
  const isMain = kind === 'main';
  if (activeUpdate || (!isMain && kind !== 'groupPurchasing')) throw new Error('无法开始此更新');
  const validTarget = () => isMain || canUpdateGroup(folder);
  if (!validTarget()) throw new Error('未配置团购目录');
  const localDirs = app.isPackaged ? [clientFolder] : [app.getAppPath(), clientFolder];
  const installDir = localDirs.find(dir => fs.existsSync(path.join(dir, 'updater.ps1')));
  if (!installDir) throw new Error('未找到安装目录中的 updater.ps1');
  const controller = new AbortController();
  const update = { id, controller, committed: false };
  activeUpdate = update;
  let archive;
  let temp;
  const progress = info => { if (!event.sender.isDestroyed()) event.sender.send('update-progress', { id, ...info }); };
  try {
    temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mojang-update-'));
    archive = path.join(temp, 'package.zip');
    const response = await fetch(releaseOrigin + (isMain ? '/client/mojang.zip' : '/JsScript/ArtifactsGroupPurchasing.zip'), {
      signal: controller.signal, redirect: 'error'
    });
    if (!response.ok) throw new Error('下载更新包失败 HTTP ' + response.status);
    let bytes = 0;
    const total = Number(response.headers.get('content-length'));
    const stream = require('stream').Readable.fromWeb(response.body);
    stream.on('data', chunk => { bytes += chunk.length; progress({ bytes, total }); });
    await pipeline(stream, fs.createWriteStream(archive, { flags: 'wx' }), { signal: controller.signal });
    if (total && total !== bytes) throw new Error('更新包下载不完整');
    if (!validTarget()) throw new Error('团购目录已变更，请重新检查更新');
    const target = isMain ? installDir : folder;
    await fs.promises.mkdir(target, { recursive: true });
    progress({ phase: '正在解压并校验更新包…' });
    await new Promise((resolve, reject) => {
      controller.signal.throwIfAborted();
      const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(installDir, 'updater.ps1'), archive, target, kind, String(isMain), 'handshake'];
      // Windows PowerShell 直接使用 detached 模式可能在执行脚本前退出。桌面自更新由独立的
      // Electron Node 进程等待安装结束，避免客户端退出时带走更新器或占用 app.asar。
      const child = isMain
        ? spawn(process.execPath, ['-e', updaterHost, '--', ...args], {
          detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        })
        : spawn('powershell.exe', args, { stdio: 'ignore', windowsHide: true });
      let timer;
      const stop = () => { clearInterval(timer); controller.signal.removeEventListener('abort', cancel); };
      const cancel = () => {
        if (update.committed) return;
        // 更新器在预处理后读取取消标记，自行释放临时目录和锁。
        try { fs.writeFileSync(archive + '.cancel', 'cancel'); }
        catch (_) { child.kill(); }
      };
      controller.signal.addEventListener('abort', cancel, { once: true });
      child.once('error', error => { stop(); reject(error); });
      child.once('exit', code => {
        stop();
        if (controller.signal.aborted) reject(new Error('已取消更新'));
        else if (code !== 0 || !update.committed) reject(new Error('更新器退出，详见目标目录 updater.log'));
        else resolve();
      });
      timer = setInterval(() => {
        if (controller.signal.aborted || !fs.existsSync(archive + '.ready')) return;
        try {
          if (!validTarget()) {
            controller.abort();
            return;
          }
          fs.writeFileSync(archive + '.commit', 'install', { flag: 'wx' });
          update.committed = true;
          stop();
          progress({ phase: '校验通过，正在安装…' });
          if (isMain) { child.unref(); resolve(); }
        } catch (error) { stop(); child.kill(); reject(error); }
      }, 100);
    });
  } finally {
    activeUpdate = null;
    if (temp && !(isMain && update.committed)) {
      for (const suffix of ['', '.ready', '.commit', '.cancel']) {
        await fs.promises.unlink(path.join(temp, 'package.zip' + suffix)).catch(() => {});
      }
      await fs.promises.rmdir(temp).catch(() => {});
    }
  }
});
