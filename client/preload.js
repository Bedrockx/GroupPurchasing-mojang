const { contextBridge, ipcRenderer } = require('electron');

// 手工输入的可执行文件与对话框选择同样有效。只有本机输入事件可登记该路径。
window.addEventListener('change', event => {
  if (event.isTrusted && event.target?.id === 'execute-file-path' && event.target.value.trim()) {
    ipcRenderer.send('typed-schedule-executable', event.target.value.trim());
  }
}, true);

// 渲染层持有账号、调度和队列的最新状态。只回传本次关闭是否仍有效，不跨 IPC 传递函数。
let pageActive = true;
window.addEventListener('pagehide', () => { pageActive = false; });
async function closeProcess(name, validate, budget) {
  // 同一窗口重新加载后不能复用旧页面的请求编号。
  const id = crypto.randomUUID();
  const confirm = (_event, requestId, token, target, retrying, program) => {
    if (id !== requestId || name !== target) return;
    let allowed = false;
    try { allowed = pageActive && (!validate || validate(retrying, program) === true); } catch { /* 页面失效时不继续。 */ }
    ipcRenderer.invoke('confirm-process-close', token, id, target, allowed).catch(() => {});
  };
  ipcRenderer.on('check-process-close', confirm);
  try { return await ipcRenderer.invoke('close-process', name, id, budget); }
  finally { ipcRenderer.removeListener('check-process-close', confirm); }
}

// 渲染层只能调用客户端实际使用的操作；请求与响应由 invoke 一一对应。
contextBridge.exposeInMainWorld('electronAPI', {
  waitForClientStartup: () => ipcRenderer.invoke('wait-client-startup'),
  minimizeWindow: () => ipcRenderer.send('minimize-window'),
  getAppPath: () => ipcRenderer.sendSync('get-app-path'),
  captureDesktop: options => ipcRenderer.invoke('capture-desktop', options),
  confirmSelfUnfreeze: (account, times) => ipcRenderer.invoke('confirm-self-unfreeze', { account, times }),
  listUnfreezeLogs: token => ipcRenderer.invoke('list-unfreeze-logs', token),
  readUnfreezeChunk: (token, index, offset) => ipcRenderer.invoke('read-unfreeze-chunk', { token, index, offset }),
  endUnfreezeLogs: token => ipcRenderer.send('end-unfreeze-logs', token),
  listLogFiles: (kind, bgiFolder) => ipcRenderer.invoke('list-log-files', { kind, bgiFolder }),
  readLogTail: (kind, bgiFolder, filePath, bytes) => ipcRenderer.invoke('read-log-tail', { kind, bgiFolder, filePath, bytes }),
  listRemoteExecutables: () => ipcRenderer.invoke('list-remote-executables'),
  addRemoteWhitelistFolder: () => ipcRenderer.invoke('add-remote-whitelist-folder'),
  removeRemoteWhitelistFolder: folder => ipcRenderer.invoke('remove-remote-whitelist-folder', folder),
  runRemoteExecutable: id => ipcRenderer.invoke('run-remote-executable', { id }),
  executeRemoteCommand: (command, cwd) => ipcRenderer.invoke('execute-remote-command', { command, cwd }),
  resetRemoteCommandSession: () => ipcRenderer.invoke('reset-remote-command-session'),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  selectFile: () => ipcRenderer.invoke('select-file'),
  startProcess: (command, args, folder, channel) => {
    if (command !== 'BetterGI.exe' || args?.[0] !== 'startOneDragon') return Promise.reject(new Error('无效的一条龙任务'));
    return ipcRenderer.invoke('start-dragon', { name: args[1], folder, channel });
  },
  checkRideSetup: task => ipcRenderer.invoke('check-ride-setup', task),
  takePlaceholder: task => ipcRenderer.invoke('take-placeholder', task),
  jarInbox: () => ipcRenderer.invoke('jar-inbox'),
  checkJarPreset: folder => ipcRenderer.invoke('check-jar-preset', folder),
  finishPlaceholder: task => ipcRenderer.invoke('finish-placeholder', task),
  closeProcess,
  writeLog: (level, message) => ipcRenderer.invoke('write-log', { level, message }),
  readFile: (file, callback) => ipcRenderer.invoke('read-file', file).then(data => callback(null, data), error => callback(error.message)),
  getFileContent: file => ipcRenderer.invoke('read-file', file),
  consumeKeyword: (file, content, keyword) => ipcRenderer.invoke('consume-keyword', { file, content, keyword }),
  readRideProgress: folder => ipcRenderer.invoke('read-ride-progress', folder),
  readCommand: file => ipcRenderer.invoke('read-command', file),
  consumeCommand: (file, id) => ipcRenderer.invoke('consume-command', { file, id }),
  writeFile: (filePath, content, callback) => ipcRenderer.invoke('write-file', { filePath, content })
    .then(result => callback(null, result), error => callback(error.message)),
  readImageFile: file => ipcRenderer.invoke('read-image-file', file),
  readImageMetadata: file => ipcRenderer.invoke('read-image-metadata', file),
  listImageMetadata: dir => ipcRenderer.invoke('list-image-metadata', dir),
  saveImageFile: (filePath, base64) => ipcRenderer.invoke('save-image-file', { filePath, base64 }),
  executeFile: file => ipcRenderer.invoke('execute-file', file),
  installUpdate: request => ipcRenderer.invoke('install-update', request),
  cancelUpdate: id => ipcRenderer.invoke('cancel-update', id),
  onUpdateProgress: handler => {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('update-progress', listener);
    return () => ipcRenderer.removeListener('update-progress', listener);
  }
});
