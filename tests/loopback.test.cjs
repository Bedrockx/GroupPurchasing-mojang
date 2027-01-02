const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');

const filename = path.resolve(__dirname, '../server/server.js');
const source = fs.readFileSync(filename, 'utf8');
const desktop = createRequire(path.resolve(__dirname, '../client/package.json'));
const clientVersion = desktop('./package.json').version;
const clientScript = path.resolve(path.dirname(desktop.resolve('socket.io')), '../client-dist/socket.io.js');
// 浏览器构造器与 WebSocket 必须来自同一环境，否则 Socket.IO 的二进制类型判断会失败。
const browser = vm.createContext({
  WebSocket: globalThis.WebSocket || desktop('ws'), ArrayBuffer, Uint8Array, Blob, setTimeout, clearTimeout
});
vm.runInContext(fs.readFileSync(clientScript, 'utf8'), browser, { filename: clientScript });
const room = '本机撮合';
const accounts = ['A', 'B', 'C', 'D', 'E'];
const noop = () => {};

// 使用项目自带的 Socket.IO 浏览器客户端。服务端的读写、进程和监听地址均与生产环境隔离。
async function start(t, previous) {
  const dir = previous?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mojang-loopback-'));
  const password = previous?.password ?? randomUUID();
  const data = path.join(dir, 'data');
  if (!previous) {
    fs.mkdirSync(data);
    const seed = (name, value) => fs.writeFileSync(path.join(data, name + '.json'), JSON.stringify(value));
    seed('rooms', [{ name: room, count: 4, mode: 'random' }]);
    seed('user_accounts', Object.fromEntries(accounts.map(username => [
      username, { username, password, rooms: [room, '待机'], points: 20 }
    ])));
    seed('adminAccounts', { admin: { username: '本机管理', password } });
  }

  const logs = [];
  const clients = [];
  const timers = new Set();
  let listen, fail;
  const ready = new Promise((resolve, reject) => { listen = resolve; fail = reject; });
  const modules = {
    util: require('node:util'), zlib: require('node:zlib'),
    express: desktop('express'), 'socket.io': desktop('socket.io'), path, crypto: require('node:crypto'),
    fs: { ...fs, appendFile(_name, _line, done) { done(null); } },
    http: {
      createServer(app) {
        const server = http.createServer(app);
        const bind = server.listen.bind(server);
        server.listen = () => bind(0, '127.0.0.1', () => listen(server.address().port));
        server.once('error', fail);
        return server;
      }
    }
  };
  const ctx = vm.createContext({
    __dirname: dir, Buffer, setImmediate, clearTimeout, clearInterval,
    setTimeout(fn, delay, ...args) {
      const timer = setTimeout(fn, delay, ...args);
      timers.add(timer);
      return timer;
    },
    setInterval() { return { unref: noop }; },
    process: { pid: process.pid, on: noop, exit: code => fail(new Error('启动失败 ' + code)) },
    console: { log: line => logs.push(line), error: noop, warn: noop },
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; }
  });
  const get = expression => vm.runInContext(expression, ctx);
  let restarted = false;
  async function stop() {
    for (const client of clients) client.disconnect();
    if (get('typeof io') !== 'undefined') await new Promise(resolve => get('io').close(resolve));
    for (const timer of timers) clearTimeout(timer);
  }
  t.after(async () => {
    if (restarted) return;
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  vm.runInContext(source, ctx, { filename });
  const url = 'http://127.0.0.1:' + await ready;

  async function login(accountId, extra = {}) {
    const client = browser.io(url, { transports: ['websocket'], forceNew: true, reconnection: false });
    clients.push(client);
    const inbox = [];
    client.on('message', msg => inbox.push(msg));
    const send = msg => client.emit('message', msg);
    async function next(types, match = () => true, timeout = 6000) {
      const accepts = msg => [types].flat().includes(msg.type) && match(msg);
      const index = inbox.findIndex(accepts);
      if (index !== -1) return inbox.splice(index, 1)[0];
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          client.off('message', onMessage);
          reject(new Error(accountId + ' 等待 ' + types + ' 超时，收到 ' + inbox.map(m => m.type).join(', ')));
        }, timeout);
        function onMessage(msg) {
          if (!accepts(msg)) return;
          clearTimeout(timer);
          client.off('message', onMessage);
          inbox.splice(inbox.indexOf(msg), 1);
          resolve(msg);
        }
        client.on('message', onMessage);
      });
    }
    const request = { type: 'login', accountId, version: clientVersion, ...extra };
    send(request);
    const { key } = await next('login-key');
    send({ ...request, key, password: createHash('sha256').update(password + key).digest('hex') });
    const info = await next(['login-success', 'login-error']);
    assert.equal(info.type, 'login-success');
    const uid = String(100000001 + accounts.indexOf(accountId));
    const online = (overrides = {}) => {
      send({ type: 'user-online', username: accountId, uid, room, notHost: accountId !== 'A', ...overrides });
      return next(['user-online-success', 'error', 'info']);
    };
    async function close() {
      const closed = once(get('io').sockets.sockets.get(client.id), 'disconnect');
      client.disconnect();
      await closed;
    }
    const unfreeze = data => client.timeout(6000).emitWithAck('self-unfreeze', data);
    return { send, next, online, close, info, uid, id: client.id, inbox, client, unfreeze };
  }
  async function restart() {
    await stop();
    restarted = true;
    return start(t, { dir, password });
  }
  return { dir, logs, get, login, url, restart };
}

test('旧版客户端可登录，管理端设置的发布版本与桌面、团购清单和版本接口一致', async t => {
  const html = fs.readFileSync(path.resolve(__dirname, '../client/index.html'), 'utf8');
  const lock = desktop('./package-lock.json');
  assert.equal(html.match(/const VERSION = '([^']+)'/)[1], clientVersion);
  assert.equal(lock.version, clientVersion);
  assert.equal(lock.packages[''].version, clientVersion);
  const groupPurchasingVersion = require('../js/ArtifactsGroupPurchasing/manifest.json').version;
  const compare = vm.runInNewContext('(' + html.match(/function compareVersions\([\s\S]+?\n        \}/)[0] + ')');
  assert.equal(compare('2.2.1', clientVersion), -1);
  assert.equal(compare('2.8.4', groupPurchasingVersion), -1);

  const app = await start(t);
  const admin = await app.login('admin', { isAdminLogin: true });
  const old = await app.login('A', { version: '2.2.1' });
  admin.send({ type: 'update-versions', clientVersion, groupPurchasingVersion });
  assert.equal((await admin.next('update-versions-result')).data.success, true);
  admin.send({ type: 'get-versions' });
  const { serverVersion } = (await admin.next('versions-result')).data;
  assert.equal(compare('1.4.0', serverVersion), -1);
  old.send({ type: 'check-version' });
  const expected = { version: clientVersion, groupPurchasingVersion };
  assert.deepEqual({ ...(await old.next('version-check-result')).data }, { ...expected, serverVersion });
  const result = await fetch(app.url + '/api/version', { signal: AbortSignal.timeout(4500) });
  assert.deepEqual(await result.json(), expected);
});

// 在临时目录放两种按不同日期分卷的日志，实际执行桌面 IPC、渲染页、Socket.IO 和管理页下载。
test('自助解冻实连：先解冻，原文跨日分卷上传，重启后管理员下载与原件逐字节一致',
  t => verifyUnfreezeLogs(t, false));
test('自助解冻实连：BGI 每份最多 5 MiB，超限不传，途中超限清除分片，莫酱大日志仍传',
  t => verifyUnfreezeLogs(t, true));

async function verifyUnfreezeLogs(t, checkLimit) {
  const app = await start(t);
  const desktopClient = await app.login('B');
  const phone = await app.login('B', { isMobile: true });
  const other = await app.login('B');
  const dates = ['2026-12-19T15:59:00Z', '2026-12-19T16:02:00Z'].map(value => Date.parse(value));
  const freeze = { id: randomUUID(), frozenAt: Date.now(),
    rides: dates.map((createdAt, i) => ({ rideId: '本地测试-' + i, createdAt })) };
  const account = app.get('userAccounts').B;
  Object.assign(account, { isFrozen: true, autoFreeze: freeze });
  const request = { action: 'apply', freezeId: freeze.id };
  assert.ok((await phone.unfreeze(request)).error);
  assert.equal((await desktopClient.online()).type, 'error');
  desktopClient.send({ type: 'get-current-user-info' });
  const info = (await desktopClient.next('user-info')).data;
  assert.equal(info.selfUnfreeze.id, freeze.id);

  const clientRoot = path.join(app.dir, 'desktop-log'), bgiFolder = path.join(app.dir,'测试BGI');
  fs.mkdirSync(clientRoot);
  fs.mkdirSync(path.join(bgiFolder, 'log'), { recursive: true });
  const limit = 5 * 1024 * 1024;
  const large = 'better-genshin-impact20261220_002.log';
  const growing = 'better-genshin-impact20261220_003.log';
  const received = [];
  const originals = new Map([
    ['log-2026-12-19.txt', Buffer.from('原文（含中文）\r\n'.repeat(220000))],
    ['better-genshin-impact20261219.log', Buffer.from('本机第一天\r\n')],
    ['better-genshin-impact20261220.log', Buffer.from([0xef, 0xbb, 0xbf, 0xc4, 0xe3, 0xba, 0xc3, 13, 10])],
    ['better-genshin-impact20261220_001.log', require('node:crypto').randomBytes(100000)]
  ]);
  if (checkLimit) {
    // 大量相同字节压缩后很小，按原文件大小判定。已有分卷和边界文件的总大小也超过 5 MiB。
    originals.set('log-2026-12-19.txt', Buffer.alloc(limit + 1, 65));
    originals.set('better-genshin-impact20261219.log', Buffer.alloc(limit, 66));
    fs.writeFileSync(path.join(bgiFolder, 'log', large), Buffer.alloc(limit + 1, 67));
    const changing = path.join(bgiFolder, 'log', growing);
    fs.writeFileSync(changing, Buffer.alloc(limit, 68));
    app.get('io').sockets.sockets.get(desktopClient.id).on('self-unfreeze', data => {
      if (data.action !== 'upload') return;
      received.push(data.name);
      if (data.name === growing && !data.offset) fs.appendFileSync(changing, 'X');
    });
  }
  for (const [name, contents] of originals) {
    fs.writeFileSync(path.join(name.endsWith('txt') ? clientRoot : path.join(bgiFolder, 'log'), name), contents);
  }
  fs.writeFileSync(path.join(clientRoot, 'log-2026-12-20.txt'), '无关日期');
  fs.writeFileSync(path.join(bgiFolder, 'log', 'config.json'), '无关文件');
  const main = fs.readFileSync(path.resolve(__dirname, '../client/main.js'), 'utf8');
  const ipc = new Map(), sender = {};
  const native = vm.createContext({
    ipcMain: { handle: (id, fn) => ipc.set(id, fn), on: (id, fn) => ipc.set(id, fn) },
    mainWindow: { webContents: sender }, dialog: { showMessageBox: async () => ({ response: 0 }) },
    path, fs, require, Buffer, crypto: require('node:crypto'), desktopConfig: { bgiFolder },
    getClientLogDirectory: () => clientRoot,
    Date: class extends Date {
      getFullYear() { return new Date(+this + 28800000).getUTCFullYear(); }
      getMonth() { return new Date(+this + 28800000).getUTCMonth(); }
      getDate() { return new Date(+this + 28800000).getUTCDate(); }
    }
  });
  vm.runInContext(main.slice(main.indexOf('let unfreezeConsent;'), main.indexOf("ipcMain.handle('list-remote-executables'")), native);
  const window = { addEventListener: noop };
  const invoke = (id, data) => ipc.get(id)({ sender }, data);
  const bridge = { ipcRenderer: { invoke, send: invoke }, contextBridge: {
    exposeInMainWorld(name, api) { window[name] = api; }
  } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../client/preload.js'), 'utf8'),
    { window, require: name => { assert.equal(name, 'electron'); return bridge; } });
  const list = ipc.get('list-unfreeze-logs');
  let uploadedId;
  ipc.set('list-unfreeze-logs', async (...args) => {
    assert.equal(account.isFrozen, false, '开始读取日志时已经解冻');
    uploadedId = account.lastSelfUnfreeze.id;
    assert.ok((await other.unfreeze({ action: 'finish', id: uploadedId })).error);
    const result = await list(...args);
    assert.equal(result.bgiTooLarge, checkLimit);
    assert.ok(!result.files.some(file => file.name === large));
    fs.appendFileSync(path.join(clientRoot,'log-2026-12-19.txt'), '上传开始后新增的行');
    return result;
  });
  const elements = {};
  const doc = { getElementById: id => elements[id] ||= {} };
  const ui = { window, socket: desktopClient.client, document: doc, accountId: 'B', isLoggedIn: true,
    info, addLog: noop, refreshAccountInfo: noop, showAlertModal: (_title, msg) => assert.fail(msg),
    setTimeout, clearTimeout };
  const html = fs.readFileSync(path.resolve(__dirname, '../client/index.html'), 'utf8');
  await vm.runInNewContext(html.slice(html.indexOf('let unfreezeOffer ='), html.indexOf('// 刷新房间信息')) +
    '\nupdateAccountInfo(info);requestSelfUnfreeze({isTrusted:true})', ui);
  assert.ok(uploadedId);
  assert.match(elements['unfreeze-notice'].textContent, checkLimit ? /已解冻.*BGI.*5 MiB/ : /日志已上传/);
  if (checkLimit) {
    assert.ok(!received.includes(large), '原文件超限时服务端不应收到任何分片');
    assert.equal(received.filter(name => name === growing).length, 1);
    assert.ok(!fs.readdirSync(app.get('selfUnfreezeDir')).some(name => name.endsWith('.part')));
  }
  assert.equal(vm.runInContext('unfreezeConsent',native), null);
  assert.equal((await phone.next('account-state')).data.frozen, false);
  assert.ok((await other.unfreeze({ action: 'list' })).error);
  assert.equal((await desktopClient.online()).type, 'user-online-success');
  const next = await app.restart();
  const admin = await next.login('admin', { isAdminLogin: true });
  const { records } = await admin.unfreeze({ action:'list' });
  assert.equal(records.length, 1);
  assert.equal(records[0].id, uploadedId);
  assert.equal(records[0].status, checkLimit ? 'partial' : 'complete');
  assert.equal(!!records[0].bgiTooLarge, checkLimit);
  assert.equal(records[0].files.length, originals.size);
  const member = await next.login('B');
  assert.ok((await member.unfreeze({ action: 'download', id: uploadedId, index: 0, offset: 0 })).error);
  const adminHtml = fs.readFileSync(path.resolve(__dirname, '../admin/admin.html'), 'utf8');
  const saved = new Map();
  const page = vm.createContext({ socket: admin.client, adminAuthenticated: true, document: doc,
    Blob, Response, DecompressionStream, record: records[0], downloadFile: (name, blob) => saved.set(name, blob) });
  vm.runInContext(adminHtml.slice(adminHtml.indexOf('let unfreezeView ='), adminHtml.indexOf('// 切换到用户管理面板')) +
    '\nunfreezeView = {source: socket}', page);
  for (let index = 0; index < originals.size; index++) {
    page.index = index;
    await vm.runInContext('downloadUnfreezeFile(unfreezeView,record,index,{})', page);
  }
  assert.equal(saved.size, originals.size);
  for (const [name, blob] of saved) assert.ok(originals.get(name)?.equals(Buffer.from(await blob.arrayBuffer())), name);
}

test('自助解冻实连：仅有超限 BGI 日志时保留跳过原因，服务端拒绝接收超过上限的文件', async t => {
  const app = await start(t);
  const admin = await app.login('admin', { isAdminLogin: true });
  for (const accountId of ['A', 'B']) {
    const user = await app.login(accountId);
    const row = app.get('userAccounts')[accountId], createdAt = Date.now(), freezeId = randomUUID();
    Object.assign(row, { isFrozen: true, autoFreeze: { id: freezeId, frozenAt: createdAt, rides: [{ createdAt, rideId: '模拟' }] } });
    const { id } = await user.unfreeze({ action: 'apply', freezeId });
    if (accountId === 'A') {
      const result = await user.unfreeze({ action: 'finish', id, bgiTooLarge: true, incomplete: true });
      assert.equal(result.status, 'skipped');
    } else {
      const date = new Date(createdAt).toISOString().slice(0, 10).replace(/-/g, '');
      const result = await user.unfreeze({ action: 'upload', id, name: 'better-genshin-impact' + date + '_001.log',
        size: 5 * 1024 * 1024 + 1, offset: 0, chunk: Buffer.alloc(96 * 1024) });
      assert.ok(result.error);
    }
    const record = (await admin.unfreeze({ action: 'list' })).records.find(r => r.id === id);
    assert.equal(record.status, accountId === 'A' ? 'skipped' : 'failed');
    if (accountId === 'A') assert.equal(record.bgiTooLarge, true);
    assert.equal(record.files.length, 0);
    assert.equal(row.isFrozen, false);
  }
  assert.ok(fs.readdirSync(app.get('selfUnfreezeDir')).every(name => name.endsWith('.json')));
});

test('自助解冻实连：日志缺失、部分上传后断线都不撤回解冻，未传完的文件不可下载', async t => {
  const app = await start(t);
  const admin = await app.login('admin', { isAdminLogin:true });
  for (const accountId of ['A', 'B', 'C', 'D']) {
    const user = await app.login(accountId);
    const row = app.get('userAccounts')[accountId], createdAt = Date.now(), freezeId = randomUUID();
    Object.assign(row, { isFrozen: true, autoFreeze: { id: freezeId, frozenAt: createdAt, rides: [{ createdAt, rideId: '模拟' }] } });
    const { id, ok } = await user.unfreeze({ action: 'apply', freezeId });
    assert.ok(ok);
    if (accountId === 'A') {
      await user.unfreeze({ action: 'finish', id, incomplete: true });
    } else {
      const name = 'log-' + new Date(createdAt).toISOString().slice(0, 10) + '.txt';
      const chunk = Buffer.alloc(96 * 1024, 65);
      const size = accountId === 'C' ? chunk.length : chunk.length + 1;
      assert.ok((await user.unfreeze({ action: 'upload', id, name, size, offset: 0, chunk })).ok);
      if (accountId === 'B') await user.close();
      if (accountId === 'C') await user.unfreeze({ action: 'finish', id, incomplete: true });
      if (accountId === 'D') {
        // 第一份读到一半消失，后续 BGI 分卷仍可原样保存。
        assert.ok((await user.unfreeze({ action: 'skip', id })).ok);
        const date = new Date(createdAt).toISOString().slice(0, 10).replace(/-/g, '');
        assert.ok((await user.unfreeze({ action: 'upload', id, name: 'better-genshin-impact' + date + '.log',
          size: 2, offset: 0, chunk: Buffer.from('OK') })).ok);
        await user.unfreeze({ action: 'finish', id });
      }
    }
    assert.equal(row.isFrozen, false);
    const record = (await admin.unfreeze({ action:'list' })).records.find(r => r.id === id);
    assert.equal(record.status, ({ A: 'missing', B: 'interrupted', C: 'partial', D: 'partial' })[accountId]);
    const file = await admin.unfreeze({ action: 'download', id, index: 0, offset: 0 });
    if (accountId === 'A' || accountId === 'B') assert.ok(file.error);
    if (accountId === 'D') {
      assert.equal(record.files.length, 1);
      assert.equal(Buffer.from(file.chunk).toString(), 'OK');
    }
  }
  assert.ok(!fs.readdirSync(app.get('selfUnfreezeDir')).some(file => file.endsWith('.part')));
});

test('同一连接重复上线只占一个位置，保留原排队时间，其他连接不能接管', async t => {
  const { login, get } = await start(t);
  const b = await login('B');
  assert.equal((await b.online()).type, 'user-online-success');
  const queue = get('roomUsers').get(room).users;
  const original = queue[0];
  const retry = await b.online();
  assert.equal(retry.type, 'user-online-success');
  assert.equal(queue.length, 1);
  assert.equal(queue[0], original);
  assert.equal((await b.online({ notHost: false })).type, 'error');
  const another = await login('B');
  assert.equal((await another.online()).type, 'error');
  assert.equal(queue[0].socketId, b.id);
});

test('仅队员多房间排队，迟到的重复下线不能移除其他房间', async t => {
  const { login, get } = await start(t);
  const b = await login('B');
  await b.online();
  await b.online({ room: '待机' });
  const offline = () => {
    b.send({ type: 'user-offline', room, uid: b.uid });
    return b.next(['user-offline-success', 'error']);
  };
  assert.equal((await offline()).type, 'user-offline-success');
  assert.equal((await offline()).type, 'error');
  assert.equal(get('roomUsers').get('待机').users.length, 1);
  await b.close();
  assert.equal(get('roomUsers').get('待机')?.users.length ?? 0, 0);
});

test('移动端主动查询与推送只含本账号的排队信息，重连时保留原本的角色偏好', async t => {
  const { login } = await start(t);
  const a = await login('A', { connectionName: '桌面' });
  const b = await login('B', { connectionName: '桌面' });
  const mobile = await login('B', { isMobile: true });
  await a.online();
  await b.online({ memberOnly: false });
  const pushed = await mobile.next('rooms-status', m => m.data[room].users.length === 2);
  mobile.send({ type: 'get-rooms-status' });
  const queried = await mobile.next('rooms-status', m => m.data[room].users.length === 2);
  assert.deepEqual(queried.allOnlineItems, pushed.allOnlineItems);
  assert.equal(queried.allOnlineItems.length, 1);
  assert.equal(queried.allOnlineItems[0].connectionId, b.info.connectionId);
  assert.equal(queried.allOnlineItems[0].memberOnly, false);
  assert.equal(queried.allOnlineItems[0].notHost, true);
  const own = await b.next('rooms-status', m => m.allOnlineItems.length === 1);
  assert.equal(own.allOnlineItems[0].isCurrentSocket, true);
});

async function match(app) {
  const team = await Promise.all(accounts.slice(0, 4).map(id => app.login(id)));
  for (const player of team) assert.equal((await player.online()).type, 'user-online-success');
  const notices = await Promise.all(team.map(p => p.next('ride-message-1')));
  const rideId = notices[0].rideId;
  assert.ok(notices.every((m, i) => m.rideId === rideId && m.seatUid === team[i].uid));
  const ready = (player, value = true, placeholderKey) => player.send({
    type: 'ride-ready', rideId, uid: player.uid, ready: value, placeholderKey,
    supportsLaunchAck: true, imageMeta: { hasImage: false }
  });
  return { team, rideId, ready };
}

test('发车准备中退出，已就绪者恢复排队，已断开连接和未就绪者不会被恢复', async t => {
  const app = await start(t);
  const { team: [a, b, c, d], rideId, ready } = await match(app);
  ready(a);
  ready(b);
  // 利用同一连接有序应答，保证前两席的就绪消息已到达。
  for (const p of [a, b]) {
    p.send({ type: 'get-current-user-info' });
    await p.next('user-info');
  }
  await b.close();
  assert.equal((await a.next('ride-cancel')).rideId, rideId);
  assert.deepEqual(Array.from(app.get('roomUsers').get(room).users, u => u.uid), [a.uid]);
  assert.equal(app.get('RideManager').activeRides.size, 0);
  assert.equal(app.get('userAccounts').A.points, 20);
  for (const p of [c, d]) assert.equal((await p.next('ride-cancel')).rideId, rideId);
});

async function launch(app, keys = []) {
  const { team, rideId, ready } = await match(app);
  for (const [index, p] of team.entries()) ready(p, true, keys[index]);
  await Promise.all(team.map(async p => {
    const notice = await p.next('ride-message-2');
    assert.equal(notice.rideId, rideId);
    assert.equal(notice.requireLaunchAck, true);
    p.send({ type: 'ride-started', uid: p.uid, rideId, success: true });
    p.send({ type: 'get-current-user-info' });
    await p.next('user-info');
  }));
  assert.equal(app.get('RideManager').activeRides.size, 0);
  return { team, rideId };
}

test('四人实连发车、乱序炸车上报和重复回执，管理端读回最终归责且积分只结算一次', async t => {
  const app = await start(t);
  const { team: [a, b, c, d], rideId } = await launch(app);
  const admin = await app.login('admin', { isAdminLogin: true });
  const getRide = async () => {
    admin.send({ type: 'get-ride-records', date: rideId.slice(0, 10) });
    return (await admin.next('ride-records')).data.find(ride => ride.rideId === rideId);
  };
  const report = async (sender, evidence = {}) => {
    const reportId = randomUUID();
    const crashInfo = { reporter: { uid: sender.uid },
      crashType: sender === a ? 'waitForExpectedPlayers' : 'playerTimeoutEnterWorld', ...evidence };
    sender.send({ type: 'report-crash', reportId, rideIdentifier: rideId, crashInfo: { rideIdentifier: rideId, crashInfo } });
    return (await sender.next('report-ack', m => m.reportId === reportId)).success;
  };
  assert.equal((await getRide()).charged, true);
  assert.equal((await a.online()).type, 'error');
  assert.equal(await report(await app.login('E')), false);
  assert.equal(await report(b), true);
  assert.equal(await report(b), true);
  assert.equal(await report(a, { evidenceVersion: 2, enteredUids: [b.uid, d.uid], missingUids: [c.uid] }), true);
  const collecting = await getRide();
  assert.equal(collecting.pendingCrashReports.length, 2);
  assert.ok(Math.abs(collecting.crashDeadline - collecting.pendingCrashReports[0].reportedAt - 120000) < 1000);
  if (process.env.MOJANG_REAL_CLOCK === '1') {
    await new Promise(resolve => setTimeout(resolve, collecting.crashDeadline - Date.now() + 500));
  } else {
    app.get('processCrashReports')(rideId);
  }
  const record = await getRide();
  assert.equal(record.status, 'crashed');
  assert.equal(record.crashVerdict.reason, 'verified-missing');
  assert.deepEqual(Array.from(record.crashVerdict.atFaultUids), [c.uid]);
  assert.equal(await report(d), true);
  assert.equal((await getRide()).crashReports.length, 2);
  const points = app.get('userAccounts');
  assert.deepEqual([points.A.points, points.B.points, points.C.points, points.D.points], [22, 23, 15, 23]);
});

for (const timely of [false,true]) {
  test('四人实连共同判责与断线补传，第三名队员' + (timely ? '收证期已入场' : '结案后才补报'), async t => {
    const app = await start(t);
    const { team: [a,b,c,d], rideId } = await launch(app);
    const admin = await app.login('admin', { isAdminLogin:true });
    const ack = async (client, message) => {
      const reportId=randomUUID();
      client.send({...message,reportId});
      assert.equal((await client.next('report-ack',m=>m.reportId===reportId)).success,true);
    };
    const report = client => ack(client, {type:'report-crash',rideIdentifier:rideId,
      crashInfo:{reporter:{uid:client.uid},crashType:'playerTimeoutEnterWorld'}});
    const at=Date.now();
    await d.close();
    await report(c);
    await report(c);
    await report(b);
    const back=await app.login('D');
    const step = () => ack(back,{type:'report-ride-progress',rideId,uid:d.uid,stage:'entered',at,player:2});
    if (timely) await step();
    const pending=app.get('pendingCrashRides').get(rideId);
    assert.equal(pending.reports.length,2);
    if (process.env.MOJANG_REAL_CLOCK === '1') {
      await new Promise(resolve=>setTimeout(resolve,pending.ride.crashDeadline-Date.now()+500));
    } else app.get('processCrashReports')(rideId);
    await step();
    await report(back);
    await report(c);
    admin.send({type:'get-ride-records',date:rideId.slice(0,10)});
    const ride=(await admin.next('ride-records')).data.find(r=>r.rideId===rideId);
    assert.equal(ride.steps,undefined);
    assert.equal(ride.crashReports.length,2);
    assert.equal(ride.crashVerdict.reason,timely ? 'reported-failures' : 'host-and-unreported-guest');
    assert.deepEqual(Array.from(ride.crashVerdict.atFaultUids),timely ? [c.uid,b.uid] : [a.uid,d.uid]);
    admin.send({type:'get-ride-progress',rideId,requestId:72});
    const reply=await admin.next('ride-progress',m=>m.requestId===72);
    assert.equal(reply.steps.filter(s=>s.stage==='launch').length,4);
    const entries=reply.steps.filter(s=>s.stage==='entered');
    assert.deepEqual(Array.from(entries,s=>[s.seat,s.player,s.uid,!!s.late]),[[4,2,d.uid,!timely]]);
    const points=app.get('userAccounts');
    const ids=['A','B','C','D'];
    assert.deepEqual(ids.map(k=>points[k].points),timely ? [22,15,15,23] : [14,23,23,15]);
    const counts=app.get('crashFreezeState');
    assert.deepEqual(ids.map(k=>counts.get(points[k])?.count || 0),timely ? [0,1,1,0] : [1,0,0,1]);
    assert.equal(app.get('pendingCrashRides').size,0);
  });
}

test('同一桌面多 UID 不能占用两席，不同桌面即使同账号也能一起发车', async t => {
  const app = await start(t);
  const a = await app.login('A');
  const b = await app.login('B');
  const c = await app.login('B');
  const d = await app.login('D');
  await a.online();
  await b.online();
  await b.online({ uid: '100000099', username: '备用' });
  await c.online({ uid: '100000003', username: '丙' });
  await d.online();
  const msg = await a.next('ride-message-1');
  assert.deepEqual(Array.from(msg.rideInfo.members, member => member.uid), [b.uid, '100000003', d.uid]);
  assert.deepEqual(Array.from(app.get('roomUsers').get(room).users, user => user.uid), ['100000099']);
});

test('第 5 人离开使房间回收后，取消发车仍恢复已就绪的席位并保持先后顺序', async t => {
  const app = await start(t);
  const { team: [a, b, c, d], ready } = await match(app);
  const extra = await app.login('E');
  await extra.online();
  await extra.close();
  assert.equal(app.get('roomUsers').has(room), false);
  ready(a);
  ready(b);
  ready(c);
  ready(d, false);
  await a.next('ride-cancel');
  assert.deepEqual(Array.from(app.get('roomUsers').get(room)?.users || [], item => item.uid), [a.uid, b.uid, c.uid]);
});

test('管理端移动用户到已有该 UID 的房间时两边都不改动', async t => {
  const app = await start(t);
  const admin = await app.login('admin', { isAdminLogin: true });
  const b = await app.login('B');
  await b.online();
  await b.online({ room: '待机' });
  admin.send({ type: 'move-user', uid: b.uid, fromRoom: '待机', toRoom: room });
  assert.equal((await admin.next(['error', 'user-moved'])).type, 'error');
  for (const name of ['待机', room]) assert.equal(app.get('roomUsers').get(name).users.length, 1);
});

test('桌面、团购自动和手机上线均在目标桌面检查，拒绝时不入队，不影响待机或旧版', async t => {
  const app = await start(t);
  const pc = await app.login('B', { supportsRidePrecheck:true });
  const other = await app.login('B', { supportsRidePrecheck:true });
  const old = await app.login('C', { version:'2.2.1' });
  const mobile = await app.login('B', { isMobile:true });
  const html = fs.readFileSync(path.resolve(__dirname, '../client/index.html'),'utf8');
  const ctx = vm.createContext({
    window: { addEventListener: noop, electronAPI:{ checkRideSetup:async () => '' } },
    document: { getElementById:()=>({}) }, addEventListener:noop, noop, localStorage:{getItem:()=>null},
    socketClient:pc.client, uid:pc.uid, setTimeout, clearTimeout
  });
  const run = code => vm.runInContext(code, ctx);
  run(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  run("socket=socketClient; isLoggedIn=true; accountId='B'; addLog=noop; getBgiFolderPath=()=> '本机目录'");
  let count = 0, wrong = 0;
  pc.client.on('ride-precheck', (request, reply) => {
    count++;
    run('checkBeforeOnline')(request, reply);
  });
  other.client.on('ride-precheck', (_request, reply) => { wrong++; reply({ok:true}); });
  const queue = () => app.get('roomUsers').get(room)?.users || [];
  const onlineByPhone = async () => {
    const requestId=randomUUID();
    mobile.send({type:'mobile-command',data:{command:'online',requestId,targetConnectionId:pc.info.connectionId,
      params:{uid:pc.uid,username:'B',roomName:room,notHost:true}}});
    const result=(await mobile.next('mobile-command-result')).data;
    assert.equal(result.requestId,requestId);
    assert.equal(result.targetConnectionId,pc.info.connectionId);
    return result;
  };
  const desktopError = await pc.online();
  assert.equal(desktopError.requestType,'ride-precheck');
  assert.match(desktopError.message,/本机撮合.*没有匹配的发车调度/);
  const notice = await mobile.next('ride-error');
  assert.equal(notice.targetConnectionId,pc.info.connectionId);
  assert.equal(notice.message,desktopError.message);
  assert.equal(notice.room,room);
  run("schedules=[{trigger:{type:'trigger-ride',config:{uid:'不匹配',username:'B'}},action:{type:'start-online-dragon',config:{jsFolder:'模拟脚本',configName:'联机'}}}]");
  const mobileError = await onlineByPhone();
  assert.equal(mobileError.success,false);
  assert.match(mobileError.message,/UID 与发车调度不一致/);
  assert.equal((await pc.next('error')).message,mobileError.message);
  assert.equal(mobile.inbox.filter(m => m.type === 'ride-error').length,0);
  const automatic = await pc.online({rideIdentifier:'本车'});
  assert.match(automatic.message,/UID 与发车调度不一致/);
  assert.equal((await mobile.next('ride-error')).message,automatic.message);
  assert.equal(queue().length,0);
  assert.equal((await pc.online({room:'待机'})).type,'user-online-success');
  assert.equal(count,3);
  assert.equal((await old.online()).type,'user-online-success');
  run('schedules[0].trigger.config.uid=uid');
  assert.equal((await onlineByPhone()).executed,true);
  assert.equal((await pc.next('user-online-success')).data.uid,pc.uid);
  assert.equal(queue().filter(u=>u.socketId===pc.id).length,1);
  assert.equal(count,4);
  assert.equal(wrong,0);
  assert.ok(app.logs.some(s=>s.includes('上线前检查未通过')&&s.includes('UID 与发车调度不一致')));
});

test('上线检查并行但同 UID 按发送顺序入队，待机不抢主房，其他 UID 不等', {timeout:10000}, async t => {
  const app = await start(t);
  const pc = await app.login('A', { supportsRidePrecheck:true });
  const extra = '另一发车房';
  app.get('rooms').push({name:extra, mode:'random', count:4});
  app.get('userAccounts').A.rooms.push(extra);
  let first;
  const checked = [];
  pc.client.on('ride-precheck', (request, reply) => {
    checked.push([request.uid, request.room]);
    if (request.room === room && request.uid === pc.uid) first = reply;
    else reply({ok:true});
  });
  const request = {type:'user-online', username:'A', uid:pc.uid, room, notHost:false};
  pc.send(request);
  pc.send({...request, room:extra, notHost:true});
  pc.send({...request, room:'待机', notHost:true});
  pc.send({...request, uid:'199999999'});
  const next = () => pc.next(['user-online-success','error']);
  assert.equal((await next()).data?.uid,'199999999');
  assert.equal(app.get('RideManager').onlineChecks.size,3);
  assert.deepEqual(checked,[[pc.uid,room],[pc.uid,extra],['199999999',room]]);
  first({ok:true});
  for (const name of [room,extra,'待机']) {
    const result = await next();
    assert.equal(result.data?.room,name);
    assert.equal(result.data.uid,pc.uid);
    assert.equal(app.get('roomUsers').get(name).users.filter(u=>u.uid===pc.uid).length,1);
  }
  assert.equal(app.get('RideManager').onlineChecks.size,0);
});

test('同 UID 首房检查拒绝不阻塞后房，先后回执都保留正确的房间', {timeout:10000}, async t => {
  const app = await start(t);
  const pc = await app.login('A', {supportsRidePrecheck:true});
  const extra = '第二房';
  app.get('rooms').push({name:extra, mode:'random', count:4});
  app.get('userAccounts').A.rooms.push(extra);
  const request = {type:'user-online', username:'A', uid:pc.uid, room, notHost:false};
  for (const ok of [false,true]) {
    const done = [];
    const both = new Promise(resolve => {
      pc.client.on('ride-precheck', (_msg,reply) => { done.push(reply); if (done.length === 2) resolve(); });
    });
    pc.send(request);
    pc.send({...request,room:extra,notHost:true});
    await both;
    pc.client.off('ride-precheck');
    if (ok) { done[0]({ok:true}); done[1]({ok:true}); }
    else { done[1]({ok:true}); done[0]({ok:false,reasonCode:'NO_RIDE'}); }
    const next = () => pc.next(['error','user-online-success']);
    const first = await next();
    if (ok) assert.equal(first.data.room,room);
    else assert.match(first.message,/没有匹配的发车调度/);
    assert.equal((await next()).data.room,extra);
    assert.equal(app.get('RideManager').onlineChecks.size,0);
    assert.equal(app.get('roomUsers').get(room).users.length,ok ? 1 : 0);
    for (const name of ok ? [room,extra] : [extra]) {
      pc.send({type:'user-offline',uid:pc.uid,room:name});
      await pc.next('user-offline-success');
    }
  }
});

test('上线检查撤销前一房后放行后一房，撤销后一房后旧检查不反向入队', async t => {
  const app = await start(t);
  const pc = await app.login('A', {supportsRidePrecheck:true});
  const request = {type:'user-online',username:'A',uid:pc.uid,room,notHost:false};
  for (const cancel of [room,'待机']) {
    const pending = new Promise(resolve => pc.client.once('ride-precheck', (_msg,reply) => resolve(reply)));
    pc.send(request);
    pc.send({...request,room:'待机',notHost:true});
    const reply = await pending;
    pc.send({type:'user-offline',uid:pc.uid,room:cancel});
    await pc.next('user-offline-success');
    if (cancel === '待机') reply({ok:true});
    const kept = cancel === room ? '待机' : room;
    assert.equal((await pc.next('user-online-success')).data.room,kept);
    if (cancel === room) reply({ok:true});
    pc.send({type:'user-offline',uid:pc.uid,room:kept});
    await pc.next('user-offline-success');
    assert.equal(app.get('RideManager').onlineChecks.size,0);
    for (const name of [room,'待机']) assert.equal(app.get('roomUsers').get(name)?.users.length || 0,0);
  }
});

test('上线检查使用管理员修改后的当前模式，等待期间换模式须重新申请', {timeout:10000}, async t => {
  const app = await start(t);
  const pc = await app.login('A', {supportsRidePrecheck:true});
  const admin = await app.login('admin', {isAdminLogin:true});
  const update = async (name,mode) => {
    admin.send({type:'edit-room-properties',roomName:name,newRoomName:name,roomMode:mode,roomCount:4});
    await admin.next('room-edited');
  };
  let count = 0;
  pc.client.once('ride-precheck', (_msg,reply) => { count++; reply({ok:false,reasonCode:'NO_RIDE'}); });
  const existing = await app.login('B');
  assert.equal((await existing.online({room:'待机'})).type,'user-online-success');
  await update('待机','random');
  assert.match((await pc.online({room:'待机'})).message,/没有匹配的发车调度/);
  assert.equal(count,1);
  const pending = new Promise(resolve => pc.client.once('ride-precheck', (_msg,reply) => resolve(reply)));
  const online = pc.online();
  const reply = await pending;
  await update(room,'none');
  reply({ok:true});
  assert.match((await online).message,/房间已变更/);
  pc.client.on('ride-precheck', (_msg,done) => { count++; done({ok:false}); });
  assert.equal((await pc.online()).type,'user-online-success');
  assert.equal(count,1);
  assert.deepEqual(Array.from(app.get('roomUsers').get('待机').users,u=>u.uid),[existing.uid]);
  assert.equal(app.get('roomUsers').get(room).users.length,1);
  // 内置待机房禁止改名，在已有一名用户的自建房验证改名和迟到回执。
  await update(room,'random');
  const third = await app.login('C', {supportsRidePrecheck:true});
  const checking = new Promise(resolve => third.client.once('ride-precheck', (_msg,done) => resolve(done)));
  third.send({type:'user-online',username:'C',uid:third.uid,room,notHost:true});
  const late = await checking;
  admin.send({type:'edit-room-name',roomName:room,newRoomName:'重命名房'});
  assert.equal((await admin.next(['room-edited','error'])).type,'room-edited');
  await third.next('info',e=>e.message.includes('房间已改名'));
  late({ok:true});
  third.send({type:'get-current-user-info'});
  await third.next('user-info');
  assert.equal(app.get('RideManager').onlineChecks.size,0);
  assert.equal(app.get('roomUsers').has(room),false);
  assert.deepEqual(Array.from(app.get('roomUsers').get('重命名房').users,u=>u.uid),[pc.uid]);
});

test('上线检查期间取消、冻结或断开手机，迟到的检查通过不能让用户入队', async t => {
  const app=await start(t);
  const pc=await app.login('B',{supportsRidePrecheck:true});
  const mobile=await app.login('B',{isMobile:true});
  const queue=()=>app.get('roomUsers').get(room)?.users||[];
  const checking=()=>new Promise(resolve=>pc.client.once('ride-precheck',(_msg,reply)=>resolve(reply)));
  const request={type:'user-online',uid:pc.uid,username:'B',room};
  let started=checking();
  pc.send(request);
  let reply=await started;
  pc.send({type:'user-offline',uid:pc.uid,room});
  await pc.next('user-offline-success');
  reply({ok:true});
  pc.send({type:'get-current-user-info'});
  await pc.next('user-info');
  assert.equal(queue().length,0);
  started=checking();
  pc.send(request);
  reply=await started;
  app.get('userAccounts').B.isFrozen=true;
  reply({ok:true});
  assert.match((await pc.next('error')).message,/冻结/);
  app.get('userAccounts').B.isFrozen=false;
  assert.equal(queue().length,0);
  started=checking();
  mobile.send({type:'mobile-command',data:{command:'online',requestId:randomUUID(),targetConnectionId:pc.info.connectionId,
    params:{uid:pc.uid,username:'B',roomName:room}}});
  reply=await started;
  await mobile.close();
  assert.equal(app.get('RideManager').onlineChecks.size,0);
  reply({ok:true});
  pc.send({type:'get-current-user-info'});
  await pc.next('user-info');
  assert.equal(queue().length,0);
  assert.equal(app.get('RideManager').onlineChecks.size,0);
});

test('上线前检查不可跨过凌晨清场、冻结后解冻或撤权后再授权，旧回执不影响同房新请求', {timeout:10000}, async t=>{
  const app=await start(t);
  const pc=await app.login('A',{supportsRidePrecheck:true});
  const admin=await app.login('admin',{isAdminLogin:true});
  const check=()=>new Promise(resolve=>{
    pc.client.once('ride-precheck',(_msg,done)=>resolve(done));
    pc.send({type:'user-online',uid:pc.uid,username:'A',room});
  });
  const account=app.get('userAccounts').A;
  for(const mode of ['凌晨清场','冻结','撤权']) {
    const old=await check();
    if (mode==='凌晨清场') {
      const timers=app.get('timerManager');
      const original=timers.setTimeout;
      let daily;
      try {
        timers.setTimeout=fn=>{ if (fn.name==='executeOfflineTask') daily=fn; };
        app.get('setupDailyOfflineTask')();
      } finally { timers.setTimeout=original; }
      await daily();
    }
    if(mode==='冻结') {
      account.isFrozen=true;
      app.get('offlineFrozenAccount')('A');
      account.isFrozen=false;
    }
    if(mode==='撤权') {
      for (const isGranted of [false,true]) {
        admin.send({ type:'update-room-permission',accountId:'A',room,isGranted });
        await admin.next('permission-updated');
      }
    }
    await pc.next('info',e=>e.message.includes('上线检查已停止'));
    const fresh=await check();
    old({ok:true});
    pc.send({type:'get-current-user-info'});
    await pc.next('user-info');
    assert.equal(app.get('roomUsers').get(room)?.users.length||0,0);
    assert.equal(app.get('RideManager').onlineChecks.size,1);
    fresh({ok:false,reasonCode:'NO_RIDE'});
    await pc.next('error',e=>e.requestType==='ride-precheck');
    assert.equal(app.get('RideManager').onlineChecks.size,0);
  }
});

test('新桌面不回应上线检查时超时拒绝，不回退为旧版直接排队', {timeout:12000}, async t => {
  const app=await start(t);
  const pc=await app.login('A',{supportsRidePrecheck:true});
  pc.send({type:'user-online',username:'A',uid:pc.uid,room});
  const error=await pc.next('error',()=>true,9000);
  assert.match(error.message,/未在 6 秒内完成检查/);
  assert.equal(app.get('roomUsers').get(room)?.users.length||0,0);
  assert.equal(app.get('RideManager').onlineChecks.size,0);
});

test('移动端上下线按指定桌面核对席位和执行结果，冻结时拒绝并回传实际原因', async t => {
  const app = await start(t);
  const b = await app.login('B');
  const other = await app.login('B');
  const mobile = await app.login('B', { isMobile: true });
  const command = async (peer, command) => {
    const requestId = randomUUID();
    mobile.send({ type: 'mobile-command', data: { targetConnectionId: peer.info.connectionId, command,
      requestId, params: { username: 'B', uid: b.uid, roomName: room, notHost: true } } });
    const result = (await mobile.next('mobile-command-result')).data;
    assert.equal(result.requestId, requestId);
    return result;
  };
  assert.equal((await command(b, 'online')).executed, true);
  assert.equal((await b.next('user-online-success')).data.uid, b.uid);
  assert.equal((await command(other, 'offline')).success, false);
  assert.equal(app.get('roomUsers').get(room).users.length, 1);
  assert.equal((await command(b, 'offline')).executed, true);
  assert.equal((await command(b, 'offline')).success, false);
  const admin = await app.login('admin', { isAdminLogin: true });
  admin.send({ type: 'toggle-freeze-user', accountId: 'B', isFrozen: true });
  await admin.next('freeze-user-success');
  assert.equal((await mobile.next('account-state')).data.frozen, true);
  const result = await command(b, 'online');
  assert.equal(result.success, false);
  assert.match(result.message, /冻结/);
});

test('移动端在回传前断线，桌面立即收到分片失败回执，服务端释放请求', async t => {
  const app = await start(t);
  const b = await app.login('B');
  const mobile = await app.login('B', { isMobile: true });
  const requestId = randomUUID();
  mobile.send({ type: 'mobile-command', data: {
    targetConnectionId: b.info.connectionId, command: 'get-client-log-tail', requestId
  } });
  const { params } = await b.next('mobile-control-command');
  assert.equal(params.targetSocketId, mobile.id);
  await mobile.close();
  assert.equal(app.get('remoteCommandTimers').size, 0);
  b.send({ type: 'mobile-command-data', targetSocketId: mobile.id, requestId,
    sequence: 0, totalChunks: 1, dataType: 'log-tail', chunk: new Uint8Array([1]) });
  const ack = await b.next('mobile-command-upload-ack', m => m.requestId === requestId, 1500);
  assert.equal(ack.success, false);
  assert.equal(ack.sequence, 0);
  assert.equal(app.get('remoteTransfers').size, 0);
});

test('新旧安装包 HTTP 下载、部分读取、文件不存在、锁定和客户端中断各有唯一结果', async t => {
  const app = await start(t);
  for (const name of ['client', 'JsScript']) fs.mkdirSync(path.join(app.dir, name), { recursive: true });
  const zip = path.join(app.dir, 'client', 'mojang.zip');
  const group = path.join(app.dir, 'JsScript', 'ArtifactsGroupPurchasing.zip');
  const regular = '/client/mojang.zip';
  const old = '/server/client/mojang.zip';
  const script = '/JsScript/ArtifactsGroupPurchasing.zip';
  const get = async (route, expected, options) => {
    const res = await fetch(app.url + route, { ...options, signal: AbortSignal.timeout(4500) });
    assert.equal(res.status, expected);
    return res.text();
  };
  await get(regular, 404);
  fs.writeFileSync(zip, 'desktop');
  fs.writeFileSync(group, 'script');
  assert.equal(await get(regular, 200), 'desktop');
  assert.equal(await get(old, 200), 'desktop');
  assert.equal(await get(script, 200), 'script');
  assert.equal(await get(script, 206, { headers: { Range: 'bytes=0-2' } }), 'scr');
  assert.equal(await get(regular, 200, { method:'HEAD' }), '');
  app.get('downloadLocks').client = true;
  await get(regular, 503);
  await get(old, 503);
  app.get('downloadLocks').client = false;
  app.get('downloadLocks').groupPurchasing = true;
  await get(script, 503);
  app.get('downloadLocks').groupPurchasing = false;
  fs.writeFileSync(zip, Buffer.alloc(6 * 1024 * 1024));
  await new Promise((resolve, reject) => {
    const req = http.get(app.url + old, res => {
      res.once('data', () => { res.destroy(); resolve(); });
    });
    req.on('error', reject);
    req.setTimeout(3500, () => req.destroy(new Error('未收到下载内容')));
  });
  for (let n = 0; n < 100 && app.get('activeDownloads').size; n++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(app.get('activeDownloads').size, 0);
  const results = app.logs.filter(line => /下载(完成|失败|中断|检查完成|分段完成):/.test(line));
  assert.equal(results.length, 7);
  assert.equal(results.filter(line => line.includes('下载完成:')).length, 3);
  assert.equal(results.filter(line => line.includes('失败:') && line.includes('404')).length, 1);
  assert.equal(results.filter(line => line.includes('中断:')).length, 1);
  assert.equal(app.logs.filter(line => line.includes('下载被锁定')).length, 3);
  for (const line of app.logs.filter(line => line.includes('下载开始:'))) {
    const id = line.split('下载开始: ')[1].split(' ')[0];
    assert.equal(results.filter(result => result.includes(id)).length, 1);
  }
});

test('同 UID 跨房只能由原连接操作，发车时多房请求分别保留，撤回者不恢复', async t => {
  const app = await start(t);
  const [a, b, c, d, sibling] = await Promise.all(['A', 'B', 'C', 'D', 'B'].map(id => app.login(id)));
  await b.online({ room:'待机' });
  for (const player of [sibling, c]) {
    assert.equal((await player.online({ uid:b.uid, room })).type, 'error');
  }
  const other = '临时房间';
  app.get('rooms').push({ name:other, mode:'none', count:4 });
  app.get('userAccounts').B.rooms.push(other);
  for (const player of [a,b,c,d]) await player.online();
  const { rideId } = await b.next('ride-message-1');
  for (const name of ['待机', other, other]) assert.equal((await b.online({ room:name })).type, 'info');
  for (const p of [a,b,c,d]) p.send({ type:'ride-ready', uid:p.uid, rideId, ready:p !== d });
  await b.next('ride-cancel');
  for (const name of [room, '待机', other]) {
    assert.equal(app.get('roomUsers').get(name).users.filter(r => r.uid === b.uid).length, 1);
  }
  assert.equal(app.get('RideManager').pendingOnlineRequests.size, 0);
});

test('管理端分段查看日志，跨 UTF-8 分块、追加、全日筛选和旧版下载均可核对', async t => {
  const app = await start(t);
  const admin = await app.login('admin', { isAdminLogin:true });
  const user = await app.login('A');
  const fileName = '2025-01-10.log';
  const file = path.join(app.dir, 'log', fileName);
  const rows = Array.from({ length: 1234 }, (_, n) =>
    '[12:59:00] [' + (n % 3 === 0 ? 'POINTS' : 'RIDE') + '] 第' + n + '行 测试内容📝' +
    (n === 6 || n === 201 || n === 1002 ? ' [积分+]。' : '') + (n % 5 === 0 ? ' [POINTS]' : ''));
  fs.writeFileSync(file, rows.join('\r\n') + '\r\n');
  let id = 0;
  async function read(before = null, event = 'all', keyword = '') {
    const page = { id: ++id, before, event, keyword };
    admin.send({ type:'get-log-file-content', fileName, page });
    const response = await admin.next('log-file-content', msg => msg.page?.id === page.id);
    assert.equal(response.fileName, fileName);
    return response;
  }
  user.send({ type:'get-log-file-content', fileName, page: { id:1, before:null, event:'all', keyword:'' } });
  assert.match((await user.next('error')).message, /权限/);
  const latest = await read();
  assert.equal(latest.content, rows.slice(-200).join('\n'));
  assert.equal(latest.page.lines, 200);
  assert.ok(latest.page.nextBefore > 0);
  const added = '[13:00:00] [INFO] 追加记录';
  fs.appendFileSync(file, added);
  const all = [latest.content];
  let cursor = latest.page.nextBefore;
  for (let n = 0; cursor !== null && n < 10; n++) {
    const chunk = await read(cursor);
    assert.equal(chunk.page.before, cursor);
    cursor = chunk.page.nextBefore;
    all.unshift(chunk.content);
  }
  assert.equal(cursor, null);
  assert.equal(all.join('\n'), rows.join('\n'));
  assert.equal((await read(latest.page.before)).content, latest.content);
  assert.ok((await read()).content.endsWith(added));
  const hits = await read(null, 'POINTS', '[积分+]');
  assert.equal(hits.content, [rows[6], rows[201], rows[1002]].join('\n'));
  assert.equal(hits.page.nextBefore, null);
  assert.equal((await read(null, 'INFO', '不存在')).page.lines, 0);
  assert.equal((await read(null, 'POINTS')).content, rows.filter((_, i) => i % 3 === 0).slice(-200).join('\n'));
  admin.send({ type:'download-log-file', fileName });
  const download = await admin.next('log-file-download');
  assert.equal(download.content, fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, '');
  assert.match((await read(latest.page.nextBefore)).page.error, /刷新/);
  assert.equal((await read()).content, '');
  admin.send({ type:'get-log-file-content', fileName, page:{ id:999, before:-1, event:'all', keyword:'' } });
  assert.match((await admin.next('error')).message, /分页/);
});

// 显式指定后才对工作区内已归档的四天日志做只读比对。失败时只输出行数或偏移，不回显日志正文。
if (process.env.MOJANG_LOG_REPLAY === '1') {
  test('对照 12 月 21 至 24 日日志，所有分段按字节和行顺序还原，无漏行、乱码或重复', async t => {
    const app = await start(t);
    for (const day of [21,22,23,24]) {
      const file = path.resolve(__dirname, '../other/2026-12-' + day + '.log');
      const raw = fs.readFileSync(file);
      const lines = raw.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
      let firstSize, pages = 0, end = lines.length, before = null;
      do {
        const page = await app.get('readLogPage')(file, { before, keyword:'', event:'all' }, () => true);
        assert.ok(!page.error && page.lines > 0 && page.lines <= 200);
        if (!pages) firstSize = Buffer.byteLength(page.content);
        assert.ok(page.content === lines.slice(end - page.lines, end).join('\n'), '第 ' + pages + ' 段内容不符');
        end -= page.lines;
        before = page.nextBefore;
        pages++;
      } while (before !== null && pages <= lines.length);
      assert.equal(end, 0);
      const points = lines.filter(line => /^\[[^\]]+\] \[POINTS\]/.test(line) && line.includes('发车积分已提交'));
      const result = await app.get('readLogPage')(file, { before:null, keyword:'发车积分已提交', event:'POINTS' }, () => true);
      assert.ok(result.content === points.slice(-200).join('\n'));
      t.diagnostic(day + ' 日 ' + lines.length + ' 行，' + pages + ' 段，原文件 ' + raw.length + ' 字节，首段 ' + firstSize + ' 字节');
    }
  });
}

test('服务端搜索返回整天的出现次数与局部原文，跨段双向查看、压缩和原件下载一致', async t => {
  const app = await start(t);
  const admin = await app.login('admin', { isAdminLogin: true });
  const fileName = '2025-02-21.log';
  const file = path.join(app.dir, 'log', fileName);
  const key = '[测试📝]';
  const rows = Array.from({ length: 2700 }, (_, i) =>
    '[11:22:33] [' + (i % 2 ? 'RIDE' : 'POINTS') + '] 第 ' + i + ' 行的文本和中文 [POINTS] ' +
    (i % 4 === 0 ? key + key : i % 7 === 0 ? key : '普通内容'));
  const body = rows.join('\r\n') + '\r\n';
  fs.writeFileSync(file, body);
  let id = 0;
  const read = async (options = {}) => {
    const page = { id: ++id, event: 'all', keyword: key, gzip: true, searchMode: 'context', ...options };
    admin.send({ type: 'get-log-file-content', fileName, page });
    const msg = await admin.next('log-file-content', item => item.page?.id === page.id);
    assert.equal(msg.page.error, undefined);
    if (msg.encoding === 'gzip') {
      msg.compressedBytes = msg.content.byteLength;
      msg.content = require('node:zlib').gunzipSync(Buffer.from(msg.content)).toString('utf8');
    }
    return msg;
  };
  const count = list => list.reduce((n, line) => n + line.split(key).length - 1, 0);
  const ordinal = count(rows.slice(0, 1300)) + 2;
  const current = await read({ match: ordinal });
  const { snapshot } = current.page;
  assert.equal(current.page.total, count(rows));
  assert.equal(current.page.hitBase, count(rows.slice(0, 1200)));
  assert.equal(current.content, rows.slice(1200, 1400).join('\n'));
  assert.ok(current.compressedBytes < Buffer.byteLength(current.content) / 3);
  assert.equal(snapshot, Buffer.byteLength(body));
  const added = '[12:00:00] [POINTS] ' + key;
  fs.appendFileSync(file, added);
  let left = current.page.nextBefore, right = current.page.nextAfter;
  const pieces = [current.content];
  while (left != null) {
    const page = await read({ before: left, snapshot, bulk: true });
    assert.equal(page.page.total, count(rows));
    assert.ok(page.page.nextBefore === null || page.page.nextBefore < left);
    left = page.page.nextBefore;
    pieces.unshift(page.content);
  }
  while (right != null) {
    const page = await read({ after: right, snapshot, bulk: true });
    assert.ok(page.page.nextAfter === null || page.page.nextAfter > right);
    right = page.page.nextAfter;
    pieces.push(page.content);
  }
  assert.equal(pieces.join('\n'), rows.join('\n'));
  const filtered = rows.filter((_, i) => i % 2 === 0);
  const only = await read({ event: 'POINTS', match: 1, searchMode: 'matches', snapshot });
  assert.equal(only.page.total, count(filtered));
  assert.equal(only.content, filtered.filter(s => s.includes(key)).slice(0, 100).join('\n'));
  const fresh = await read({ match: count(rows) + 1 });
  assert.equal(fresh.page.total, count(rows) + 1);
  assert.ok(fresh.content.endsWith(added));
  const empty = await read({ keyword: '无匹配内容', match: 1, searchMode: 'matches' });
  assert.equal(empty.page.total, 0);
  assert.equal(empty.content, '');
  admin.send({ type: 'download-log-file', fileName, gzip: true });
  const zipped = await admin.next('log-file-download');
  assert.equal(zipped.encoding, 'gzip');
  assert.deepEqual(require('node:zlib').gunzipSync(Buffer.from(zipped.content)), fs.readFileSync(file));
  t.diagnostic('共 ' + current.page.total + ' 处命中，局部 ' + current.page.lines + ' 行 ' +
    Buffer.byteLength(current.content) + ' 字节，gzip ' + current.compressedBytes + ' 字节');
});

test('日志单行跨块、末行无换行和查询取消都不会产生半行或错误的命中序号', async t => {
  const app = await start(t);
  const file = path.join(app.dir, 'log', '2025-02-22.log');
  const long = '中'.repeat(37000) + '📝结束📝';
  const read = app.get('readLogPage');
  const params = { event: 'all', keyword: '📝', searchMode: 'context', match: 2 };
  fs.writeFileSync(file, '\r\n开头\n' + long + '\r\n末尾');
  const result = await read(file, params, () => true);
  assert.equal(result.total, 2);
  assert.equal(result.content, '\n开头\n' + long);
  assert.equal((await read(file, { ...params, match: null, after: result.nextAfter }, () => true)).content, '末尾');
  let checked = 0;
  assert.equal(await read(file, params, () => ++checked < 2), null);
  fs.writeFileSync(file, '字'.repeat(350000));
  assert.match((await read(file, params, () => true)).error, /日志单行过长/);
});

test('移动截图模拟连续两轮，元数据与多段字节只送到请求手机，结束即释放绑定', async t => {
  const app = await start(t);
  const desk = await app.login('B');
  const phone = await app.login('B', { isMobile: true });
  const other = await app.login('B', { isMobile: true });
  for (let i = 0; i < 2; i++) {
    const requestId = randomUUID();
    phone.send({ type: 'mobile-command', data: {
      targetConnectionId: desk.info.connectionId, command:'get-screenshot', requestId, params:{ maxWidth:480 }
    } });
    const cmd = await desk.next('mobile-control-command');
    assert.equal(cmd.params.maxWidth, 480);
    assert.equal(cmd.params.targetSocketId, phone.id);
    const base = { type: 'mobile-command-data', targetSocketId: phone.id, requestId };
    desk.send({ ...base, dataType:'screenshot-meta', payload:{ width:480, height:270 } });
    const meta = await phone.next('mobile-command-data', m => m.requestId === requestId);
    assert.equal(meta.payload.width, 480);
    assert.equal(meta.done, false);
    for (let sequence = 0; sequence < 2; sequence++) {
      const chunk = new Uint8Array([i + 1, sequence + 1, 123]);
      desk.send({ ...base, sequence, totalChunks:2, dataType:'image', chunk });
      const ack = await desk.next('mobile-command-upload-ack', m => m.requestId === requestId);
      assert.equal(ack.success, true);
      const result = await phone.next('mobile-command-data', m => m.requestId === requestId);
      assert.equal(result.sequence, sequence);
      assert.deepEqual(Buffer.from(result.chunk), Buffer.from(chunk));
    }
    assert.equal(app.get('remoteCommandTimers').size, 0);
    assert.equal(app.get('remoteTransfers').size, 0);
    assert.equal(other.inbox.some(m => m.type === 'mobile-command-data'), false);
  }
});

if (process.env.MOJANG_REAL_CLOCK === '1') {
  test('真实回环四台桌面启动失败整车取消，清理后在原两分钟到期时恢复四房一次', { timeout: 155000 }, async t => {
    const app = await start(t);
    const extra = ['待机', '第二候补', '第三候补'];
    for (const name of extra.slice(1)) app.get('rooms').push({ name, count: 4, mode:'none' });
    const ids = accounts.slice(0, 4);
    const team = await Promise.all(ids.map(id => app.login(id, { supportsRidePrecheck:true })));
    // 第 15 车时序，3 号还在关旧 BGI，4 号已回报启动失败。
    let finishClose, pendingLaunch;
    const closing = new Promise(resolve => { finishClose = resolve; });
    const renderer = fs.readFileSync(path.join(__dirname, '../client/index.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
    const timers = new Set();
    t.after(() => { for (const timer of timers) clearTimeout(timer); });
    const pcs = team.map((player, i) => {
      const events = [];
      const elements = new Map();
      const api = {
        writeFile(_path, _data, callback) { callback(); },
        listImageMetadata: async () => ({ success:true, files:[] }),
        readImageMetadata: async () => ({ success:false }),
        checkRideSetup: async () => '',
        closeProcess: async name => {
          events.push(name);
          if (i === 2 && name === 'both') return events.length === 1 ? closing : false;
          return true;
        },
        startProcess: async () => {
          events.push('启动');
          if (i === 3) throw new Error('模拟启动失败');
          return 100 + i;
        }
      };
      const ctx = vm.createContext({
        window: { addEventListener: noop, electronAPI: api },
        document: {
          getElementById(id) {
            if (!elements.has(id)) elements.set(id, { checked:i % 2 === 0, appendChild:noop });
            return elements.get(id);
          },
          createElement: () => ({ append:noop })
        },
        clearTimeout, setTimeout(fn, delay) {
          const timer = setTimeout(fn, delay);
          timers.add(timer);
          return timer;
        },
        emit(_event, data) { player.send(data); }, noop, owner:ids[i], uid:player.uid
      });
      const run = code => vm.runInContext(code, ctx);
      run(renderer);
      run(`addLog = noop; isLoggedIn = true; accountId = owner; socket = { connected:true, emit };
        getBgiFolderPath = () => '模拟BGI';
        schedules = [{ trigger:{ type:'trigger-ride', config:{ uid, username:owner }},
          action:{ type:'start-online-dragon', config:{ jsFolder:'模拟脚本', configName:'联机' } } }];`);
      player.client.on('ride-precheck', run('checkBeforeOnline'));
      return { events, run };
    });
    for (const [i, p] of team.entries()) {
      app.get('userAccounts')[ids[i]].rooms.push(...extra.slice(1));
      assert.equal((await p.online()).type, 'user-online-success');
      for (const name of extra) assert.equal((await p.online({ room:name, notHost:true })).type, 'user-online-success');
    }
    const prepare = await Promise.all(team.map(p => p.next('ride-message-1')));
    const rideId = prepare[0].rideId;
    await Promise.all(pcs.map((pc, i) => pc.run('handleRideMessage1')(prepare[i])));
    const startMessages = await Promise.all(team.map(p => p.next('ride-message-2')));
    const until = app.get('RideManager').activeRides.get(rideId).protectedUntil;
    for (const [i, pc] of pcs.entries()) {
      assert.equal(startMessages[i].cancelCleanup, true);
      const launch = pc.run('handleRideMessage2')(startMessages[i]);
      if (i === 2) pendingLaunch = launch;
      else await launch;
      team[i].send({ type:'get-current-user-info' });
      await team[i].next('user-info');
    }
    const cancels = await Promise.all(team.map(p => p.next('ride-cancel')));
    assert.ok(cancels.every(m => m.reason === '4号席位启动失败' && m.originalRooms.length === 4));
    // 模拟电脑间不同的清理耗时，并让清理回执与座位顺序相反。
    await new Promise(resolve => setTimeout(resolve, 1600));
    for (const [i, pc] of [...pcs.entries()].reverse()) {
      const cleanup = pc.run('handleRideCancel')(cancels[i]);
      const closes = i % 2 === 0 ? ['both'] : ['BetterGI.exe'];
      if (i === 2) {
        assert.deepEqual(pc.events,['both']);
        // 3 号席复核持续未确认，等本次 10 秒到期才回成功，后续重排仍用原车的保护时间。
        await new Promise(resolve => setTimeout(resolve, Math.max(0, until - 110000 - Date.now())));
        finishClose({closed:true,queryRetried:true,timedOut:true});
        await pendingLaunch;
      }
      await cleanup;
      assert.deepEqual(pc.events, i === 2 ? closes : [...closes, '启动', ...closes]);
      team[i].send({ type:'get-current-user-info' });
      await team[i].next('user-info');
      assert.equal(app.get('RideManager').launchRecoveries.get(team[i].uid).cleaned, true);
    }
    const manager = app.get('RideManager');
    assert.equal(manager.recentCompletedRides.size, 0);
    assert.equal(manager.launchRecoveries.size, 4);
    assert.equal(app.get('rideRecords')[0].charged, false);
    assert.ok(ids.every(id => app.get('userAccounts')[id].points === 20 && !app.get('userAccounts')[id].isFrozen));
    await new Promise(resolve => setTimeout(resolve, until - Date.now() - 600));
    for (const name of [room, ...extra]) assert.equal(app.get('roomUsers').get(name)?.users.length || 0, 0);
    const results = await Promise.all(team.map(p => p.next('ride-requeue')));
    const elapsed = Date.now() - until + 120000;
    t.diagnostic('原车发出启动通知至收到全部重排回执 ' + elapsed + ' 毫秒');
    assert.ok(elapsed >= 120000 && elapsed < 121500);
    assert.equal(manager.launchRecoveries.size, 0);
    for (const [i, result] of results.entries()) {
      assert.equal(result.rideId, rideId);
      assert.equal(result.restored.length, 4);
      pcs[i].run('handleRideRequeue')(result);
      assert.equal(pcs[i].run('launchRecovery'), null);
    }
    for (const name of [room, ...extra]) {
      assert.deepEqual(Array.from(app.get('roomUsers').get(name).users, user => user.uid), team.map(p => p.uid));
    }
    const nextRide = await Promise.all(team.map(p => p.next('ride-message-1')));
    assert.ok(nextRide.every(n => n.rideId !== rideId && n.rideId === nextRide[0].rideId));
    assert.equal(app.logs.filter(line => line.includes('取消车已重排一次')).length, 4);
  });
}

test('手机只能撤销所选桌面本车的原房间，保护中重连不继承原车，撤销旧指令不误退新队', async t => {
  const app = await start(t);
  const mobile = await app.login('B', { isMobile:true });
  const stranger = await app.login('C', { isMobile:true });
  const other = await app.login('B');
  const { team, rideId } = await match(app);
  const b = team[1];
  for (const p of team) p.send({ type:'ride-ready', uid:p.uid, rideId, ready:true,
    supportsLaunchAck:true, supportsCancelCleanup:true, imageMeta:{hasImage:false} });
  await Promise.all(team.map(p => p.next('ride-message-2')));
  team[3].send({ type:'ride-started', rideId, uid:team[3].uid, success:false });
  await b.next('ride-cancel');
  const pushed = await mobile.next('rooms-status', m => m.pendingRequeues?.length === 1);
  assert.equal(pushed.allOnlineItems.length, 0);
  assert.equal(pushed.pendingRequeues[0].uid, b.uid);
  assert.equal(pushed.pendingRequeues[0].connectionId, b.info.connectionId);
  assert.equal(pushed.pendingRequeues[0].cancelledRideId, rideId);
  const pull = await stranger.next('rooms-status', m => m.pendingRequeues?.length === 1);
  assert.ok(pull.pendingRequeues.every(item => item.accountId === 'C'));
  const stop = async desk => {
    const requestId = randomUUID();
    mobile.send({ type:'mobile-command', data:{ targetConnectionId:desk.info.connectionId, command:'offline',
      requestId, params:{ uid:b.uid, roomName:room, cancelledRideId:rideId } } });
    return (await mobile.next('mobile-command-result', m => m.data.requestId === requestId)).data;
  };
  assert.equal((await stop(other)).success, false);
  assert.equal((await stop(b)).success, true);
  assert.equal(app.get('RideManager').launchRecoveries.has(b.uid), false);
  mobile.inbox.length = 0;
  mobile.send({ type:'get-rooms-status' });
  assert.equal((await mobile.next('rooms-status')).pendingRequeues.length, 0);
  assert.equal((await b.online()).type, 'user-online-success');
  assert.equal((await stop(b)).success, false);
  assert.equal(app.get('roomUsers').get(room).users.length, 1);
  await b.close();
  const fresh = await app.login('B', { rideProtectionMs:30000 });
  assert.equal(app.get('RideManager').protectedSockets.has(fresh.id), true);
  assert.equal(app.get('RideManager').launchRecoveries.has(fresh.uid), false);
  const phone = await app.login('E', { isMobile:true, rideProtectionMs:30000 });
  assert.equal(app.get('RideManager').protectedSockets.has(phone.id), false);
});

test('手机停止未完成的截图仅释放目标请求和对应分片，不打断另一手机或同桌面日志读取', async t => {
  const app = await start(t);
  const desk = await app.login('B');
  const second = await app.login('B');
  const phone = await app.login('B', { isMobile:true });
  const other = await app.login('B', { isMobile:true });
  const requestId = randomUUID();
  const send = (p, d, command, id = requestId) => p.send({type:'mobile-command', data:{
    targetConnectionId:d.info.connectionId, command, requestId:id, params:{}
  }});
  const sync = async p => { p.send({ type:'get-current-user-info' }); await p.next('user-info'); };
  send(phone, desk, 'get-screenshot');
  const message = await desk.next('mobile-control-command');
  const base = { type:'mobile-command-data', requestId:message.requestId, targetSocketId:phone.id, dataType:'image', totalChunks:2 };
  desk.send({ ...base, sequence:0, chunk:new Uint8Array([22]) });
  await phone.next('mobile-command-data');
  assert.equal(app.get('remoteTransfers').size, 1);
  send(other, desk, 'cancel-screenshot');
  send(phone, second, 'cancel-screenshot');
  await Promise.all([sync(phone),sync(other)]);
  assert.equal(app.get('remoteTransfers').size, 1);
  const logId = randomUUID();
  send(phone, desk, 'get-client-log-tail', logId);
  await desk.next('mobile-control-command', m => m.requestId === logId);
  send(phone, desk, 'cancel-screenshot', logId);
  send(phone, desk, 'cancel-screenshot');
  const cancel = await desk.next('mobile-control-command', m => m.command === 'cancel-screenshot');
  assert.equal(cancel.requestId, requestId);
  assert.equal(cancel.params.targetSocketId, phone.id);
  assert.equal(app.get('remoteTransfers').size, 0);
  assert.equal(app.get('remoteCommandTimers').size, 1);
  assert.equal(app.get('getRemoteCommand')(phone.id, logId, desk.id).command, 'get-client-log-tail');
  desk.send({ ...base, sequence:1, chunk:new Uint8Array([33]) });
  const ack = await desk.next('mobile-command-upload-ack', m => m.sequence === 1);
  assert.equal(ack.success, false);
  assert.ok(!phone.inbox.some(m => m.type === 'mobile-command-data'));
  desk.send({ type:'mobile-command-execution-result', command:'execute-schedule', targetSocketId:phone.id, success:false });
  const result = (await phone.next('mobile-command-result')).data;
  assert.equal(result.targetConnectionId, desk.info.connectionId);
  assert.equal(result.executed, false);
});

test('手机掉线时停止采集中的截图，并释放在入口限流队列中等待的分片', async t => {
  const app = await start(t);
  const desk = await app.login('B');
  for (const queued of [false, true]) {
    const phone = await app.login('B', { isMobile:true });
    const requestId = randomUUID();
    phone.send({ type:'mobile-command', data:{ targetConnectionId:desk.info.connectionId, command:'get-screenshot', requestId } });
    await desk.next('mobile-control-command', m => m.requestId === requestId && m.command === 'get-screenshot');
    if (queued) {
      const scheduler = app.get('ingressScheduler');
      scheduler.running = true;
      desk.send({ type:'mobile-command-data', targetSocketId:phone.id, requestId,
        sequence:0, totalChunks:2, dataType:'image', chunk:new Uint8Array([1]) });
      desk.send({ type:'get-current-user-info' });
      await desk.next('user-info');
      assert.equal(scheduler.queuedBytes, 1);
    }
    await phone.close();
    const cancelled = await desk.next('mobile-control-command', m => m.requestId === requestId && m.command === 'cancel-screenshot');
    assert.equal(cancelled.params.targetSocketId, phone.id);
    if (queued) {
      const ack = await desk.next('mobile-command-upload-ack', m => m.requestId === requestId);
      assert.equal(ack.success, false);
      assert.equal(app.get('ingressScheduler').queuedBytes, 0);
    }
    assert.equal(app.get('remoteCommandTimers').size + app.get('remoteTransfers').size, 0);
  }
});

test('文件发送消息由服务端确认接收，不广播给同账号其他设备或记录消息原文', async t => {
  const app = await start(t);
  const desk = await app.login('C');
  const peer = await app.login('C');
  const value = '虚拟文字' + randomUUID();
  desk.send({ type:'custom-message', content:value });
  assert.match((await desk.next('info')).message,/收到文件指令消息/);
  assert.ok(!app.logs.some(line => line.includes(value)));
  assert.equal(peer.inbox.some(m => m.type==='info'), false);
  desk.send({ type:'custom-message', content:'' });
  assert.match((await desk.next('error')).message,/消息为空/);
});

test('桌面文件调度实连四房，成功车冷却到期只重试仍有效的一项，删除、改路径或撤销均无效', { timeout: 335000 }, async t => {
  const app = await start(t);
  const { team:[, player], rideId } = await launch(app);
  const names = [room,'待机','改路径','主动撤销'];
  for (const name of names.slice(2)) {
    app.get('rooms').push({ name, count:4, mode:'none' });
    app.get('userAccounts').B.rooms.push(name);
  }
  const cooldown = app.get('RideManager').recentCompletedRides.get(player.uid);
  assert.equal(cooldown.rideId, rideId);
  const real = process.env.MOJANG_REAL_CLOCK === '1';
  // 普通回归缩短等待，完整复核使用服务端真实五分钟截止时间。
  if (!real) cooldown.expires = Date.now() + 2700;
  const sent = [];
  const fileNames = names.map((_,i) => '本机调度' + i + '.json');
  const timers = new Set();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const api = {
    readCommand: async filePath => ({
      id:randomUUID(), modified:Date.now(), content:JSON.stringify({
        'mojiang-command':true, command:'online', params:{ username:'B',uid:player.uid,room:names[fileNames.indexOf(filePath)],
          rideIdentifier:rideId,notHost:true,memberOnly:true }
      })
    }),
    consumeCommand: async () => true
  };
  const list = { children:[], set innerHTML(_value){this.children=[];}, appendChild(child){this.children.push(child);} };
  const ctx = vm.createContext({
    window:{addEventListener:noop,electronAPI:api},
    document:{getElementById:()=>list,createElement:()=>({append(...children){this.children=children;}})},
    setTimeout(fn,ms){const timer=setTimeout(fn,ms); timers.add(timer); return timer;},clearTimeout,
    emit(_event, message){sent.push(message); player.send(message);}, noop, rideId, fileNames
  });
  const run = code => vm.runInContext(code,ctx);
  run(fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8').match(/<script>([\s\S]*?)<\/script>/)[1]);
  run("addLog=noop; socket={connected:true,emit}; isLoggedIn=true; accountId='B'; currentRideIdentifier=rideId; schedules=fileNames.map((filePath,i)=>({id:String(i),name:'测试',trigger:{type:'file-command',config:{filePath}}}))");
  const notices = [];
  for (let i=0;i<names.length;i++) {
    const result=await run('executeSchedule(schedules['+i+'])');
    assert.equal(result.success,true);
    const notice=await player.next('online-cooldown');
    assert.equal(notice.autoOnlineRequestId,sent[i].autoOnlineRequestId);
    assert.equal(notice.data.room,names[i]);
    assert.ok(!JSON.stringify(sent[i]).includes(fileNames[i]));
    notices.push(notice);
    run('deferAutoOnline')(notice);
  }
  assert.equal(list.children.length,4);
  list.children.at(-1).children[1].onclick();
  run('deferAutoOnline')(notices.at(-1)); // 已取消任务的迟到回执
  assert.equal(list.children.length,3);
  run("schedules=JSON.parse(JSON.stringify(schedules)); schedules[2].trigger.config.filePath='更新的文件.json'; schedules.splice(1,1)");
  const queued = () => names.map(name => app.get('roomUsers').get(name)?.users.filter(u=>u.uid===player.uid).length||0);
  await new Promise(resolve=>setTimeout(resolve, Math.max(0,cooldown.expires-Date.now()-500)));
  assert.deepEqual(queued(),[0,0,0,0]);
  const response = await player.next('user-online-success');
  const delay = Date.now()-cooldown.expires;
  if (real) t.diagnostic('成功车结算至有效调度唯一上线回执 ' + (delay + 300000) + ' 毫秒');
  assert.equal(response.data.room,room);
  assert.ok(delay>=0 && delay<2500);
  await new Promise(resolve=>setTimeout(resolve,300));
  run('drainFileControls()');
  assert.deepEqual(queued(),[1,0,0,0]);
  assert.deepEqual(sent.filter(m=>m.cooldownRetry).map(m=>m.room),[room]);
  assert.equal(run('pendingFileControls.size + autoOnlineSources.size'),0);
});

test('四桌面实连，服务端冷启动后按原凭据补送离场，原 UID 恢复前后都不能重复排队', async t => {
  const first = await start(t);
  const keys = [randomUUID(), randomUUID(), randomUUID()]; // 第四席未协商交接
  const { team: [a, b, c], rideId } = await launch(first, keys);
  const send = async (client, player, key, extra = {}) => {
    client.send({ type: 'placeholder-ready', uid: client.uid, rideId, player, placeholderKey: key,
      remainingMs: 5400000, ...extra });
    return client.next('placeholder-ack');
  };
  assert.ok((await send(a, 1, keys[0])).accepted);
  assert.ok((await send(b, 4, keys[1])).accepted);
  assert.ok((await send(c, 2, keys[2])).accepted);
  const deadline = first.get('placeholderRides').get(rideId).seats[1].until;
  await c.close();
  assert.ok((await send(a, 1, keys[0], { type: 'placeholder-release', released: [2] })).accepted);

  const app = await first.restart();
  const other = await app.login('B');
  assert.match((await other.online()).message, /正在占位/);
  assert.equal((await send(other, 4, randomUUID())).accepted, false);
  const offline = await app.login('C');
  assert.ok((await send(offline, 2, keys[2])).accepted);
  assert.equal((await offline.next('placeholder-resume')).player, 2);
  const host = await app.login('A');
  assert.ok((await send(host, 1, keys[0])).accepted);
  assert.ok((await host.next('placeholder-guard')).remainingMs > 0);
  const member = await app.login('B');
  assert.ok((await send(member, 4, keys[1])).accepted);
  assert.equal(app.get('placeholderRides').get(rideId).seats[1].until, deadline);
  assert.match((await other.online()).message, /正在占位/);
  assert.ok((await send(host, 1, keys[0], { type: 'placeholder-release', released: [2, 4] })).accepted);
  assert.equal((await member.next('placeholder-resume')).player, 4);
  for (const [client, player, key] of [[member, 4, keys[1]], [offline, 2, keys[2]]]) {
    assert.ok((await send(client, player, key, { type: 'placeholder-finished', success: true })).accepted);
    assert.ok(!client.inbox.some(m => m.type === 'placeholder-resume'));
  }
  assert.ok(!other.inbox.some(m => m.type === 'placeholder-resume'));
  assert.equal(app.get('activePlaceholders().size'), 0);
  assert.equal(app.get('rideRecords.length'), 1);
});

test('真实回环贯通团购声明、四桌面与服务器，按原始 P 位通知，跨连接补送且不重复启动', {timeout:30000}, async t => {
    const app = await start(t);
    const owners = ['A','B','B','D'], names = ['A','B','丙','D'];
    const team = await Promise.all(owners.map(id=>app.login(id)));
    const uids = team.map((_,i)=>String(100000001+i));
    const renderer = fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
    const script = fs.readFileSync(path.join(__dirname,'../js/ArtifactsGroupPurchasing/main.js'),'utf8')
        .replace('(async function () {','const entry = (async function () {').replace(/\n\}\)\(\);/,'\n});');
    const pcs = team.map((_,i)=>{
        const events=[], sent=[], storage=new Map();
        let match, snapshot;
        const api = {
            writeFile(_file,content,done){ match=JSON.parse(content); done(); },
            listImageMetadata:async()=>({success:true,files:[]}), readImageMetadata:async()=>({success:false}),
            closeProcess:async exe=>{ events.push(exe); return true; },
            startProcess:async (_exe,[,name])=>{ events.push(name); return i+100; },
            readCommand:async()=>snapshot,
            consumeCommand:async(_file,id)=>{
                if (id!==snapshot?.id) return false;
                snapshot=null;
                return true;
            },
            takePlaceholder:async task=>{ events.push('交接'+task.player); return true; },
            finishPlaceholder:async task=>{ events.push(task.reason); return {}; }
        };
        const ctx=vm.createContext({
            window:{addEventListener:noop,electronAPI:api},document:{getElementById:()=>({checked:false})},
            setTimeout:()=>1,clearTimeout:noop,crypto:{randomUUID},noop,
            localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
            owner:owners[i],username:names[i],uid:uids[i],emit(_name,data){sent.push(data);team[i].send(data);}
        });
        const run=code=>vm.runInContext(code,ctx);
        run(renderer);
        run("addLog=noop;socket={connected:true,emit};isLoggedIn=true;accountId=owner;getBgiFolderPath=()=> '模拟';"+
            "schedules=[{trigger:{type:'trigger-ride',config:{uid,username}},action:{type:'start-online-dragon',config:{jsFolder:'脚本',configName:'联机'}}}]");
        const step=()=>run('checkPlaceholderTask(placeholderTask)');
        const js=vm.createContext({
            settings:{groupMode:'使用JSON配置文件',placeholderEndOneDragon:i?'自定'+i:''},
            file:{ ReadImageMatSync:x=>x,ReadTextSync:file=>file==='command.json'?snapshot?.content||'{}':JSON.stringify(match),
                writeText(file,content){assert.equal(file,'command.json'); snapshot={content,id:randomUUID(),modified:Date.now()};return true;} },
            log:{info:noop,warn:noop,error:noop}, RecognitionObject:{TemplateMatch:name=>name}, sleep:step
        });
        vm.runInContext(script,js);
        async function receive(type,request) {
            const data=await team[i].next(type,m=>!request||m.request===request);
            await run('handlePlaceholderMessage')(data);
            return data;
        }
        return {run,events,js,step,sent,receive,
            ack:request=>receive('placeholder-ack','placeholder-'+request),
            async declare() { await js.declarePlaceholder(); await step(); },
            async occupy(player) {
                await js.writePlaceholderCommand('placeholder-ready',{player,startedAt:run('Date.now()')});
                assert.equal((await this.ack('ready')).accepted,true);
            }
        };
    });
    for (let i=0;i<team.length;i++) assert.equal((await team[i].online({uid:uids[i],username:names[i]})).type,'user-online-success');
    const notices = await Promise.all(team.map(p=>p.next('ride-message-1')));
    const rideId=notices[0].rideId;
    for (const [i,pc] of pcs.entries()) {
        assert.equal(notices[i].placeholderProtocol,1);
        await pc.run('handleRideMessage1')(notices[i]);
    }
    const starts=await Promise.all(team.map(p=>p.next('ride-message-2')));
    for (const [i,pc] of pcs.entries()) {
        await pc.run('handleRideMessage2')(starts[i]);
        team[i].send({type:'get-current-user-info'});
        await team[i].next('user-info');
        // 单独推进桌面时钟以越过原车保护期，服务端和 Socket.IO 仍使用真实时间。
        pc.run("const RealDate=Date; Date=class extends RealDate {static now(){return RealDate.now()+120000}};" +
            "dragonTimer=null;timerType=null;resetPreparedRide()");
        assert.deepEqual(pc.events,['BetterGI.exe','联机']);
        pc.events.length=0;
    }
    const balances = ()=>owners.map(id=>app.get('userAccounts')[id].points);
    const charged=balances();
    const [host,p4,p3,p2]=pcs;
    await host.declare();
    assert.equal((await host.ack('ready')).accepted,true);
    for(const [pc,player] of [[p2,2],[p3,3],[p4,4]]) {
        await pc.declare();
        await pc.occupy(player);
        assert.deepEqual(pc.events,['交接'+player]);
    }
    const guard=await team[0].next('placeholder-guard',m=>m.remainingMs>0);
    await host.run('handlePlaceholderMessage')(guard);
    assert.equal(host.run('placeholderBusy()'),true);
    const state=app.get('placeholderRides').get(rideId);
    const third=state.seats.find(seat=>seat.uid===uids[2]);
    const until=third.until;
    // 一个账号使用两台桌面，错误凭据、重连时旧连接仍在均不得接管另一席。
    const reconnect=await app.login('B');
    const register=p3.sent.find(m=>m.type==='placeholder-ready');
    reconnect.send({...register,placeholderKey:randomUUID()});
    assert.equal((await reconnect.next('placeholder-ack')).accepted,false);
    reconnect.send(register);
    const busy=await reconnect.next('placeholder-ack');
    assert.equal(busy.retry,true);
    assert.equal(third.socketId,team[2].id);
    await team[2].close();
    const kick=async player=>{
        await host.js.reportPlaceholderRelease(player);
        const response=await host.ack('release');
        assert.equal(response.accepted,true);
    };
    const finish=async (pc,index,player)=>{
        const release=await pc.receive('placeholder-resume');
        assert.equal(release.player,player);
        await pc.run('handlePlaceholderMessage')(release);
        await pc.step();
        assert.equal((await pc.ack('finished')).accepted,true);
        assert.deepEqual(pc.events,['交接'+player,'released','BetterGI.exe','自定'+index]);
        assert.equal(pc.sent.some(m=>m.type==='user-online'),false);
    };
    await kick(2);
    await finish(p2,3,2);
    assert.deepEqual(p4.events,['交接4']);
    await kick(3);
    assert.ok(app.logs.some(line=>line.includes('原 3P 离场，已保留通知，等待重连')));
    team[2]=reconnect;
    p3.run('restorePlaceholder()');
    await p3.step();
    assert.equal((await p3.ack('ready')).accepted,true);
    assert.equal(third.until,until);
    await finish(p3,2,3);
    await kick(0);
    await finish(p4,1,4);
    assert.equal(host.run('placeholderTask'),null);
    assert.equal(app.get('activePlaceholders().size'),0);
    assert.deepEqual(balances(),charged);
    assert.equal(app.get('pendingCrashRides.size'),0);
    assert.equal(app.get('rideRecords').filter(r=>r.rideId===rideId).length,1);
    assert.ok(pcs.every(pc=>pc.sent.every(m=>!m.dragonName && !m.channel)));
});

test('手机执行调度兼容新旧桌面，请求按所选连接回传并解除超时',async t=>{
    const app=await start(t);
    const desk=await app.login('B'), other=await app.login('B'), phone=await app.login('B',{isMobile:true});
    for(const mode of ['新版','旧桌面','旧手机']){
        const requestId=mode==='旧手机'?undefined:randomUUID();
        const command='execute-schedule';
        phone.send({type:'mobile-command',data:{command,targetConnectionId:desk.info.connectionId,requestId,params:{scheduleId:'常驻程序'}}});
        const received=await desk.next('mobile-control-command');
        assert.equal(received.params.requestId,requestId);
        const reply={type:'mobile-command-execution-result',command,targetSocketId:phone.id,requestId,success:true};
        if(requestId) other.send({...reply,success:false});
        desk.send({...reply,requestId:mode==='旧桌面'?undefined:requestId});
        const result=(await phone.next('mobile-command-result')).data;
        assert.equal(result.requestId,requestId||'');
        assert.equal(result.success,true);
        assert.equal(result.targetConnectionId,desk.info.connectionId);
        assert.equal(app.get('remoteCommandTimers.size'),0);
    }
});

test('日志快照接受正常追加，等长改写和更换文件后拒绝使用旧命中索引',async t=>{
    const app=await start(t);
    const file=path.join(app.dir,'log','2025-02-22.log');
    const readPage=app.get('readLogPage'),socket={};
    const read=options=>readPage(file,{event:'all',keyword:'命中',searchMode:'context',match:1,...options},()=>true,socket);
    fs.writeFileSync(file,'命中\n命中\n');
    const {snapshot,total}=await read();
    assert.equal(total,2);
    fs.appendFileSync(file,'命中\n');
    assert.equal((await read({snapshot,match:2})).total,2);
    fs.writeFileSync(file,'换行\n换行\n换行\n');
    const changed=new Date(Date.now()+2000);
    fs.utimesSync(file,changed,changed);
    assert.match((await read({snapshot,match:2})).error,/已变更/);
    const fresh=await read();
    assert.equal(fresh.total,0);
    const replacement=path.join(app.dir,'log','replacement.log');
    fs.writeFileSync(replacement,'命中\n命中\n命中\n命中\n');
    fs.renameSync(replacement,file);
    assert.match((await read({snapshot:fresh.snapshot})).error,/已变更/);
    const newer=await read();
    assert.equal(newer.total,4);
    fs.writeFileSync(file,'换行\n换行\n换行\n换行\n');
    fs.utimesSync(file,changed,changed);
    assert.match((await read({snapshot:newer.snapshot,match:2})).error,/已变更/);
    assert.equal((await read()).total,0);
});

test('实连桌面和手机仅在展开流水时取得本车详情，其他账号不能代查', async t => {
    const app = await start(t);
    const { team: [, b, c], rideId } = await launch(app);
    const mobile = await app.login('B', { isMobile: true });
    const outsider = await app.login('E');
    b.send({ type: 'get-my-point-history' });
    const history = await b.next('my-point-history');
    assert.equal(history.supportsRideDetails, true);
    assert.equal(history.data.length, 1);
    const [entry] = history.data;
    assert.equal(entry.rideId, rideId);
    for (const key of ['riders', 'crashReports', 'pointEntries', 'myPointChanges']) {
        assert.equal(entry[key], undefined);
    }
    assert.equal(b.inbox.some(m => m.type === 'my-point-ride'), false);
    const request = { type: 'get-my-point-ride', serial: entry.serial, requestId: 3 };
    for (const person of [b, mobile]) {
        person.send(request);
        const detail = await person.next('my-point-ride');
        assert.equal(detail.requestId, request.requestId);
        assert.equal(detail.success, true);
        assert.equal(detail.accountId, 'B');
        assert.equal(detail.data.rideId, rideId);
        assert.equal(detail.data.riders.length, 4);
        assert.equal(detail.data.pointEntries, undefined);
        assert.equal(detail.data.rideInfo, undefined);
        const { rideId: id, ...change } = entry;
        assert.equal(id, rideId);
        assert.equal(detail.data.myPointChanges.length, 1);
        assert.deepEqual({ ...detail.data.myPointChanges[0] }, change);
    }
    for (const person of [c, outsider]) {
        person.send({ ...request, accountId: 'B' });
        const denied = await person.next('my-point-ride');
        assert.equal(denied.success, false);
        assert.equal(denied.data, undefined);
    }
    outsider.send(request);
    assert.equal((await outsider.next('my-point-ride')).success, false);
    for (const person of [b, c, mobile, outsider]) {
        assert.equal(person.inbox.some(m => m.type === 'my-point-ride'), false);
    }
});

test('手机切换电脑再切回不会重复触发待完成调度，其他电脑可独立执行', async t => {
    const app = await start(t);
    const one = await app.login('B'), two = await app.login('B'), phone = await app.login('B', { isMobile:true });
    const command = 'execute-schedule';
    const run = (desk, requestId) => phone.send({ type:'mobile-command', data:{
        command, targetConnectionId:desk.info.connectionId, requestId, params:{ scheduleId:'例行任务' }
    } });
    const done = (desk, requestId) => desk.send({ type:'mobile-command-execution-result',
        command, targetSocketId:phone.id, requestId, success:true });
    for (const legacy of [false, true]) {
        const first = legacy ? undefined : randomUUID();
        const second = randomUUID(), duplicate = randomUUID();
        run(one, first);
        assert.equal((await one.next('mobile-control-command')).params.requestId, first);
        run(two, second);
        assert.equal((await two.next('mobile-control-command')).params.requestId, second);
        run(one, duplicate);
        const denied = (await phone.next('mobile-command-result')).data;
        assert.equal(denied.success, false);
        assert.equal(denied.requestId, duplicate);
        assert.match(denied.message, /等待.*调度/);
        assert.equal(app.get('remoteCommandTimers.size'), 2);
        done(two, second);
        assert.equal((await phone.next('mobile-command-result')).data.requestId, second);
        done(one, first);
        assert.equal((await phone.next('mobile-command-result')).data.requestId, first || '');
        assert.equal(app.get('remoteCommandTimers.size'), 0);
        assert.equal(one.inbox.some(m=>m.type==='mobile-control-command'), false);
        const next = randomUUID();
        run(one,next);
        assert.equal((await one.next('mobile-control-command')).params.requestId, next);
        done(one,next);
        assert.equal((await phone.next('mobile-command-result')).data.requestId,next);
    }
});

test('只退出待机后管理端仍显示普通房，同账号各连接按实际队列显示', async t => {
  const app = await start(t);
  const first = await app.login('B');
  const second = await app.login('B');
  const admin = await app.login('admin', { isAdminLogin: true });
  const status = async () => {
    admin.send({type:'get-online-users'});
    const users = (await admin.next('online-users')).data;
    const entries = users.find(u=>u.accountId === 'B').sockets;
    return [first,second].map(p=>{
      const s = entries.find(entry=>entry.socketId === p.id);
      return [s.roomName,s.uid];
    });
  };
  await first.online();
  await first.online({room:'待机'});
  await second.online({uid:'188888889',username:'另一台',room:'待机'});
  assert.deepEqual(await status(), [['待机',first.uid], ['待机','188888889']]);
  first.send({type:'user-offline',room:'待机',uid:first.uid});
  await first.next('user-offline-success');
  const state = app.get('getConnectionBySocketId')(first.id);
  assert.equal(state.roomName,room);
  assert.equal(state.uid, first.uid);
  // 管理端查询也必须能纠正改房名等场景遗留的旧缓存。
  app.get('setConnectionUserInfo')(first.id,{roomName:'旧房',uid:''});
  assert.deepEqual(await status(), [[room,first.uid], ['待机','188888889']]);
  first.send({type:'user-offline',room,uid:first.uid});
  await first.next('user-offline-success');
  assert.deepEqual(await status(), [['未加入房间','未上线'], ['待机','188888889']]);
});

for (const mode of ['改人数','改模式并改名','单独改名']) {
  test('房间编辑后按实际房名重新触发撮合：'+mode, async t => {
    const app = await start(t);
    const a = await app.login('A'), b = await app.login('B');
    const admin = await app.login('admin', {isAdminLogin:true});
    const update = async (newRoomName,roomMode,roomCount) => {
      admin.send({type:'edit-room-properties',roomName:room,newRoomName,roomMode,roomCount});
      await admin.next('room-edited');
    };
    if (mode === '改模式并改名') await update(room,'none',2);
    if (mode === '单独改名') await update(room,'random',2);
    assert.equal((await a.online()).type,'user-online-success');
    assert.equal((await b.online()).type,'user-online-success');
    if (mode !== '单独改名') {
      await new Promise(resolve=>setTimeout(resolve,1200));
      assert.equal(app.get('roomRideCheckTimers').has(room),false);
      assert.equal(app.get('RideManager').activeRides.size,0);
    }
    const name = mode === '改人数' ? room : '新房';
    if (mode === '单独改名') {
      admin.send({type:'edit-room-name',roomName:room,newRoomName:name});
      await admin.next('room-edited');
    } else await update(name,'random',2);
    const [left,right] = await Promise.all([a,b].map(player=>player.next('ride-message-1')));
    assert.equal(left.rideInfo.room,name);
    assert.equal(left.rideId,right.rideId);
    assert.equal(app.get('RideManager').activeRides.size,1);
    assert.equal(app.get('roomRideCheckTimers').has(room),false);
  });
}

for (const [file,renameOnly] of [['rooms.json',false],['user_accounts.json',false],['user_accounts.json',true]]) {
  test('房间编辑失败不按新条件发车，保留旧房权限及队列：'+file+(renameOnly?'单独改名':''), async t => {
    const app = await start(t);
    const a = await app.login('A'), b = await app.login('B');
    const admin = await app.login('admin', {isAdminLogin:true});
    await a.online();
    await b.online();
    const readRoom = () => JSON.parse(fs.readFileSync(path.join(app.dir,'data','rooms.json'),'utf8')).find(v=>v.name===room);
    const original = readRoom();
    const queue = app.get('roomUsers').get(room);
    const disk = app.get('fs');
    const rename = disk.renameSync;
    let failed = false;
    disk.renameSync = (from,to) => {
      if (!failed && path.basename(to) === file) {
        failed = true;
        throw new Error('模拟房间编辑落盘失败');
      }
      return rename(from,to);
    };
    const newName = file==='rooms.json' ? room : '新房';
    admin.send({type:renameOnly?'edit-room-name':'edit-room-properties',roomName:room,newRoomName:newName,roomMode:'random',roomCount:2});
    assert.equal((await admin.next(['room-edited','error'])).type,'error');
    disk.renameSync = rename;
    assert.ok(failed);
    assert.deepEqual(readRoom(),original);
    assert.equal(app.get('roomUsers').get(room),queue);
    assert.equal(app.get('rooms').find(v=>v.name===room).count,4);
    assert.ok(app.get('userAccounts').B.rooms.includes(room));
    assert.equal((await a.online()).type,'user-online-success');
    await new Promise(resolve=>setTimeout(resolve,1200));
    assert.equal(app.get('RideManager').activeRides.size,0);
    assert.deepEqual(Array.from(queue.users,u=>u.uid),[a.uid,b.uid]);
  });
}

for (const [scenario,n,busy=false,hostOnly=false] of [
    ['四人自动发车',4],['证据文件占用',4,true],['强制三人',3],['强制两人',2],['地主单人跑',1],['地主不跟跑直接收尾',1,false,true]
]) test('盗罐回环：桌面与实际盗罐脚本，逐段集合、回单人和三端明细 · '+scenario, {timeout:30000}, async t=>{
    const app=await start(t);
    app.get('rooms').find(r=>r.name===room).type='jar';
    const team=await Promise.all(accounts.slice(0,n).map(id=>app.login(id,{jarProtocol:1,supportsRidePrecheck:true})));
    const admin=await app.login('admin',{isAdminLogin:true});
    const mobile=await app.login('B',{isMobile:true});
    const html=fs.readFileSync(path.join(__dirname,'../client/index.html'),'utf8');
    const renderer=html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const scripts=path.join(__dirname,'../js/ArtifactsJarRaiding');
    const source=fs.readFileSync(path.join(scripts,'main.js'),'utf8');
    const pcs=team.map((pc,i)=>{
        const folder='模拟脚本', actions=[], storage=new Map(), files=new Map(), pending=[];
        const uid=pc.uid, owner=accounts[i];
        let cycle, polls=0;
        function write(name,content,source='jar'){
            files.set(name,{name,file:folder+'/'+name,modified:Date.now(),folder,source,id:randomUUID(),content});
            return true;
        }
        const api={
            jarInbox:async()=>[...files.values()].filter(r=>['command.json','jar-request.json','jar-proof.json','jar-activation.json'].includes(r.name)),
            readCommand:async file=>files.get(path.basename(file)),
            consumeCommand:async(file,id)=>files.get(path.basename(file))?.id===id && files.delete(path.basename(file)),
            writeFile(file,content,done){write(path.basename(file),content);done(null,true);},
            readImageMetadata:async()=>({success:false}),listImageMetadata:async()=>({success:true,files:[]}),
            checkRideSetup:async s=>s.roomType==='jar'&&s.jsFolder===folder?'':'NO_RIDE',
            closeProcess:async()=>true,startProcess:async(_exe,args)=>{actions.push(args[1]);return i+10;},
            takePlaceholder:async()=>assert.fail('跟跑者不能交接'),finishPlaceholder:noop
        };
        const ctx=vm.createContext({
            window:{addEventListener:noop,electronAPI:api},document:{getElementById:()=>({checked:false})},
            setTimeout(fn){if(fn.name==='cycle') cycle=fn;return 1;},clearTimeout:noop,crypto:{randomUUID},noop,
            localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
            owner,uid,folder,emit(name,data){ if(data.type==='jar') pending.push(data); pc.send(data); }
        });
        const run=expr=>vm.runInContext(expr,ctx);
        run(renderer);
        run("addLog=updateOnlineList=noop; socket={connected:true,emit}; isLoggedIn=fileWatcherState.isRunning=true;accountId=owner;"+
            "getBgiFolderPath=()=> '模拟';schedules=[{trigger:{type:'trigger-ride',config:{uid,username:owner,roomType:'jar'}},"+
            "action:{type:'start-online-dragon',config:{jsFolder:folder,configName:'盗罐'}}}];jarClient.restore()");
        pc.client.on('ride-precheck',(request,reply)=>run('checkBeforeOnline')(request,reply));
        async function step(){
            if(++polls>600) throw Error('模拟通信未在限次内完成 '+owner);
            await cycle();
            while(pending.length) {
                const req=pending.shift();
                const result=await pc.next('jar-result',m=>m.requestId===req.requestId);
                assert.equal(result.ok,true,req.action+' '+result.reason);
                await run('jarClient.reply')(result);
            }
        }
        let sign=0,picking=false,stage=0, frames=0, observed;
        const js=vm.createContext({
            settings:{autoReonline:['0','1','4',undefined][i],waitingOneDragon:'联机等待'},
            file:{ReadImageMatSync:x=>x,WriteTextSync:write,ReadTextSync:name=>
                busy && name==='jar-proof.json' ? '{"old":true}' : name.startsWith('assets/') ? fs.readFileSync(path.join(scripts,name),'utf8'):files.get(name)?.content||'{}'},
            log:{info:noop,warn:noop,error:msg=>assert.fail(msg)},RecognitionObject:{TemplateMatch:x=>x,ocr:noop},
            genshin:{returnMainUi:noop,uid:()=>uid,clearPartyCache:noop}, setGameMetrics:noop,
            sleep:async()=>{await step();await new Promise(resolve=>setTimeout(resolve,2));},
            dispatcher:{AddTrigger:()=>{assert.equal(picking,false);picking=true;},ClearAllTriggers:()=>{picking=false;}},
            RealtimeTimer:class{},
            captureGameRegion:()=>({dispose:noop,findMulti:()=>{
                if(i!==1||stage!==2||!picking) return [];
                if(++frames===2) observed();
                return [{text:'获得'},{text:'游医的药壶 ×1'}];
            }}),
            pathingScript:{run:async json=>{
                const tp=JSON.parse(json).positions[0].type==='teleport';
                assert.equal(picking,!tp);
                if(tp) stage++;
                actions.push((tp?'传送':'执行')+stage);
                // 只推进到第二次实际取图，避免机器繁忙时按固定毫秒数提前跑完。
                if(!tp && i===1 && stage===2) await new Promise(resolve=>{observed=resolve;});
                return {success:true};
            }}
        });
        vm.runInContext(source.slice(0,source.lastIndexOf('(async () =>')),js);
        js.getPlayerSign=js.playerSignOnFrame=()=>sign;
        js.autoEnter=async(config,entered)=>{
            assert.ok(n>1);
            assert.equal(config.maxEnterCount,n-1);
            sign=n===4?[1,4,2,3][i]:i+1;
            if(i) {assert.equal(config.enteringUID,team[0].uid);entered(sign);}
            return true;
        };
        js.collectHostEvidence=()=>undefined;
        js.waitForMainUI=()=>true;
        js.switchPartyIfNeeded=noop;
        js.leaveTeam=()=>{sign=0;actions.push('单人');};
        return {run,actions,step,write,async play(){await js.runJar();await step();assert.equal(picking,false);}};
    });
    pcs[0].write('jar-activation.json',JSON.stringify({requestId:randomUUID(),action:'activate',route:'winter-1',
        start:Date.now()-60000,end:Date.now(),uid:team[0].uid,success:true}),'bulk');
    await pcs[0].step();
    for(const [i,pc] of team.entries()){
        if(i===1) {
            mobile.send({type:'mobile-command',data:{command:'online',requestId:randomUUID(),targetConnectionId:pc.info.connectionId,
                params:{roomType:'jar',hostOnly:false,uid:pc.uid,username:'B',roomName:room}}});
            const result=(await mobile.next('mobile-command-result')).data;
            assert.equal(result.success,true,result.message);
        } else {
            const result=await pc.online({roomType:'jar',hostOnly:i===0&&hostOnly,notHost:false});
            assert.equal(result.type,'user-online-success',result.message);
        }
    }
    if (n<4) {
        admin.send({type:'force-jar-ride',roomName:room,confirmed:true});
        const res=await admin.next(['jar-ride-forced','error']);
        assert.equal(res.type,'jar-ride-forced',res.message);
        assert.equal(res.count,n);
    }
    const notices=await Promise.all(team.map(p=>p.next('ride-message-1')));
    const rideId=notices[0].rideId;
    assert.equal(notices[0].rideInfo.members.length,n-1);
    assert.equal(notices[0].rideInfo.forcedSeats,n<4?n:undefined);
    for(const [i,pc] of pcs.entries()) {
        assert.equal(notices[i].rideInfo.roomType,'jar');
        await pc.run('handleRideMessage1')(notices[i]);
    }
    const starts=await Promise.all(team.map(p=>p.next('ride-message-2')));
    for(const [i,pc] of pcs.entries()) await pc.run('handleRideMessage2')(starts[i]);
    team.at(-1).send({type:'get-current-user-info'});
    await team.at(-1).next('user-info');
    const balances=()=>accounts.slice(0,4).map(id=>app.get('userAccounts')[id].points);
    assert.deepEqual(balances(),[20,20,20,20]);
    await Promise.all(pcs.map(pc=>pc.play()));
    for(const pc of pcs) {
        assert.deepEqual(pc.actions,['盗罐',...Array.from({length:hostOnly?0:7},(_,i)=>['传送'+(i+1),'执行'+(i+1)]).flat(),'单人']);
        assert.equal(pc.run('jarClient.busy()'),false);
    }
    assert.deepEqual(balances(),[19+n,...Array(n-1).fill(19),...Array(4-n).fill(20)]);
    admin.send({type:'get-ride-records',date:rideId.slice(0,10)});
    const record=(await admin.next('ride-records')).data.find(r=>r.rideId===rideId);
    assert.equal(record.jar.phase,'ended');
    assert.equal(record.jar.settlement,n===1?'solo':'paid');
    assert.equal(record.jar.stages.length,hostOnly?0:7);
    assert.ok(record.jar.stages.every(stage=>stage.release.length===n && stage.done.length===n));
    assert.equal(record.jar.forcedSeats,n<4?n:undefined);
    if(n>1) {
        assert.equal(record.jar.proof.uid,team[1].uid);
        assert.equal(record.jar.proof.stage,2);
        assert.equal(record.jar.entered[team[1].uid].player,n===4?4:2);
        assert.deepEqual(Array.from(record.jar.counts),Array(n).fill(1));
        assert.equal(record.jarPoints.length,n);
    } else {
        assert.equal(record.jar.proof,undefined);
        assert.equal(record.jar.counts,undefined);
    }
    const counts=Array(n).fill(null);
    if(n>1) counts[1]=1;
    for(const reader of n>1?[mobile,team[1]]:[]){
        reader.send({type:'get-my-ride-records'});
        const data=(await reader.next('my-ride-records')).data.find(r=>r.rideId===rideId);
        assert.equal(data.jar.settlement,'paid');
        assert.equal(data.jarPoints,undefined);
        assert.equal(data.jar.hashes,undefined);
        assert.equal(data.jar.sockets,undefined);
        assert.equal(data.myPointChanges.length,1);
        assert.deepEqual(Array.from(data.jar.counts),counts);
        assert.deepEqual([data.myPointChanges[0].before,data.myPointChanges[0].after],[20,19]);
        reader.send({type:'get-my-point-history'});
        const entries=(await reader.next('my-point-history')).data.filter(r=>r.rideId===rideId);
        assert.equal(entries.length,1);
        assert.equal(entries[0].kind,'jar');
        assert.equal(entries[0].seat,2);
        assert.equal(entries[0].jar,undefined);
        reader.send({type:'get-my-point-ride',serial:entries[0].serial,requestId:7});
        const detail=(await reader.next('my-point-ride',m=>m.requestId===7)).data;
        assert.equal(detail.rideId,rideId);
        assert.equal(detail.jar.proof.stage,2);
        assert.equal(detail.jar.entered[team[1].uid].player,n===4?4:2);
        assert.deepEqual(Array.from(detail.jar.counts),counts);
        assert.equal(detail.jar.hashes,undefined);
        assert.equal(detail.jar.sockets,undefined);
        assert.equal(detail.pointEntries,undefined);
        assert.deepEqual(detail.myPointChanges,data.myPointChanges);
    }
    // 只推进桌面保护计时。0 不再排，第 1 次已生效的队员目标为 1 时也不排，其他队员带原车标识重排。
    for (const [i,pc] of pcs.entries()) {
        pc.run('const after=Date.now()+121000;Date.now=()=>after;dragonTimer=timerType=null;resetPreparedRide()');
        await pc.step();
        await pc.step();
        await pc.step();
        assert.deepEqual(pc.actions.slice(-2),['单人','联机等待']);
        assert.equal(pc.run("JSON.parse(localStorage.getItem('mojang-jar-v1')).plan"),undefined);
        if (i>=2) {
            const cooldown=await team[i].next('online-cooldown');
            assert.equal(cooldown.data.rideIdentifier,rideId);
            assert.equal(cooldown.data.uid,team[i].uid);
            assert.equal(cooldown.data.roomType,'jar');
        } else {
            team[i].send({type:'get-current-user-info'});
            await team[i].next('user-info');
            assert.equal(team[i].inbox.some(m=>m.type==='online-cooldown'),false);
        }
    }
});
