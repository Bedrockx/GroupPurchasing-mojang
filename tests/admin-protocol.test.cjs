const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const adminPage = fs.readFileSync(path.join(__dirname, '..', 'admin', 'admin.html'), 'utf8');
const adminScript = adminPage.match(/<script>([\s\S]*?)<\/script>/)[1];
const panelIds = Array.from(adminPage.matchAll(/<div id="([^"]+)" class="panel(?: active)?">/g), match => match[1]);
const account = 'test-admin';
const password = 'fixture-value';
const digest = value => createHash('sha256').update(value).digest('hex');
const initialQueries = ['get-all-accounts', 'get-all-rooms', 'get-rooms-status'];

function mockSocket() {
    const inbound = new Map();
    const outbound = [];
    const socket = {
        active: false,
        connected: false,
        id: undefined,
        outbound,
        sendBuffer: [],
        on(event, handler) {
            const listeners = inbound.get(event) || [];
            listeners.push(handler);
            inbound.set(event, listeners);
            return socket;
        },
        off(event, handler) {
            if (!event) inbound.clear();
            else if (!handler) inbound.delete(event);
            else inbound.set(event, (inbound.get(event) || []).filter(listener => listener !== handler));
            return socket;
        },
        connect() {
            socket.active = true;
            return socket;
        },
        disconnect() {
            socket.active = false;
            if (socket.connected) receiveDisconnect('io client disconnect');
            return socket;
        },
        emit(event, message) {
            assert.equal(event, 'message');
            outbound.push({ id: socket.id, message: structuredClone(message) });
            return socket;
        },
        receiveConnect(id) {
            socket.active = true;
            socket.id = id;
            socket.connected = true;
            notify('connect');
        },
        receiveDisconnect,
        receiveMessage(message) { notify('message', message); }
    };
    function notify(event, ...args) {
        for (const handler of [...(inbound.get(event) || [])]) handler(...args);
    }
    function receiveDisconnect(reason = 'transport close') {
        socket.connected = false;
        socket.id = undefined;
        notify('disconnect', reason);
    }
    return socket;
}

function mockElement(id = '') {
    const classes = new Set(id === 'main-container' ? ['hidden'] : []);
    const descendants = new Map();
    let html = '';
    let content = '';
    const node = {
        id, value: '', style: {}, checked: false, children: [],
        classList: {
            add: value => classes.add(value),
            remove: value => classes.delete(value),
            contains: value => classes.has(value)
        },
        get innerHTML() { return html; },
        set innerHTML(value) {
            node.children.length = 0;
            descendants.clear();
            html = value;
            content = '';
        },
        get textContent() { return content; },
        set textContent(value) {
            node.innerHTML = '';
            content = value;
        },
        events: {},
        addEventListener(name, fn) { node.events[name] = fn; },
        scrollTop: 0, clientHeight: 0, scrollHeight: 5200,
        getBoundingClientRect: () => ({ top: 0, height: 18 }),
        get firstElementChild() { return node.children[0]; },
        appendChild(child) { node.children.push(child); },
        prepend(child) { node.children.unshift(child); },
        replaceChildren(...children) { node.textContent = ''; node.children.push(...children); },
        querySelectorAll(selector) {
            assert.equal(selector, '[data-hit]');
            return Array.from(html.matchAll(/data-hit="(\d+)"/g), ([, hit]) => ({
                ...mockElement(), dataset: { hit }, parentElement: mockElement()
            }));
        },
        querySelector(selector) {
            if (!descendants.has(selector)) {
                const markup = selector.startsWith('#') ? `id="${selector.slice(1)}"` : `<${selector}`;
                assert.ok(html.includes(markup), selector);
                descendants.set(selector, mockElement());
            }
            return descendants.get(selector);
        }
    };
    return node;
}

function adminBrowser() {
    const sockets = [];
    const elements = new Map();
    const readers = [];
    function mockStorage() {
        const saved = new Map();
        return {
            getItem: key => saved.get(key) ?? null,
            setItem: (key, value) => saved.set(key, String(value)),
            removeItem: key => saved.delete(key)
        };
    }
    const element = id => {
        if (!elements.has(id)) elements.set(id, mockElement(id));
        return elements.get(id);
    };
    const context = vm.createContext({
        io() {
            const socket = mockSocket();
            sockets.push(socket);
            return socket;
        },
        document: {
            addEventListener() {},
            getElementById: element,
            createElement() { return mockElement(); },
            querySelectorAll(selector) {
                assert.equal(selector, '.panel');
                return panelIds.map(element);
            }
        },
        window: {},
        console: { log() {}, error() {}, warn() {} },
        localStorage: mockStorage(),
        sessionStorage: mockStorage(),
        crypto: webcrypto,
        CryptoJS: { SHA256: digest },
        Blob, Response, DecompressionStream, TextDecoder,
        FileReader: class {
            readAsDataURL() { readers.push(this); }
        },
        setTimeout() { return 1; },
        clearTimeout() {},
        alert() {},
        confirm() { return true; }
    });
    const evaluate = code => vm.runInContext(code, context);
    evaluate(adminScript);
    element('admin-login-account').value = account;
    element('admin-login-password').value = password;
    return {
        sockets, readers, element, evaluate,
        login() {
            evaluate('adminLogin()');
            assert.equal(sockets.length, 1);
            return sockets[0];
        },
        mainVisible() { return !element('main-container').classList.contains('hidden'); },
        loginVisible() { return !element('login-container').classList.contains('hidden'); }
    };
}

function checkChallenge(socket, id, key) {
    assert.deepEqual(socket.outbound.at(-1), {
        id, message: { type: 'login', accountId: account, isAdminLogin: true }
    });
    socket.receiveMessage({ type: 'login-key', key });
    assert.deepEqual(socket.outbound.at(-1), {
        id, message: { type: 'login', accountId: account, isAdminLogin: true, key, password: digest(password + key) }
    });
}

function authorize(socket) {
    socket.receiveMessage({ type: 'login-success', accountId: account, isAdmin: true });
}

function startAdminSession(browser) {
    const socket = browser.login();
    socket.receiveConnect('first');
    checkChallenge(socket, 'first', 'first-key');
    authorize(socket);
    return socket;
}

function checkInitialQueries(socket, id) {
    const commands = socket.outbound
        .filter(item => item.id === id && item.message.type !== 'login')
        .map(item => item.message.type);
    for (const query of initialQueries) assert.ok(commands.includes(query), query);
}

test('管理端自助解冻记录按需分页，离开用户管理或断线后旧回执不再显示', async () => {
    const panel = adminPage.slice(adminPage.indexOf('<div id="user-management-panel"'), adminPage.indexOf('<div id="online-users-panel"'));
    assert.match(panel, /id="room-permissions-output"[\s\S]*id="unfreeze-toggle"[^>]*aria-expanded="false"[\s\S]*<section id="unfreeze-records" hidden>/);
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const toggle = browser.element('unfreeze-toggle');
    toggle.setAttribute = (name, value) => { toggle[name] = value; };
    const records = browser.element('unfreeze-records');
    records.hidden = true;
    let scrolls = 0;
    records.scrollIntoView = () => { scrolls++; };
    const list = browser.element('unfreeze-record-list');
    const requests = [];
    socket.timeout = () => socket;
    socket.emitWithAck = (event, data) => {
        assert.equal(event, 'self-unfreeze');
        return new Promise(resolve => requests.push({ data, resolve }));
    };
    const item = {
        accountId: '测试<甲>', connectionId: '电脑', at: 123, frozenAt: 10, status: 'partial',
        rides: [{ rideId: '车次<一>' }], files: [{ name: 'better-genshin-impact20261228_001.log', size: 1024 }]
    };
    browser.evaluate('switchToUserManagement()');
    assert.equal(requests.length, 0);
    assert.equal(records.hidden, true);
    const pending = browser.evaluate('openUnfreezeRecords()');
    assert.equal(records.hidden, false);
    assert.equal(toggle['aria-expanded'], 'true');
    assert.equal(requests[0].data.action, 'list');
    requests[0].resolve({ ok:true, records:[item], next:'游标一' });
    await pending;
    assert.equal(scrolls, 1);
    const [head, rides, download] = list.children[0].children;
    assert.match(head.innerHTML, /测试&lt;甲&gt;.*部分缺失/);
    assert.match(rides.innerHTML, /车次&lt;一&gt;/);
    assert.equal(download.title, item.files[0].name);
    assert.match(download.textContent, /BGI 2026-12-28_001/);
    assert.equal(browser.element('unfreeze-more').hidden, false);
    const next = browser.evaluate('loadUnfreezeRecords()');
    assert.equal(requests[1].data.before, '游标一');
    requests[1].resolve({ ok:true, records:[{ ...item, files:[], status:'skipped', bgiTooLarge:true }], next:null });
    await next;
    assert.equal(list.children.length, 2);
    assert.match(list.children[1].children[1].innerHTML, /超过 5 MiB 的 BGI 日志未上传/);
    assert.equal(list.children[1].children.length, 2, '超限日志没有下载按钮');
    assert.equal(browser.element('unfreeze-more').hidden, true);

    const refresh = browser.evaluate('openUnfreezeRecords()');
    browser.evaluate('switchToRoomsOverview()');
    requests[2].resolve({ ok:true, records:[item], next:null });
    await refresh;
    assert.equal(list.children.length, 0);
    assert.equal(toggle['aria-expanded'], 'false');
    const last = browser.evaluate('switchToUserManagement(); openUnfreezeRecords()');
    socket.receiveDisconnect();
    requests[3].resolve({ ok:true, records:[item], next:null });
    await last;
    assert.equal(list.children.length, 0);
    assert.equal(records.hidden, true);
    assert.equal(scrolls, 1);
});

test('登录挑战和管理查询使用同一连接，认证前不发送管理请求', () => {
    const browser = adminBrowser();
    const socket = browser.login();
    socket.receiveConnect('first');
    checkChallenge(socket, 'first', 'first-key');

    browser.evaluate('refreshRoomsStatus(); loadVersions();');
    assert.deepEqual(socket.outbound.map(item => item.message.type), ['login', 'login']);
    assert.equal(browser.mainVisible(), false);
    assert.equal(browser.loginVisible(), true);

    authorize(socket);
    assert.equal(browser.sockets.length, 1);
    assert.equal(browser.mainVisible(), true);
    assert.equal(browser.loginVisible(), false);
    checkInitialQueries(socket, 'first');
    browser.evaluate('loadVersions()');
    assert.deepEqual(socket.outbound.at(-1), { id: 'first', message: { type: 'get-versions' } });
});

test('断线隐藏管理页，同一 Socket 新连接重新认证后刷新状态', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);

    socket.sendBuffer.push({ data: ['message', { type: 'update-versions' }] });
    socket.receiveDisconnect();
    assert.equal(socket.sendBuffer.length, 0);
    assert.equal(browser.mainVisible(), false);
    assert.equal(browser.loginVisible(), true);
    assert.match(browser.element('admin-login-error').textContent, /断开|重连|恢复/);
    const beforeReconnect = socket.outbound.length;
    browser.evaluate('refreshRoomsStatus()');
    assert.equal(socket.outbound.length, beforeReconnect);

    socket.receiveConnect('reconnected');
    checkChallenge(socket, 'reconnected', 'next-key');
    socket.receiveMessage({ type: 'versions-result', data: { clientVersion: 'stale', groupPurchasingVersion: 'stale' } });
    assert.notEqual(browser.element('current-client-version').textContent, 'stale');
    browser.evaluate('loadVersions()');
    assert.deepEqual(socket.outbound.slice(beforeReconnect).map(item => item.message.type), ['login', 'login']);
    assert.equal(browser.mainVisible(), false);

    authorize(socket);
    assert.equal(browser.sockets.length, 1);
    assert.equal(browser.mainVisible(), true);
    assert.equal(browser.loginVisible(), false);
    checkInitialQueries(socket, 'reconnected');
});

test('新连接未应答登录挑战时，旧认证结果不能恢复管理页', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    socket.receiveDisconnect();
    const beforeReconnect = socket.outbound.length;
    socket.receiveConnect('reconnected');
    authorize(socket);

    assert.equal(browser.mainVisible(), false);
    assert.equal(browser.loginVisible(), true);
    assert.deepEqual(socket.outbound.slice(beforeReconnect).map(item => item.message.type), ['login']);
});

for (const [label, reply] of [
    ['普通账号', { accountId: account, isAdmin: false }],
    ['管理员字段不是布尔值', { accountId: account, isAdmin: 'true' }],
    ['账号不匹配', { accountId: 'another-account', isAdmin: true }],
    ['缺少账号', { isAdmin: true }]
]) {
    test(`拒绝恢复管理页：${label}`, () => {
        const browser = adminBrowser();
        const socket = startAdminSession(browser);
        socket.receiveDisconnect();
        const beforeReconnect = socket.outbound.length;
        socket.receiveConnect('reconnected');
        checkChallenge(socket, 'reconnected', 'next-key');
        socket.receiveMessage({ type: 'login-success', ...reply });

        browser.evaluate('refreshRoomsStatus()');
        assert.equal(browser.mainVisible(), false);
        assert.deepEqual(socket.outbound.slice(beforeReconnect).map(item => item.message.type), ['login', 'login']);
    });
}

test('主动退出后不接受旧 Socket 的迟到连接和管理员认证结果', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    browser.evaluate('logout()');
    assert.equal(socket.connected, false);
    const sentBefore = socket.outbound.length;

    socket.receiveConnect('stale');
    socket.receiveMessage({ type: 'login-key', key: 'stale-key' });
    authorize(socket);
    browser.evaluate('refreshRoomsStatus()');
    assert.equal(browser.mainVisible(), false);
    assert.equal(browser.loginVisible(), true);
    assert.equal(socket.outbound.length, sentBefore);
});

// 在内存中生成单文件 ZIP，不依赖本地的发布目录。
function versionPackage(kind, version, { name, stored = false, entry, body } = {}) {
    const { crc32, deflateRawSync } = require('node:zlib');
    const client = kind === 'client';
    const fileName = name ?? (client ? 'mojang.zip' : 'ArtifactsGroupPurchasing.zip');
    const path = Buffer.from(entry ?? (client ? 'resources/app.asar' : 'manifest.json'));
    let bytes = Buffer.from(JSON.stringify({ version }));
    if (client) {
        const tree = Buffer.from(JSON.stringify({ files: { 'package.json': { offset: '3', size: bytes.length } } }));
        const header = Buffer.alloc(16 + Math.ceil(tree.length / 4) * 4);
        header.writeUInt32LE(4);
        header.writeUInt32LE(header.length - 8, 4);
        header.writeUInt32LE(header.length - 12, 8);
        header.writeUInt32LE(tree.length, 12);
        tree.copy(header, 16);
        bytes = Buffer.concat([header, Buffer.from('...'), bytes]);
    }
    if (body) bytes = body;
    const packed = stored ? bytes : deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(path.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    local.copy(directory, 6, 4);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(directory.length + path.length, 12);
    end.writeUInt32LE(local.length + path.length + packed.length, 16);
    return new File([local, path, packed, directory, path, end], fileName);
}

function versionForm() {
    const { element, evaluate, readers, ...browser } = adminBrowser();
    const socket = startAdminSession(browser);
    const report = (clientVersion, groupPurchasingVersion, type = 'versions-result') =>
        socket.receiveMessage({ type, data: { clientVersion, groupPurchasingVersion, success: true } });
    const select = (kind, file) => {
        const picker = element(kind + '-package-file');
        picker.files = file ? [file] : [];
        picker.value = file?.name ?? '';
        return picker.events.change();
    };
    const edit = (kind, version) => {
        const input = element('new-' + kind + '-version');
        input.value = version;
        input.events.input();
    };
    const sent = () => socket.outbound.map(item => item.message).filter(m => m.type === 'update-versions');
    report('2.3.5', '2.9.2');
    return { socket, element, evaluate, readers, report, select, edit, sent,
        client: element('new-client-version'), group: element('new-group-version') };
}

test('管理端读取用户端 ASAR 及团购清单，选包和上传均不自动保存，手动保存只提交变动项', async () => {
    const { socket, element, evaluate, readers, report, select, sent, client, group } = versionForm();
    const before = socket.outbound.length;
    await select('client', versionPackage('client', '2.3.6'));
    assert.equal(client.value, '2.3.6');
    assert.equal(group.value, '2.9.2');
    assert.equal(element('current-client-version').textContent, '2.3.5');
    assert.equal(socket.outbound.length, before);
    assert.equal(readers.length, 0);
    evaluate("uploadPackage('client')");
    readers[0].onload({ target: { result: 'data:application/zip;base64,QQ==' } });
    assert.equal(socket.outbound.at(-1).message.type, 'upload-client-package');
    evaluate('updateVersions()');
    socket.receiveMessage({ type: 'upload-client-package-result', data: { success: true } });
    assert.equal(element('client-package-file').value, '');
    assert.equal(client.value, '2.3.6');
    assert.deepEqual(sent(), []);
    evaluate('updateVersions()');
    assert.deepEqual(sent(), [{ type: 'update-versions', clientVersion: '2.3.6' }]);
    await select('group', versionPackage('group', '2.9.3', { stored: true }));
    report('2.3.6', '2.9.2', 'update-versions-result');
    assert.equal(group.value, '2.9.3');
    assert.equal(client.value, '2.3.6');
    evaluate('updateVersions()');
    assert.deepEqual(sent()[1], { type: 'update-versions', groupPurchasingVersion: '2.9.3' });
});

test('版本读取保留手动修改，刷新不覆盖待保存项，换包、清空和退出登录使旧读取失效', async () => {
    const { select, edit, evaluate, report, sent, client, group, element } = versionForm();
    const first = select('client', versionPackage('client', '2.3.6'));
    const last = select('client', versionPackage('client', '2.3.7', { stored: true }));
    const other = select('group', versionPackage('group', '2.9.3'));
    edit('group', '2.9.4');
    evaluate('updateVersions()');
    assert.deepEqual(sent(), []);
    await Promise.all([first, last, other]);
    report('2.3.5', '2.9.2');
    assert.equal(client.value, '2.3.7');
    assert.equal(group.value, '2.9.4');
    assert.match(element('group-package-version').textContent, /2\.9\.3/);
    await select('client', null);
    assert.equal(client.value, '2.3.5');
    const pending = select('client', versionPackage('client', '2.3.8'));
    evaluate('logout()');
    await pending;
    assert.equal(client.value, '');
    assert.equal(group.value, '');
    assert.equal(element('client-package-version').textContent, '');
});

test('版本文件损坏、错包和不支持的浏览器都不残留前一个自动填入值，支持手填', async () => {
    const { select, edit, evaluate, element, sent, group } = versionForm();
    for (const invalid of [
        new File(['bad'], 'ArtifactsGroupPurchasing.zip'),
        versionPackage('group', '9.9.9', { entry: 'sub/manifest.json' }),
        versionPackage('group', '9.9.9', { name: 'mojang.zip' }),
        versionPackage('group', '9.9.9', { body: Buffer.from('{') }),
        versionPackage('group', 'v2.9.3'),
        versionPackage('group', '2.' + '1'.repeat(31))
    ]) {
        await select('group', versionPackage('group', '2.9.3'));
        assert.equal(group.value, '2.9.3');
        await select('group', invalid);
        assert.equal(group.value, '2.9.2');
        assert.match(element('group-package-version').textContent, /请选择|手动输入/);
    }
    evaluate('DecompressionStream = undefined');
    await select('group', versionPackage('group', '2.9.3'));
    assert.match(element('group-package-version').textContent, /手动输入/);
    edit('group', '2.9.3');
    evaluate('updateVersions()');
    assert.deepEqual(sent(), [{ type: 'update-versions', groupPurchasingVersion: '2.9.3' }]);
});

test('上传期间改选下一包，旧上传结果不清空新选择，上传失败也不自动保存', async () => {
    const { select, evaluate, element, socket, sent, client } = versionForm();
    await select('client', versionPackage('client', '2.3.6'));
    evaluate("uploadPackage('client')");
    await select('client', versionPackage('client', '2.3.7'));
    socket.receiveMessage({ type: 'upload-client-package-result', data: { success: true } });
    assert.equal(element('client-package-file').value, 'mojang.zip');
    assert.equal(client.value, '2.3.7');
    evaluate("uploadPackage('client')");
    socket.receiveMessage({ type: 'upload-client-package-result', data: { success: false } });
    assert.deepEqual(sent(), []);
    assert.equal(client.value, '2.3.7');
});

test('断线前开始读取的上传分片不会在重新认证后进入新连接', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    browser.evaluate("const testUpload = {name:'mojang.zip', size:1, slice:()=>({})}; uploadFile(testUpload, 'upload-client-package', () => {});");
    assert.equal(browser.readers.length, 1);
    const finishOldRead = browser.readers[0].onload;

    socket.receiveDisconnect();
    socket.receiveConnect('reconnected');
    checkChallenge(socket, 'reconnected', 'next-key');
    authorize(socket);
    browser.evaluate("uploadFile(testUpload, 'upload-client-package', () => {});");
    assert.equal(browser.readers.length, 2);
    const fileResult = { target: { result: 'data:application/zip;base64,QQ==' } };
    finishOldRead(fileResult);
    assert.equal(socket.outbound.some(item => item.message.type === 'upload-client-package'), false);
    browser.readers[1].onload(fileResult);
    const parts = socket.outbound.filter(item => item.message.type === 'upload-client-package');
    assert.equal(parts.length, 1);
    assert.equal(parts[0].id, 'reconnected');
    assert.equal(parts[0].message.isFirstChunk, true);
});

test('房间用户按当前房间显示，强制下线回执刷新房间与概览', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const roomSelect = browser.element('admin-room-select');
    const properties = browser.element('room-properties-output');
    const users = browser.element('room-users-output');
    const roster = roomName => ({
        type: 'room-users',
        roomProperties: { name: roomName, mode: 'random', count: 2 },
        users: [{ accountId: 'test-member', username: '队员', uid: '100000001', online: true }]
    });
    roomSelect.value = 'room-A';
    browser.evaluate('loadRoomUsers()');
    roomSelect.value = 'room-B';
    browser.evaluate('loadRoomUsers()');
    socket.receiveMessage(roster('room-A'));
    assert.match(properties.textContent, /正在加载/);
    assert.equal(users.children.length, 0);

    socket.receiveMessage(roster('room-B'));
    assert.match(properties.innerHTML, /room-B/);
    assert.equal(users.children.length, 1);
    users.children[0].querySelector('button').onclick();
    assert.deepEqual(socket.outbound.at(-1).message, {
        type: 'toggle-user-status', uid: '100000001', roomName: 'room-B'
    });

    const sentBefore = socket.outbound.length;
    socket.receiveMessage({ type: 'user-offline-success', data: { room: 'room-B', uid: '100000001' } });
    assert.deepEqual(socket.outbound.slice(sentBefore).map(item => item.message), [
        { type: 'get-rooms-status' },
        { type: 'get-room-users', roomName: 'room-B' }
    ]);
});

test('切换账号后忽略旧账号详情和权限确认，当前账号仍能更新房权', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const userSelect = browser.element('admin-user-select');
    const details = browser.element('user-info-output');
    const permissions = browser.element('room-permissions-output');
    const userInfo = (accountId, room) => ({ type: 'user-info', data: { account: accountId, rooms: [room] } });
    const rooms = { type: 'all-rooms', data: ['room-A', 'room-B'] };
    const permissionRow = () => permissions.children[0].children[0].children[0];

    userSelect.value = 'user-A';
    browser.evaluate('loadUserInfo()');
    socket.receiveMessage(userInfo('user-A', 'room-A'));
    socket.receiveMessage(rooms);
    assert.match(permissionRow().innerHTML, /room-A/);
    permissionRow().querySelector('button').onclick();
    assert.equal(browser.element('custom-modal').style.display, 'flex');
    userSelect.value = 'user-B';
    browser.evaluate('loadUserInfo()');
    const beforeOldReplies = socket.outbound.length;
    browser.evaluate('closeCustomModal(true)');
    socket.receiveMessage(userInfo('user-A', 'room-A'));
    socket.receiveMessage(rooms);
    assert.equal(socket.outbound.length, beforeOldReplies);
    assert.match(details.textContent, /正在加载/);
    assert.equal(permissions.children.length, 0);

    socket.receiveMessage(userInfo('user-B', 'room-B'));
    socket.receiveMessage(rooms);
    assert.match(details.innerHTML, /user-B/);
    assert.match(permissionRow().innerHTML, /room-B/);
    permissionRow().querySelector('button').onclick();
    browser.evaluate('closeCustomModal(true)');
    assert.deepEqual(socket.outbound.at(-1).message, {
        type: 'update-room-permission', accountId: 'user-B', room: 'room-B', isGranted: false
    });
});

test('信任和冻结传递明确状态，调分重试保留编号并按回执清理', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const accountId = 'test-member';
    const selectUser = () => {
        browser.element('admin-user-select').value = accountId;
        browser.evaluate('loadUserInfo()');
    };
    const receiveUser = value => socket.receiveMessage({
        type: 'user-info', data: { account: accountId, safe: value, isFrozen: value }
    });
    const editPoints = value => {
        browser.element('edit-points-input').value = String(value);
        browser.element('user-info-output').querySelector('button').onclick();
        browser.evaluate('closeCustomModal(true)');
        const { message } = socket.outbound.at(-1);
        assert.deepEqual(message, {
            type: 'edit-user-points', accountId, pointsChange: value, operationId: message.operationId
        });
        assert.match(message.operationId, /^[a-f0-9]{32}$/);
        return message.operationId;
    };
    const ack = operationId => socket.receiveMessage({ type: 'success', operationId, message: '积分已更新' });

    selectUser();
    for (const value of [false, true]) {
        receiveUser(value);
        browser.element('safe-user-btn').onclick();
        assert.deepEqual(socket.outbound.at(-1).message, { type: 'toggle-safe-user', accountId, safe: !value });
        browser.element('freeze-user-btn').onclick();
        assert.deepEqual(socket.outbound.at(-1).message, { type: 'toggle-freeze-user', accountId, isFrozen: !value });
    }
    const firstId = editPoints(5);
    const otherId = editPoints(-1);
    assert.notEqual(firstId, otherId);

    socket.receiveDisconnect();
    socket.receiveConnect('reconnected');
    checkChallenge(socket, 'reconnected', 'next-key');
    authorize(socket);
    selectUser();
    receiveUser(false);
    assert.equal(editPoints(5), firstId);
    ack(otherId);
    receiveUser(false);
    assert.equal(editPoints(5), firstId);
    ack(firstId);
    receiveUser(false);
    assert.notEqual(editPoints(5), firstId);
});

test('总控页签位于管理导航，冻结切换需要确认和本次回执', () => {
    const navigation = adminPage.match(/<div class="flex-row admin-nav"[^>]*>([\s\S]*?)<\/div>/)[1];
    const tabs = Array.from(navigation.matchAll(/onclick="(switchTo\w+)\(\)"/g), match => match[1]);
    const tabIndex = tabs.indexOf('switchToServerControl');
    assert.ok(tabIndex > 0);
    assert.equal(tabs[tabIndex - 1], 'switchToGainRecords');
    assert.equal(tabs[tabIndex + 1], 'switchToRoomManagement');
    assert.ok(panelIds.includes('server-control-panel'));

    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const freeze = browser.element('group-purchasing-freeze-btn');
    const status = browser.element('group-purchasing-status');
    const reply = (requestType, groupPurchasingFrozen) => socket.receiveMessage({
        type: 'server-control-status', requestType, groupPurchasingFrozen
    });
    const broadcast = groupPurchasingFrozen => socket.receiveMessage({ type: 'server-control-status', groupPurchasingFrozen });
    const sentBefore = socket.outbound.length;
    browser.evaluate('switchToServerControl(); refreshServerControl(); confirmGroupPurchasingFreeze()');
    assert.equal(browser.element('server-control-panel').classList.contains('active'), true);
    assert.equal(browser.element('rooms-status-panel').classList.contains('active'), false);
    assert.equal(freeze.disabled, true);
    assert.deepEqual(socket.outbound.slice(sentBefore).map(item => item.message), [{ type: 'get-server-control' }]);

    reply('get-server-control', false);
    assert.match(status.textContent, /已开放/);
    assert.match(freeze.textContent, /^冻结/);
    const beforeConfirm = socket.outbound.length;
    browser.evaluate('confirmGroupPurchasingFreeze()');
    assert.equal(browser.element('custom-modal').style.display, 'flex');
    assert.equal(socket.outbound.length, beforeConfirm);
    browser.evaluate('closeCustomModal(false)');
    assert.equal(socket.outbound.length, beforeConfirm);

    browser.evaluate('confirmGroupPurchasingFreeze(); closeCustomModal(true); confirmGroupPurchasingFreeze(); closeCustomModal(true)');
    assert.deepEqual(socket.outbound.slice(beforeConfirm).map(item => item.message), [
        { type: 'set-group-purchasing-frozen', frozen: true }
    ]);
    broadcast(true);
    assert.match(status.textContent, /已冻结/);
    assert.equal(freeze.disabled, true);
    reply('set-group-purchasing-frozen', true);
    assert.equal(freeze.disabled, false);
    assert.match(freeze.textContent, /^解冻/);

    browser.evaluate('confirmGroupPurchasingFreeze(); closeCustomModal(true)');
    assert.deepEqual(socket.outbound.at(-1).message, { type: 'set-group-purchasing-frozen', frozen: false });
    reply('set-group-purchasing-frozen', false);
    assert.match(status.textContent, /已开放/);
    broadcast(true);
    assert.match(status.textContent, /已冻结/);
    assert.equal(freeze.disabled, false);
});

test('全体解冻与重启分别等待回执，重复确认和无关错误不会再提交', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    browser.evaluate('switchToServerControl()');
    socket.receiveMessage({
        type: 'server-control-status', requestType: 'get-server-control', groupPurchasingFrozen: true
    });
    const unfreeze = browser.element('unfreeze-all-users-btn');
    const restart = browser.element('restart-server-btn');
    const notice = browser.element('server-control-notice');
    const sentBefore = socket.outbound.length;
    browser.evaluate('confirmUnfreezeAllUsers()');
    assert.equal(socket.outbound.length, sentBefore);
    browser.evaluate('closeCustomModal(true); confirmUnfreezeAllUsers(); closeCustomModal(true)');
    assert.equal(unfreeze.disabled, true);
    assert.equal(restart.disabled, true);
    assert.deepEqual(socket.outbound.slice(sentBefore).map(item => item.message), [{ type: 'unfreeze-all-users' }]);
    socket.receiveMessage({ type: 'error', requestType: 'restart-server', message: '旧重启错误' });
    assert.equal(unfreeze.disabled, true);
    socket.receiveMessage({ type: 'unfreeze-all-users-success', count: 3 });
    assert.match(notice.textContent, /3 个账号/);
    assert.equal(unfreeze.disabled, false);

    const beforeRestart = socket.outbound.length;
    browser.evaluate('confirmRestartServer(); closeCustomModal(false)');
    assert.equal(socket.outbound.length, beforeRestart);
    browser.evaluate('confirmRestartServer(); closeCustomModal(true); confirmRestartServer(); closeCustomModal(true)');
    assert.deepEqual(socket.outbound.slice(beforeRestart).map(item => item.message), [{ type: 'restart-server' }]);
    socket.receiveMessage({ type: 'restart-server-accepted' });
    assert.equal(restart.disabled, true);
    assert.equal(unfreeze.disabled, false);
    assert.match(notice.textContent, /已受理/);
    browser.evaluate('confirmRestartServer(); closeCustomModal(true)');
    assert.equal(socket.outbound.length, beforeRestart + 1);

    socket.receiveMessage({ type: 'error', requestType: 'restart-server', message: '重启执行失败' });
    assert.equal(restart.disabled, false);
    assert.match(notice.textContent, /重启执行失败/);
});

test('总控断线回收等待请求和旧确认，重新认证后按新状态操作', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const card = browser.element('server-control-panel');
    const freeze = browser.element('group-purchasing-freeze-btn');
    const status = browser.element('group-purchasing-status');
    browser.evaluate('switchToServerControl()');
    socket.receiveMessage({
        type: 'server-control-status', requestType: 'get-server-control', groupPurchasingFrozen: true
    });
    browser.evaluate('confirmRestartServer()');
    socket.receiveDisconnect();
    assert.equal(freeze.disabled, true);
    assert.match(status.textContent, /未知/);
    assert.equal(browser.element('custom-modal').style.display, 'none');
    assert.equal(browser.mainVisible(), false);
    const beforeReconnect = socket.outbound.length;
    socket.receiveConnect('reconnected');
    checkChallenge(socket, 'reconnected', 'next-key');
    browser.evaluate('switchToServerControl(); closeCustomModal(true)');
    assert.deepEqual(socket.outbound.slice(beforeReconnect).map(item => item.message.type), ['login', 'login']);
    authorize(socket);
    assert.equal(card.classList.contains('active'), false);
    browser.evaluate('switchToServerControl()');
    assert.deepEqual(socket.outbound.at(-1).message, { type: 'get-server-control' });
    socket.receiveMessage({
        type: 'server-control-status', requestType: 'get-server-control', groupPurchasingFrozen: false
    });
    assert.match(status.textContent, /已开放/);

    browser.evaluate('confirmRestartServer(); closeCustomModal(true)');
    assert.equal(browser.element('restart-server-btn').disabled, true);
    socket.receiveDisconnect();
    assert.equal(browser.element('restart-server-btn').disabled, false);
    assert.equal(browser.element('server-control-notice').textContent, '');
});

function crashRideRecord(overrides = {}) {
    return {
        rideId: '测试炸车', createdAt: 1, roomName: '测试房间', status: 'crashed',
        riders: ['房主', '乙', '丙', '丁'].map((username, index) => ({
            username, uid: String(100000001 + index), accountId: '账号' + (index + 1)
        })),
        crashReports: [{
            accountId: '账号1', uid: '100000001', crashType: 'waitForExpectedPlayers',
            enteredUids: ['100000002', '100000004'], missingUids: ['100000003']
        }],
        ...overrides
    };
}

function renderCrashRide(record) {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    browser.element('ride-filter-room').value = 'all';
    browser.element('ride-filter-status').value = 'all';
    socket.receiveMessage({ type: 'ride-records', data: [record] });
    const records = browser.element('ride-records-container').children;
    assert.equal(records.length, 1);
    const html = records[0].innerHTML;
    assert.match(html, /<span class="user-text">测试房间<\/span> · 发车记录/);
    // 只移除纯文本姓名的字体标签，保留其他标记及转义内容供下面的协议断言核对。
    return html.replace(/<span class="user-text">([^<]*)<\/span>/g, '$1');
}

test('管理端单车进度仅展开时加载，区分匹配席位和游戏位置，过期回复不能写入其他车次',()=>{
    const browser=adminBrowser(), socket=startAdminSession(browser);
    const record=crashRideRecord({rideId:'进度车'});
    record.riders[1].username='<队员>';
    const list={type:'ride-records',data:[record],supportsRideProgress:true};
    browser.element('ride-filter-room').value='all';
    browser.element('ride-filter-status').value='all';
    socket.receiveMessage(list);
    const card=browser.element('ride-records-container').children[0].innerHTML;
    assert.match(card,/单车进度/);
    assert.ok(card.indexOf('归责')<card.indexOf('单车进度'));
    assert.equal(socket.outbound.some(m=>m.message.type==='get-ride-progress'),false);
    const panel=browser.element('ride-progress-0');
    const body=panel.lastElementChild=mockElement();
    const toggle=()=>browser.evaluate("loadRideProgress(document.getElementById('ride-progress-0'),0)");
    panel.open=true;toggle();
    const req=socket.outbound.at(-1).message;
    assert.equal(req.type,'get-ride-progress');
    assert.equal(req.rideId,'进度车');
    const at=Date.parse('2026-01-01T12:00:00Z');
    const step={seat:2,uid:'100000002',player:3,at,receivedAt:at+9000,label:'<进度>',late:true};
    const reply={type:'ride-progress',rideId:req.rideId,requestId:req.requestId,success:true,
        steps:[step,{...step,seat:3,label:'错位'},{...step,at:at-15000,label:'先到'}]};
    socket.receiveMessage({...reply,rideId:'其他车'});
    assert.match(body.textContent,/读取/);
    panel.open=false;toggle();panel.open=true;toggle();
    socket.receiveMessage(reply);
    assert.match(body.textContent,/读取/);
    const latest=socket.outbound.at(-1).message;
    socket.receiveMessage({...reply,requestId:latest.requestId});
    const html=body.innerHTML;
    assert.match(html,/席位 2.*&lt;队员&gt;/);
    assert.match(html,/3P/);
    assert.match(html,/20:00:00/);
    assert.match(html,/收件.*20:00:09/);
    assert.match(html,/收证结束后收到/);
    assert.ok(html.indexOf('先到')<html.indexOf('&lt;进度&gt;'));
    assert.doesNotMatch(html,/错位|<进度>|<队员>/);
    panel.open=false;toggle();panel.open=true;toggle();
    socket.receiveMessage({...reply,requestId:socket.outbound.at(-1).message.requestId,steps:[]});
    assert.match(body.textContent,/暂无进度/);
    socket.receiveMessage({...list,supportsRideProgress:false});
    assert.doesNotMatch(browser.element('ride-records-container').children[0].innerHTML,/单车进度/);
});

test('管理端明确显示房主与未报告队员共同判责的条件和两个责任席位', () => {
    const html = renderCrashRide(crashRideRecord({
        crashReports: ['100000002','100000003'].map(uid => ({ uid, crashType: 'playerTimeoutEnterWorld' })),
        crashVerdict: { status: 'attributed', atFaultUids: ['100000001','100000004'], reason: 'host-and-unreported-guest' }
    }));
    assert.match(html, /最终过错方:<\/strong> 房主 .*位置: 1.*丁 .*位置: 4/);
    assert.match(html, /归责依据:<\/strong> 两名队员报告入场失败.*未报炸车.*无入场或到位确认.*共同负责/);
    assert.ok(html.indexOf('共同负责') < html.indexOf('报告人:'));
});

test('管理端按本车 UID 还原炸车人员，直接显示服务端保存的过错方及依据', () => {
    const record = crashRideRecord({
        crashVerdict: { status: 'attributed', atFaultUids: ['100000003'], reason: 'verified-missing', decidedAt: 2 }
    });
    record.crashReports[0].enteredUids[0] = 100000002;
    record.crashReports[0].reporter = { username: '过时报告人' };
    record.crashReports[0].notEnteredPlayers = ['过时缺席人'];
    const html = renderCrashRide(record);
    assert.match(html, /报告人: 房主 \(UID: 100000001, 位置: 1\)/);
    assert.match(html, /已进入: 乙 \(UID: 100000002, 位置: 2\), 丁 \(UID: 100000004, 位置: 4\)/);
    assert.match(html, /未进入: 丙 \(UID: 100000003, 位置: 3\)/);
    assert.match(html, /最终过错方:<\/strong> 丙 \(UID: 100000003, 位置: 3\)/);
    assert.match(html, /归责依据:<\/strong> 房主确认的缺席席位/);
    assert.doesNotMatch(html, /过时报告人|过时缺席人|历史记录未保存/);
});

test('历史报告保留旧字段详情，缺少最终归责记录时不会按旧名单推断过错方', () => {
    const html = renderCrashRide(crashRideRecord({
        crashReports: [{
            crashType: 'waitForExpectedPlayers', myPosition: '1',
            reporter: { username: '原房主', uid: '100000001', position: '1' },
            enteredPlayers: ['乙', '丁'], notEnteredPlayers: ['丙'],
            expectedPlayerCount: 4, actualPlayerCount: 3, description: '历史详情'
        }]
    }));
    assert.match(html, /报告人: 原房主 \(UID: 100000001, 位置: 1\)/);
    assert.match(html, /已进入: 乙, 丁/);
    assert.match(html, /未进入: 丙/);
    assert.match(html, /预期人数: 4/);
    assert.match(html, /实际人数: 3/);
    assert.match(html, /描述: 历史详情/);
    assert.match(html, /历史记录未保存归责结论/);
    assert.doesNotMatch(html, /最终过错方:/);

    const normalizedHistory = renderCrashRide(crashRideRecord());
    assert.match(normalizedHistory, /报告人: 房主/);
    assert.match(normalizedHistory, /历史记录未保存归责结论/);
    assert.doesNotMatch(normalizedHistory, /最终过错方:/);
});

test('证据不足与仍在收证分别显示状态，已收到的报告仍可查看', () => {
    const unresolved = renderCrashRide(crashRideRecord({
        crashVerdict: { status: 'unresolved', atFaultUids: [], reason: 'insufficient-evidence', decidedAt: 2 }
    }));
    assert.match(unresolved, /证据不足，无法确定过错方/);
    assert.match(unresolved, /炸车报告 \(1条\)/);
    assert.doesNotMatch(unresolved, /最终过错方:|历史记录未保存/);

    const record = crashRideRecord();
    record.status = 'completed';
    record.pendingCrashReports = record.crashReports;
    record.crashReports = [];
    const pending = renderCrashRide(record);
    assert.match(pending, /正在收集炸车报告，等待服务端归责/);
    assert.match(pending, /报告人: 房主/);
    assert.doesNotMatch(pending, /最终过错方:|历史记录未保存/);
});

test('归责结论、UID 人员详情和旧报告内容均转义，未知 UID 保留显示', () => {
    const malicious = '<img src=x onerror="alert(1)">';
    const record = crashRideRecord({
        crashVerdict: { status: 'attributed', atFaultUids: ['100000003', malicious], reason: 'reported-failures', decidedAt: 2 }
    });
    record.riders[2].username = malicious;
    record.crashReports[0].uid = malicious;
    record.crashReports[0].missingUids.push(malicious);
    const html = renderCrashRide(record);
    assert.match(html, /报告人: 未知席位 \(UID: &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;\)/);
    assert.match(html, /最终过错方:<\/strong> &lt;img src=x/);
    assert.match(html, /未进入: &lt;img src=x/);
    assert.match(html, /归责依据:<\/strong> 队员报告入场失败/);
    assert.doesNotMatch(html, /<img/);

    const legacy = renderCrashRide(crashRideRecord({
        crashReports: [{
            crashType: malicious, reporter: { username: malicious, uid: '1', position: '1' },
            enteredPlayers: [malicious], notEnteredPlayers: [malicious], description: malicious
        }]
    }));
    assert.match(legacy, /报告人: &lt;img/);
    assert.match(legacy, /已进入: &lt;img/);
    assert.match(legacy, /未进入: &lt;img/);
    assert.doesNotMatch(legacy, /<img/);
});

test('管理端忽略旧日期回执，收证中单列，共用账户说明不把无责席写成过错方', () => {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    browser.element('ride-record-date').value = '2026-12-23';
    browser.element('ride-filter-room').value = 'all';
    browser.element('ride-filter-status').value = 'collecting';
    const record = crashRideRecord({ status: 'completed', crashReports: [], pendingCrashReports: [{ uid: '100000002' }] });
    socket.receiveMessage({ type: 'ride-records', date: '2026-12-23', data: [record] });
    socket.receiveMessage({ type: 'ride-records', date: '2026-12-22', data: [] });
    assert.match(browser.element('ride-records-container').children[0].innerHTML, /炸车收证中/);
    assert.equal(browser.evaluate('window.rideRecordsData.length'), 1);
    const settled = crashRideRecord({ crashVerdict: { status: 'attributed', atFaultUids: ['100000002'] } });
    settled.riders[2].accountId = settled.riders[1].accountId;
    const html = renderCrashRide(settled);
    assert.match(html, /席位 2、3 共用账号/);
    assert.match(html, /最终过错方:<\/strong> 乙 \(UID: 100000002, 位置: 2\)<\/p>/);
});

function logViewer() {
    const browser = adminBrowser();
    const socket = startAdminSession(browser);
    const el = browser.element;
    const run = browser.evaluate;
    const box = el('log-content-container');
    el('log-date').value = '2026-12-23';
    el('log-event-filter').value = 'all';
    const request = () => socket.outbound.at(-1).message;
    const respond = (msg, text, fields = {}, encoding) => socket.receiveMessage({
        type: 'log-file-content', fileName: msg.fileName, content: text, encoding,
        page: { id: msg.page.id, lines: 1, snapshot: 7000, nextBefore: null, nextAfter: null, hitBase: 0, total: 0, ...fields }
    });
    run('loadLogFilesByDate()');
    return { socket, el, run, box, request, respond };
}

test('管理日志接近顶部预取一次，前插时锚定阅读位置，全部加载遵循字节游标和原筛选', () => {
    const { el, run, box, request, respond, socket } = logViewer();
    const latest = request();
    assert.equal(latest.type, 'get-log-file-content');
    assert.equal(latest.page.before, null);
    assert.equal(latest.page.bulk, false);
    assert.equal(latest.page.gzip, true);
    respond(latest, '最新', { nextBefore: 6000 });
    const root = box.children[0];
    const original = root.children[0];
    original.getBoundingClientRect = () => ({ top: root.children.indexOf(original) * 3300 - box.scrollTop });
    box.clientHeight = 500;
    box.scrollTop = 502;
    const count = socket.outbound.length;
    run('continueLogLoading()');
    assert.equal(socket.outbound.length, count);
    box.scrollTop = 485;
    run('continueLogLoading(); continueLogLoading()');
    assert.equal(socket.outbound.length, count + 1);
    assert.equal(request().page.before, 6000);
    assert.equal(request().page.snapshot, 7000);
    box.scrollTop = 150;
    respond(request(), '中间', { nextBefore: 3000 });
    assert.equal(box.scrollTop, 3450);
    assert.deepEqual(root.children.map(n => n.textContent), ['中间', '最新']);
    run('loadAllLogs()');
    assert.equal(request().page.bulk, true);
    assert.equal(request().page.before, 3000);
    respond(request(), '较早', { nextBefore: 120 });
    assert.equal(request().page.before, 120);
    respond(request(), '最早');
    assert.deepEqual(root.children.map(n => n.textContent), ['最早', '较早', '中间', '最新']);
    assert.equal(el('log-load-all').disabled, true);
    assert.match(el('log-page-info').textContent, /4 行.*已全部加载/);
    run('downloadLog()');
    assert.equal(request().type, 'download-log-file');
});

test('全文查找按全日命中数定位，同一行多处命中，跨段跳转和仅命中行往返保留原文位置', () => {
    const { el, run, box, request, respond, socket } = logViewer();
    const first = request();
    el('log-search-input').value = '<b>';
    el('log-event-filter').value = 'POINTS';
    run('searchLog()');
    const query = request();
    assert.equal(query.page.match, 1);
    assert.equal(query.page.event, 'POINTS');
    assert.equal(query.page.searchMode, 'context');
    respond(first, '过期结果');
    assert.equal(box.children[0].children.length, 0);
    respond(query, '[11:22:34] [POINTS] 积分 <b> <b> <img>', { total: 1082, nextAfter: 1200 });
    const html = box.children[0].children[0].innerHTML;
    assert.match(html, /&lt;b&gt;/);
    assert.doesNotMatch(html, /<img>|<b>/);
    const counter = el('search-result');
    assert.match(counter.textContent, /第 1 处.*共 1082 处/);
    const count = socket.outbound.length;
    run('searchLog(1)');
    assert.equal(socket.outbound.length, count);
    assert.match(counter.textContent, /第 2 处/);
    run('searchLog(1)');
    assert.equal(request().page.match, 3);
    assert.equal(request().page.snapshot, 7000);
    respond(request(), '第三处 <b>', { total: 1082, hitBase: 2 });
    assert.match(counter.textContent, /第 3 处/);
    el('log-matches-only').checked = true;
    run('changeLogMatchMode()');
    assert.equal(request().page.searchMode, 'matches');
    respond(request(), '仅命中 <b>', { total: 1082, hitBase: 2 });
    const root = box.children[0];
    box.scrollTop = 612;
    run('selectLogHit({target:{ closest: () => ({ dataset: { hit:"3" } }) }})');
    assert.equal(request().page.searchMode, 'context');
    respond(request(), '原文前后 <b>', { total: 1082, hitBase: 2 });
    assert.equal(el('log-return').hidden, false);
    run('returnToLogResults()');
    assert.equal(box.scrollTop, 612);
    assert.equal(box.children[0], root);
    assert.equal(el('log-matches-only').checked, true);
    run('searchLog(-1)');
    assert.equal(request().page.match, 2);
    respond(request(), '<b>\n<b>', { total: 1082, lines: 2 });
    run('searchLog(-1);searchLog(-1)');
    assert.equal(request().page.match, 1082);
});

test('日志查询失败保留已读内容，切换日期或登出丢弃旧响应，空结果有明确提示', () => {
    const { el, run, box, request, respond, socket } = logViewer();
    respond(request(), '最新', { nextBefore: 3000 });
    run('loadAllLogs()');
    respond(request(), '', { error: '日志文件已变更，请刷新' });
    assert.equal(box.children[0].children[0].textContent, '最新');
    assert.match(el('log-page-info').textContent, /请刷新/);
    el('log-search-input').value = '缺失';
    run('searchLog()');
    const stale = request();
    el('log-date').value = '2026-12-24';
    run('loadLogFilesByDate()');
    assert.equal(request().page.keyword, '缺失');
    assert.equal(request().page.snapshot, null);
    respond(stale, '旧文件');
    assert.equal(box.children[0].children.length, 0);
    respond(request(), '', { lines: 0 });
    assert.match(el('search-result').textContent, /共 0 处/);
    assert.equal(el('log-next').disabled, true);
    run('loadLogFilesByDate()');
    const old = request();
    socket.receiveDisconnect();
    respond(old, '旧账号');
    assert.equal(box.children.length, 0);
    assert.equal(el('log-search-input').value, '');
});

test('压缩日志异步解压期间重查，迟到结果不能覆盖新页面', async () => {
    const { el, run, box, request, respond } = logViewer();
    const compressed = require('node:zlib').gzipSync('第一轮');
    respond(request(), compressed, {}, 'gzip');
    el('log-search-input').value = '最新';
    run('searchLog()');
    respond(request(), require('node:zlib').gzipSync('最新结果'), { total: 1 }, 'gzip');
    for (let i = 0; i < 100 && run('logView.loading'); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.match(box.children[0].children[0].innerHTML, /最新/);
    assert.match(el('search-result').textContent, /共 1 处/);
});

test('搜索框回车或失焦立即查找，修改关键词时保留原计数，紧接点击查找不会跳过首个匹配', () => {
    const { run, el, request, respond, socket } = logViewer();
    run('setupLogViewer()');
    const input = el('log-search-input');
    const status = el('search-result');
    input.value = '甲';
    input.events.keydown({ key: 'Enter', isComposing: true });
    assert.equal(request().page.keyword, '');
    input.events.keydown({ key: 'Enter' });
    assert.equal(request().page.keyword, '甲');
    respond(request(), '甲甲甲', { total: 3 });
    input.value = '乙';
    input.events.input();
    assert.match(status.textContent, /共 3 处/);
    input.events.blur();
    assert.equal(request().page.keyword, '乙');
    assert.match(status.textContent, /共 3 处/);
    const count = socket.outbound.length;
    run('searchLog(0)');
    respond(request(), '乙乙', { total: 2 });
    run('searchLog(0)');
    assert.match(status.textContent, /第 1 处.*共 2 处/);
    assert.equal(socket.outbound.length, count);
    input.events.keydown({ key: 'Enter' });
    assert.match(status.textContent, /第 2 处/);
    input.events.keydown({ key: 'Enter', shiftKey: true });
    assert.match(status.textContent, /第 1 处/);
});

test('管理员日志下载解压期间重连，旧会话完成时不再弹出下载', async () => {
    const view = adminBrowser();
    const socket = startAdminSession(view);
    view.evaluate('let finishDownload, downloads=0; decodeLogContent=()=>new Promise(resolve=>finishDownload=resolve); downloadFile=()=>downloads++');
    socket.receiveMessage({ type: 'log-file-download', fileName: '2026-12-23.log', encoding: 'gzip' });
    socket.receiveDisconnect();
    socket.receiveConnect('second');
    checkChallenge(socket, 'second', 'second-key');
    authorize(socket);
    view.evaluate('finishDownload("旧内容")');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.evaluate('downloads'), 0);
});

test('大范围命中只在视口附近绘制高亮，离开后回收，跳到未绘制的命中不再发网络请求', () => {
  const { el, run, request, respond, socket } = logViewer();
  run('let observer; globalThis.IntersectionObserver = class {constructor(cb) {observer=this;this.cb=cb;this.observed=[]} observe(node){this.observed.push(node)} disconnect(){this.observed=[]} }');
  el('log-search-input').value = '甲';
  run('searchLog()');
  const lines = Array.from({ length: 400 }, () => '甲'.repeat(20) + '<不可执行>');
  respond(request(), lines.join('\n'), { total:8000, lines:400, hitBase:0 });
  const received = socket.outbound.length;
  assert.equal(run('logView.current'), 1);
  assert.ok(run('logView.marks.size') <= 1024);
  assert.ok(run('observer.observed.length') >= 5);
  run('logView.root.contains = node => observer.observed.includes(node); observer.cb([{ target:observer.observed[0], isIntersecting:false }])');
  assert.equal(run('logView.marks.size'), 0);
  run('searchLog(-1)');
  assert.equal(run('logView.current'), 8000);
  run('searchLog(1)');
  assert.equal(run('logView.current'), 1);
  assert.equal(socket.outbound.length, received);
  assert.match(run("logView.blocks[0].node.innerHTML"), /&lt;不可执行&gt;/);
  run('resetLogView()');
  assert.equal(run('observer.observed.length'), 0);
});

test('单行超密集匹配时也能从首处循环到末处，并显示准确的全日序号', () => {
  const { el, run, request, respond, socket } = logViewer();
  el('log-search-input').value = '1';
  run('searchLog()');
  respond(request(), '1'.repeat(25000), { total:25000 });
  const count = socket.outbound.length;
  assert.equal(run('logView.marks.size'), 1024);
  run('searchLog(-1)');
  assert.equal(run('logView.current'), 25000);
  assert.match(el('search-result').textContent, /第 25000 处.*共 25000 处/);
  assert.equal(run('logView.marks.size'), 1024);
  run('searchLog(1)');
  assert.equal(run('logView.current'), 1);
  assert.equal(socket.outbound.length, count);
});

test('房间仅改名保留原收到的发车模式与人数，含单人和已有特殊人数',()=>{
    const browser=adminBrowser(),socket=startAdminSession(browser);
    const input=id=>browser.element(id);
    for (const [mode,count] of [['points',4],['vip',3],['random',1],['none',8]]) {
        input('admin-room-select').value='房间甲';
        browser.evaluate('loadRoomUsers()');
        socket.receiveMessage({type:'room-users',roomProperties:{name:'房间甲',mode,count},users:[]});
        browser.evaluate('openEditRoomModal()');
        assert.equal(input('edit-room-modal').style.display,'flex');
        assert.equal(input('edit-room-mode').value,mode);
        assert.equal(input('edit-room-count').value,String(count));
        input('edit-room-name').value='房间乙';
        browser.evaluate('saveRoomProperties()');
        const message=socket.outbound.findLast(item=>item.message.type==='edit-room-properties').message;
        assert.deepEqual(message,{type:'edit-room-properties',roomName:'房间甲',newRoomName:'房间乙',roomMode:mode,roomCount:String(count)});
    }
});

test('属性未到、切房、收到旧房回执、其他管理员变更或重新登录时不能提交旧房间表单',()=>{
    const browser=adminBrowser(),socket=startAdminSession(browser);
    const select=browser.element('admin-room-select'),modal=browser.element('edit-room-modal');
    const show=name=>{select.value=name;browser.evaluate('loadRoomUsers()');};
    const reply=(name,count=4)=>socket.receiveMessage({type:'room-users',roomProperties:{name,mode:'points',count},users:[]});
    show('甲');
    browser.evaluate('openEditRoomModal()');
    assert.notEqual(modal.style.display,'flex');
    reply('甲');
    browser.evaluate('openEditRoomModal()');
    show('乙');
    reply('甲');
    browser.evaluate('saveRoomProperties();openEditRoomModal()');
    assert.notEqual(modal.style.display,'flex');
    reply('乙');
    browser.evaluate('openEditRoomModal()');
    reply('乙',3);
    browser.evaluate('saveRoomProperties()');
    assert.ok(!socket.outbound.some(item=>item.message.type==='edit-room-properties'));
    browser.evaluate('logout()');
    select.value='乙';
    browser.evaluate('openEditRoomModal()');
    assert.notEqual(modal.style.display,'flex');
});

test('管理端盗罐房间提示缺位，匹配齐全或切回团购即移除',()=>{
    const view=adminBrowser(),socket=startAdminSession(view);
    for(const [type,missingRole,label] of [['jar','host','缺地主'],['jar','member','缺队员'],['jar',undefined,''],['group','host','']]) {
        socket.receiveMessage({type:'rooms-status',data:{房间:{type,missingRole,mode:'random',count:4,users:[]}}});
        const html=view.element('rooms-container').children[0].children[0].children[1].innerHTML;
        assert.equal(html.match(/缺地主|缺队员/)?.[0]||'',label);
    }
});

test('只有盗罐房卡和房间管理显示强制发车，确认后提交一次，切换房间或断线后旧确认失效',()=>{
    const view=adminBrowser(), socket=startAdminSession(view), field=view.element;
    const packets=()=>socket.outbound.map(r=>r.message).filter(p=>p.type==='force-jar-ride');
    const name='北方';
    const show=type=>{
        socket.receiveMessage({type:'rooms-status',data:{[name]:{type,missingRole:'member',mode:'random',count:4,users:[]}}});
        return field('rooms-container').children[0].children[0].children[1].children;
    };
    assert.equal(show('group').length,0);
    const [button]=show('jar');
    assert.equal(button.textContent,'强制发车');
    button.onclick();
    assert.equal(field('custom-modal').style.display,'flex');
    assert.match(field('modal-message').textContent,/北方.*只有地主.*不计分.*不能再当地主/);
    view.evaluate('closeCustomModal(false)');
    assert.equal(packets().length,0);
    button.onclick();
    view.evaluate('closeCustomModal(true)');
    button.onclick();
    view.evaluate('closeCustomModal(true)');
    assert.deepEqual(packets(),[{type:'force-jar-ride',confirmed:true,roomName:name}]);
    socket.receiveMessage({type:'error',requestType:'force-jar-ride',message:'暂无可发车的地主'});
    assert.match(field('modal-message').textContent,/地主/);
    view.evaluate('closeCustomModal(true)');
    const select=(room,type)=>{
        field('admin-room-select').value=room;
        view.evaluate('loadRoomUsers()');
        assert.equal(field('force-jar-room').hidden,true);
        socket.receiveMessage({type:'room-users',roomProperties:{name:room,mode:'random',type,count:4},users:[]});
    };
    select(name,'jar');
    assert.equal(field('force-jar-room').hidden,false);
    view.evaluate('confirmForceJarRide()');
    select('其他','group');
    view.evaluate('closeCustomModal(true);confirmForceJarRide();closeCustomModal(true)');
    assert.equal(field('force-jar-room').hidden,true);
    assert.equal(packets().length,1);
    select(name,'jar');
    view.evaluate('confirmForceJarRide();closeCustomModal(true)');
    assert.equal(packets().length,2);
    socket.receiveMessage({type:'jar-ride-forced',roomName:name,count:2,rideId:'车1'});
    assert.match(field('modal-message').textContent,/北方.*2 人准备.*车1/);
    button.onclick();
    view.evaluate("logout();closeCustomModal(true)");
    assert.equal(packets().length,2);
});

test('管理端盗罐锁定四人顺序发车，切回团购可修改模式和人数',()=>{
    const view=adminBrowser(), socket=startAdminSession(view), field=view.element;
    field('new-room-mode').options=[{value:'none'},{value:'random'},{value:'points'}];
    field('new-room-type').value='jar';
    field('new-room-mode').value='none';
    field('new-room-name').value='北方';
    field('new-room-count').value='2';
    view.evaluate("setRoomType('new')");
    assert.equal(field('new-room-count').disabled,true);
    assert.equal(field('new-room-count').value,'4');
    assert.equal(field('new-room-mode').value,'random');
    assert.equal(field('new-room-mode').disabled,true);
    field('new-room-mode').value='points';
    view.evaluate('createRoom()');
    assert.deepEqual(socket.outbound.findLast(r=>r.message.type==='create-room').message,
        {type:'create-room',roomType:'jar',roomName:'北方',roomMode:'random',roomCount:'4'});
    assert.equal(field('new-room-count').disabled,false);
    assert.equal(field('new-room-mode').disabled,false);
    field('admin-room-select').value='北方';
    view.evaluate('loadRoomUsers()');
    socket.receiveMessage({type:'room-users',roomProperties:{name:'北方',mode:'vip',type:'jar',count:4},users:[]});
    view.evaluate('openEditRoomModal()');
    assert.equal(field('edit-room-type').value,'jar');
    assert.equal(field('edit-room-count').disabled,true);
    assert.equal(field('edit-room-mode').value,'random');
    assert.equal(field('edit-room-mode').disabled,true);
    field('edit-room-type').value='group';
    view.evaluate("setRoomType('edit')");
    assert.equal(field('edit-room-count').disabled,false);
    assert.equal(field('edit-room-mode').disabled,false);
    field('edit-room-mode').value='vip';
    field('edit-room-count').value='3';
    view.evaluate('saveRoomProperties()');
    assert.deepEqual(socket.outbound.findLast(r=>r.message.type==='edit-room-properties').message,
        {type:'edit-room-properties',roomName:'北方',newRoomName:'北方',roomType:'group',roomMode:'vip',roomCount:'3'});
});

test('管理端盗罐强制单人车显示真实席数和不计次，空席不报缺席',()=>{
    const view=adminBrowser();
    const html=view.evaluate("renderJarRecord({riders:[{uid:'1'}],jar:{forcedSeats:1,phase:'ended',settlement:'solo'}})");
    assert.match(html,/强制发车 1 人.*单人不计分、不计次/);
    assert.doesNotMatch(html,/2 号席|未收到入场报告/);
});

test('管理端盗罐按实列出游戏位置、地主复核、放行、迟报和按账号扣补',()=>{
    const r=crashRideRecord({jar:{phase:'cancelled',settlement:'crashed',day:'2027-01-02',hostOnly:true,
        entered:{100000002:{player:4}},missing:['100000003'],reports:[],left:[],stages:[]},
        crashVerdict:{status:'attributed',atFaultUids:['100000003'],reason:'verified-missing'},
        jarPoints:[{accountId:'账号2',kind:'penalty',before:20,after:14}]});
    r.riders[2].accountId='账号2';
    const html=renderCrashRide(r);
    assert.match(html,/地主不跟跑/);
    assert.match(html,/2 号席 · 已报入场 4P · 地主确认入场/);
    assert.match(html,/3 号席 · 地主确认缺席/);
    assert.match(html,/4 号席 · 地主确认入场/);
    assert.match(html,/账号 账号2 · 炸车扣分 20 → 14/);
    assert.equal(html.match(/20 → 14/g).length,1);
    const guests=r.riders.slice(1).map(s=>s.uid);
    const paid=renderCrashRide({...r,status:'completed',crashReports:[],crashVerdict:null,
        jarPoints:[{uid:guests[0],before:20,after:19}],
        jar:{phase:'ended',settlement:'paid',day:'2027-01-02',hostOnly:true,handoff:'closed',
            proof:{uid:guests[0],stage:1,item:'游医的药壶'},lateProof:{uid:guests[1],stage:2,item:'<迟到>'},
            detection:{[guests[1]]:'unavailable'},unconfirmed:[guests[2]],stages:[
                {expected:guests,ready:[guests[0]],done:[guests[0]],release:[guests[0]],missed:guests.slice(1),skipped:[guests[1]]},
                {expected:guests,ready:guests,done:guests,release:guests,missed:[],skipped:[]}
            ]}});
    assert.match(paid,/第 2 段 · 2 号席、3 号席、4 号席 全部完成/);
    for (const term of ['有效车已结算','地主接管 · 已接管','积分 20 → 19','首次获得 · 2 号席 · 第 1 段 · 游医的药壶',
        '逾期未计 · 3 号席 · 第 2 段 · &lt;迟到&gt;','跳过 3 号席','未到 4 号席','放行 2 号席','检测不可用','未确认离场 · 4 号席']) assert.ok(paid.includes(term),term);
});
