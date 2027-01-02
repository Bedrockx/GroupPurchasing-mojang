const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const html = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
const renderer = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function desktop(storage = new Map(), owner = '甲') {
    let now = Date.now();
    const sent = [];
    const logs = [];
    const files = new Set();
    const elements = new Map();
    const api = {
        consumeCommand: async (_file, id) => files.delete(id),
        onUpdateProgress: () => () => {},
        installUpdate: async () => { throw new Error('模拟失败'); }
    };
    const context = vm.createContext({
        window: { addEventListener() {}, electronAPI: api },
        document: { createElement() {
            return {
                children: [], innerHTML: '',
                append(...items) { this.children.push(...items); },
                set textContent(value) {
                    this.innerHTML = String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
                },
                get textContent() {
                    return this.innerHTML.replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
                }
            };
        }, getElementById(id) {
            if (!elements.has(id)) elements.set(id, { classList: { contains: () => false, toggle() {} }, setAttribute() {}, style: {}, textContent: '',
                children: [], appendChild(node) { this.children.push(node); },
                set innerHTML(value) { this.children.length = 0; this.html = value; }, get innerHTML() { return this.html; } });
            return elements.get(id);
        } },
        localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
        crypto: { randomUUID }, Date: class extends Date { static now() { return now; } },
        setTimeout: () => 1, clearTimeout() {}, sent, logs, owner
    });
    const run = code => vm.runInContext(code, context);
    run(renderer);
    run(`
        addLog = (msg, type) => logs.push({ msg, type });
        bindCommandAccount(owner);
        retryQueue = readReportQueue();
        currentRideIdentifier = '车一';
        supportsReportAck = true;
        isLoggedIn = false;
        socket = {connected:false, emit: (_name, message) => sent.push(message)};
    `);
    function snapshot(id) {
        const content = {
            'mojiang-command': true, command: 'report-gain', params: { reportId: id, rideIdentifier: '车一', gameAccount: '游戏名', expGain: 1 },
            'command*': 'online', 'params*': { username: '游戏名', uid: '123456789', room: '测试房间' }
        };
        files.add(id);
        context.snapshot = { id, content: JSON.stringify(content), modified: now };
    }
    return { run, sent, api, logs, snapshot, advance(ms) { now += ms; },
        consume: () => run("consumeFileCommand('command.json', snapshot)"),
        reconnect: () => run('isLoggedIn = true; socket.connected = true; processRetryQueue()') };
}

function frozenDesktop() {
    const d = desktop();
    d.api.confirmSelfUnfreeze = async () => '已确认';
    d.api.endUnfreezeLogs = () => {};
    d.run(`
        isLoggedIn = socket.connected = true;
        socket.timeout = () => socket;
        socket.emitWithAck = async (name, data) => {
            sent.push(data);
            return {ok:true, id:'申请一', upload:true};
        };
        const offer = { id:'冻结一', available:true, rides:[{createdAt:1}, {createdAt:2}] };
        const notice = document.getElementById('unfreeze-notice');
        const applyButton = document.getElementById('self-unfreeze-btn');
        updateAccountInfo({account:owner, frozen:true, selfUnfreeze:offer});
    `);
    return d;
}

test('桌面自助解冻只接受手动确认，取消不申请，切号或人工冻结使原确认失效', async () => {
    const d = frozenDesktop();
    let prompts = 0;
    d.api.confirmSelfUnfreeze = async () => { prompts++; return null; };
    await d.run('requestSelfUnfreeze({isTrusted:false})');
    assert.equal(prompts, 0);
    assert.equal(d.run('applyButton.hidden'), false);
    await d.run('requestSelfUnfreeze({isTrusted:true})');
    assert.equal(prompts, 1);
    assert.equal(d.run('applyButton.disabled'), false);
    for (const change of ["updateAccountInfo({account:owner,frozen:true})", "bindCommandAccount('乙')"]) {
        const confirm = deferred();
        d.api.confirmSelfUnfreeze = () => confirm.promise;
        d.run('updateAccountInfo({account:owner, frozen:true, selfUnfreeze:offer})');
        const pending = d.run('requestSelfUnfreeze({isTrusted:true})');
        assert.ok(d.run('applyButton.disabled'));
        d.run(change);
        confirm.resolve('原申请');
        await pending;
        assert.ok(d.run('applyButton.hidden'));
        assert.equal(d.sent.length, 0);
    }
});

test('桌面自助解冻本周额度已用仅提示北京时间，跨周刷新与断线清理', async () => {
    const d = frozenDesktop();
    d.run(`
        const resetAt = Date.parse('2026-12-28T04:00:00+08:00');
        let automatic;
        setTimeout = (fn, delay) => (automatic = {fn, delay});
        refreshAccountInfo = () => sent.push('刷新');
        updateAccountInfo({account:owner,frozen:true,selfUnfreeze:{...offer, available:false, resetAt, now:resetAt-10000}});
    `);
    assert.equal(d.run('applyButton.hidden'), true);
    assert.match(d.run('notice.textContent'), /2026-12-28 04:00（北京时间）/);
    assert.equal(d.run('automatic.delay'), 10250);
    await d.run('requestSelfUnfreeze({isTrusted:true})');
    d.run('automatic.fn(); resetSelfUnfreeze(); isLoggedIn=false; automatic.fn()');
    assert.deepEqual(d.sent, ['刷新']);
    assert.equal(d.run('notice.textContent'), '');
});

test('桌面自助解冻后日志读取失败不撤销放行，期间再次冻结保留新状态', async () => {
    for (const refrozen of [false, true]) {
        const d = frozenDesktop();
        d.api.listUnfreezeLogs = async () => {
            d.run('updateAccountInfo({account:owner, frozen:false})');
            if (refrozen) d.run('updateAccountInfo({account:owner, frozen:true})');
            throw new Error('本地日志不可读');
        };
        await d.run('requestSelfUnfreeze({isTrusted:true})');
        assert.deepEqual(d.sent.map(m => m.action), ['apply', 'finish']);
        assert.equal(d.sent[1].failed, true);
        assert.equal(d.run("document.getElementById('account-status').textContent"), refrozen ? '已冻结' : '正常');
        assert.match(d.run('notice.textContent'), refrozen ? /联系管理员/ : /已解冻.*仍可正常上线/);
        assert.ok(d.run('applyButton.hidden'));
    }
});

test('桌面自助解冻时首个文件消失，后续文件继续上传', async () => {
    const d = frozenDesktop();
    d.api.listUnfreezeLogs = async () => ({
        files: [{ name: '莫酱', size: 9 }, { name: 'BGI', size: 1 }], incomplete: false
    });
    d.api.readUnfreezeChunk = async (_token, index) => {
        if (!index) throw Error('文件已清理');
        return { chunk: Buffer.from([1]), gzip: false, bytesRead: 1 };
    };
    d.run(`
        socket.emitWithAck = async (name, data) => {
            sent.push(data);
            return {ok:true, id:'申请一', upload:true, offset:1, status:'partial'};
        }
    `);
    await d.run('requestSelfUnfreeze({isTrusted:true})');
    assert.deepEqual(d.sent.map(m => m.action), ['apply', 'skip', 'upload', 'finish']);
    assert.equal(d.sent[2].name, 'BGI');
    assert.match(d.run('notice.textContent'), /已解冻.*部分日志未保存/);
});

test('暂时断线后同账号同车恢复，文件内报告等待回执，上线只执行一次', async () => {
    const d = desktop();
    d.snapshot('one');
    const claims = await Promise.all([d.consume(), d.consume()]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(d.sent.length, 0);
    d.reconnect();
    d.run("handleReportAck({reportId:'one', success:true})");
    await d.consume();
    d.reconnect();
    assert.deepEqual(d.sent.map(m => m.type), ['report-gain', 'user-online'], JSON.stringify(d.logs));
    assert.equal(d.run('readReportQueue().size'), 0);
});

test('永久断线时控制到期释放，收益保留到重新送达', async () => {
    const d = desktop();
    d.snapshot('expired');
    await d.consume();
    d.advance(5 * 60 * 1000);
    d.run('processRetryQueue()');
    assert.equal(d.run('pendingFileControls.size'), 0);
    assert.equal(d.run('readReportQueue().size'), 1);
    d.reconnect();
    assert.deepEqual(d.sent.map(m => m.type), ['report-gain']);
});

test('重连前切换账号，已消费及仍在文件中的旧命令均不归给新账号', async () => {
    const d = desktop();
    d.snapshot('old-account');
    await d.consume();
    d.snapshot('unclaimed');
    d.advance(50);
    d.run("bindCommandAccount('乙'); retryQueue = readReportQueue()");
    await d.consume();
    d.reconnect();
    assert.deepEqual(d.sent, []);
    assert.equal(d.run('readReportQueue().size'), 0);
    d.run("bindCommandAccount('甲'); retryQueue = readReportQueue()");
    d.reconnect();
    assert.deepEqual(d.sent.map(m => m.type), ['report-gain']);
});

test('暂断后已开始另一车，只送达之前的报告', async () => {
    const d = desktop();
    d.snapshot('old-ride');
    await d.consume();
    d.run("preparedRide = {rideId:'车二'}");
    d.reconnect();
    assert.deepEqual(d.sent.map(m => m.type), ['report-gain']);
});

test('团购更新失败、取消返回相应结果，成功才记录完成', async () => {
    const d = desktop();
    d.run('groupFolders = () => ["测试目录"]; closeVersionCheckModal = () => {}; showUpdateUI = () => {}');
    assert.equal((await d.run('downloadGroupUpdate()')).success, false);
    assert.equal((await d.run("installUpdate('groupPurchasing', {startup:true})")).success, false);
    let rejectInstall;
    d.api.installUpdate = () => new Promise((_resolve, reject) => { rejectInstall = reject; });
    d.api.cancelUpdate = () => rejectInstall(new Error('模拟取消'));
    const cancelled = d.run('downloadGroupUpdate()');
    d.run('currentDownloadController.abort()');
    assert.equal((await cancelled).cancelled, true);
    assert.equal(d.logs.filter(row => row.type === 'success').length, 0);
    d.api.installUpdate = async () => {};
    assert.equal((await d.run('downloadGroupUpdate()')).success, true);
    assert.equal(d.logs.filter(row => row.type === 'success').length, 1);
});


test('两条控制指令之间断线，恢复时只补发剩下的一条', async () => {
    const d = desktop();
    d.snapshot('between');
    d.run(`
        const batch = JSON.parse(snapshot.content);
        batch['command**'] = 'send-message';
        batch['params**'] = { content: '完成' };
        snapshot.content = JSON.stringify(batch);
    `);
    await d.consume();
    d.reconnect();
    d.run("handleReportAck({reportId:'between', success:true}); socket.connected=false");
    d.advance(500);
    d.run('drainFileControls()');
    assert.deepEqual(d.sent.map(m => m.type), ['report-gain', 'user-online']);
    d.reconnect();
    d.reconnect();
    assert.deepEqual(d.sent.map(m => m.type), ['report-gain', 'user-online', 'custom-message']);
});

test('启动团购更新失败仍进入主界面，并保留失败结果', async () => {
    const d = desktop();
    d.run(`
        isLoggedIn = socket.connected = true;
        startupGroupUpdateAllowed = true;
        checkLocalGroupVersion = async () => '2.7.0';
        groupFolders = () => ['测试目录'];
        showMainApp = () => logs.push({msg:'主界面'});
        setTimeout = fn => { fn(); return 1; };
    `);
    await d.run("handleVersionInfo({data:{version:VERSION, groupPurchasingVersion:'2.8.0'}})");
    assert.equal(d.logs.some(row => row.msg.includes('更新失败：模拟失败')), true);
    assert.equal(d.logs.some(row => row.msg.includes('自动更新完成')), false);
    assert.equal(d.logs.some(row => row.msg === '主界面'), true);
});

function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

for (const transition of ['注销', '切号']) {
    test(transition + '后才返回的旧配置不会重新填入凭据或调度自动登录', async () => {
        const d = desktop();
        let reply;
        d.api.readFile = (_path, callback) => { reply = callback; };
        d.run(`
            const scheduled = [];
            setTimeout = fn => scheduled.push(fn);
            config = { dragonName:'当前设置' };
            document.getElementById('login-account').value = '乙';
            document.getElementById('login-password').value = '';
        `);
        const loading = d.run('loadConfig()');
        if (transition === '注销') {
            d.run("socket = null; document.getElementById('main-container').classList.add = () => {}; document.getElementById('login-container').classList.remove = () => {}; logout()");
        } else {
            d.run("bindCommandAccount('乙')");
        }
        reply(null, JSON.stringify({ autoLogin:{account:'甲', password:'旧凭据'}, dragonName:'迟到的设置' }));
        await loading;
        assert.equal(d.run("document.getElementById('login-account').value"), transition === '注销' ? '' : '乙');
        assert.equal(d.run("document.getElementById('login-password').value"), '');
        assert.equal(d.run("config.dragonName"), '当前设置');
        assert.equal(d.run('scheduled.length'), 0);
    });
}

function rideDesktop() {
    const d = desktop();
    const files = new Map();
    d.run(`
        socket.connected = isLoggedIn = true;
        getBgiFolderPath = () => '测试BGI';
        schedules = [{ trigger:{ type:'trigger-ride', config:{ uid:'1', username:'甲' }},
            action:{ type:'start-online-dragon', config:{ jsFolder:'同一目录', configName:'联机' } } }];
        const prepare = rideId => handleRideMessage1({ rideId, seatUid:'1',
            rideInfo:{ host:{ uid:'1', username:'甲' }, members:[], room:'测试房间' } });
    `);
    d.api.writeFile = (name, data, done) => { files.set(name, JSON.parse(data).onlineInfo.rideIdentifier); done(); };
    d.api.listImageMetadata = async () => ({ success:true, files:[] });
    return { d, files };
}

test('上线检查和发车就绪逐项说明调度错误，桌面与服务端只交换原因码', async () => {
  const server = fs.readFileSync(path.join(__dirname,'../server/server.js'),'utf8');
  const dict = server.match(/const RIDE_PROBLEMS = Object\.freeze\((\{[^]*?\})\);/)[1];
  assert.deepEqual(JSON.parse(desktop().run('JSON.stringify(RIDE_PROBLEMS)')), JSON.parse(vm.runInNewContext('JSON.stringify(' + dict + ')')));
  const cases = [
    ['schedules=[]','NO_RIDE'],
    ["schedules[0].trigger.config.uid='2'",'UID_MISMATCH'],
    ["schedules[0].trigger.config.username='乙'",'NAME_MISMATCH'],
    ["schedules[0].action.type='start-dragon'",'BAD_ACTION'],
    ["schedules[0].action.config.configName='  '",'NO_DRAGON'],
    ["schedules[0].action.config.jsFolder='未选择文件夹'",'NO_SCRIPT'],
    ["getBgiFolderPath=()=>''",'NO_BGI'],
    ["schedules[0].action.config.jsFolder='D:/旧目录/User/JsScript/团购'",'DIR_MISMATCH']
  ];
  for (const [change, code] of cases) {
    const {d,files} = rideDesktop();
    d.api.checkRideSetup = () => assert.fail('本地配置不符时不应访问磁盘');
    d.run(change);
    let result;
    await d.run('checkBeforeOnline')({username:'甲',uid:'1'},msg => result=msg);
    assert.deepEqual({...result}, {ok:false,reasonCode:code});
    await d.run("prepare('测试车')");
    const reply = d.sent.at(-1);
    assert.equal(reply.ready,false);
    assert.equal(reply.reasonCode,code);
    assert.ok(!JSON.stringify(reply).includes('D:/'));
    assert.ok(d.logs.some(row => row.msg.includes('已回复未就绪，原因：')));
    assert.equal(d.run("document.getElementById('ride-problem').hidden"),false);
    assert.equal(files.size,0);
  }
});

test('入队后重新检查本地文件，未就绪和启动失败不上传本地错误文本', async () => {
  for (const reason of ['BGI_MISSING','SCRIPT_MISSING','DRAGON_MISSING','DRAGON_INVALID','CHECK_FAILED']) {
    const {d,files} = rideDesktop();
    d.api.checkRideSetup = async () => '';
    let result;
    await d.run('checkBeforeOnline')({username:'甲',uid:'1'},msg => result=msg);
    assert.deepEqual({...result},{ok:true});
    d.api.checkRideSetup = async () => {
      if (reason === 'CHECK_FAILED') throw new Error('本机私有详细路径');
      return reason;
    };
    await d.run("prepare('测试车')");
    assert.equal(d.sent.at(-1).reasonCode,reason);
    assert.equal(files.size,0);
    assert.equal(d.run('preparedRide'),null);
    assert.ok(!JSON.stringify(d.sent).includes('本机私有详细路径'));
  }
  const {d,rideStart} = rideLaunchDesktop();
  await d.run("prepare('启动车')");
  const launch = d.run("depart('启动车')");
  await new Promise(setImmediate);
  rideStart.reject(new Error('本机私有详细路径'));
  await launch;
  assert.equal(d.sent.at(-1).reasonCode,'DRAGON_START');
  assert.ok(!JSON.stringify(d.sent).includes('本机私有详细路径'));
  assert.ok(d.logs.some(row => row.msg.includes('本机私有详细路径')));
});

test('配置检查迟到时不能跨账号、跨车或跨调度回复成功', async () => {
  for(const change of ["bindCommandAccount('乙')","socket = {connected:true}",'schedules=[]']) {
    const {d}=rideDesktop();
    const wait=deferred();
    d.api.checkRideSetup=()=>wait.promise;
    let response;
    const sent=d.run('checkBeforeOnline')({username:'甲',uid:'1'},value=>response=value);
    d.run(change);
    wait.resolve('');
    await sent;
    if(change==='schedules=[]') assert.equal(response.reasonCode,'CONFIG_CHANGED');
    else assert.equal(response,undefined);
  }
  const {d,files}=rideDesktop();
  const wait=deferred();
  d.api.checkRideSetup=()=>wait.promise;
  const pending=d.run("prepare('旧')");
  await d.run("handleRideCancel({rideId:'旧'})");
  wait.resolve('');
  await pending;
  assert.equal(d.sent.length,0);
  assert.equal(files.size,0);
});

test('仅发车阶段拒绝本机暂时忙碌，匹配信息写入回报失败时不声明就绪',async () => {
  for(const [change,reason] of [
    ["timerType='protection'",'PROTECTED'],
    ["preparedRide={rideId:'其他'}",'BUSY_RIDE'],
    ["launchRecovery={finished:false}",'BUSY_CLEANUP'],
    ["placeholderBusy=()=>true",'BUSY_PLACEHOLDER'],
    ["window.electronAPI.writeFile=(_path,_content,done)=>done(null,false)",'WRITE_MATCH'],
    ["window.electronAPI.listImageMetadata=async()=>{throw new Error('模拟异常')}",'IMAGES_READ']
  ]) {
    const {d}=rideDesktop();
    d.api.checkRideSetup=async()=>'';
    d.run(change);
    let result;
    await d.run('checkBeforeOnline')({username:'甲',uid:'1'},msg=>result=msg);
    assert.equal(result.ok,true);
    await d.run("prepare('未就绪')");
    assert.equal(d.sent.at(-1).ready,false);
    assert.equal(d.sent.at(-1).reasonCode,reason);
  }
});

function rideLaunchDesktop() {
    const { d } = rideDesktop();
    const operations = [];
    const ordinaryStart = deferred();
    const rideStart = deferred();
    d.api.closeProcess = async name => { operations.push('关闭 ' + name); return true; };
    d.api.startProcess = (name, [command, config], folder) => {
        assert.deepEqual([name, command, folder], ['BetterGI.exe', 'startOneDragon', '测试BGI']);
        operations.push('启动 ' + config);
        return config === '联机等待' ? ordinaryStart.promise : rideStart.promise;
    };
    d.run("const depart = rideId => handleRideMessage2({rideId, seatUid:'1', requireLaunchAck:true})");
    return { d, operations, ordinaryStart, rideStart };
}

for (const closeGame of [false, true]) {
    test('普通一条龙启动期间可就绪，联机接手时' + (closeGame ? '关闭' : '保留') + '原神', async () => {
        const { d, operations, ordinaryStart, rideStart } = rideLaunchDesktop();
        d.run("addDragonTask('联机等待')");
        await new Promise(setImmediate);
        d.run(`document.getElementById('close-genshin-checkbox').checked = ${closeGame}`);
        await d.run("prepare('本车')");
        assert.deepEqual(d.sent.map(m => [m.type, m.ready]), [['ride-ready', true]]);
        const launch = d.run("depart('本车')");
        await new Promise(setImmediate);
        const ordinaryOperations = ['关闭 BetterGI.exe', '启动 联机等待'];
        assert.deepEqual(operations, ordinaryOperations);
        assert.equal(d.sent.length, 1);

        ordinaryStart.resolve(101);
        await new Promise(setImmediate);
        const expected = [...ordinaryOperations, closeGame ? '关闭 both' : '关闭 BetterGI.exe'];
        expected.push('启动 联机');
        assert.deepEqual(operations, expected);
        assert.equal(d.sent.length, 1);
        rideStart.resolve(102);
        await launch;
        assert.deepEqual(d.sent.filter(m => m.type === 'ride-started').map(m => [m.rideId, m.success]),
            [['本车', true]]);
    });
}

test('等普通启动期间取消发车，旧车不会关进程、启动游戏或回报启动结果', async () => {
    const { d, operations, ordinaryStart, rideStart } = rideLaunchDesktop();
    d.run("addDragonTask('联机等待')");
    await new Promise(setImmediate);
    d.run("document.getElementById('close-genshin-checkbox').checked = true");
    await d.run("prepare('旧车')");
    assert.equal(d.sent.at(-1).ready, true);
    const oldLaunch = d.run("depart('旧车')");
    await new Promise(setImmediate);
    d.run("handleRideCancel({rideId:'旧车'})");
    await d.run("prepare('新车')");
    ordinaryStart.resolve(101);
    await oldLaunch;
    assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待']);
    assert.deepEqual(d.sent.map(m => [m.type, m.rideId, m.ready]),
        [['ride-ready', '旧车', true], ['ride-ready', '新车', true]]);
    rideStart.resolve(102);
    await d.run("depart('新车')");
    assert.deepEqual(d.sent.filter(m => m.type === 'ride-started').map(m => [m.rideId, m.success]),
        [['新车', true]]);
});

test('普通等待一条龙启动失败后联机仍按自己的进程结果确认', async () => {
    const { d, operations, ordinaryStart, rideStart } = rideLaunchDesktop();
    d.run("addDragonTask('联机等待')");
    await new Promise(setImmediate);
    await d.run("prepare('本车')");
    const launch = d.run("depart('本车')");
    await new Promise(setImmediate);
    ordinaryStart.reject(new Error('模拟普通启动失败'));
    rideStart.resolve(102);
    await launch;
    assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待', '关闭 BetterGI.exe', '启动 联机']);
    assert.deepEqual(d.sent.map(m => [m.type, m.ready ?? m.success]), [['ride-ready', true], ['ride-started', true]]);
});

test('等待中的发车取消，当前普通启动失败后仍接续原来排队的普通任务', async () => {
    const { d, operations, ordinaryStart, rideStart } = rideLaunchDesktop();
    d.run("addDragonTask('联机等待'); addDragonTask('排队任务')");
    await new Promise(setImmediate);
    await d.run("prepare('旧车')");
    const launch = d.run("depart('旧车')");
    await new Promise(setImmediate);
    d.run("handleRideCancel({rideId:'旧车'})");
    await new Promise(setImmediate);
    assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待']);
    ordinaryStart.reject(new Error('模拟普通启动失败'));
    rideStart.resolve(102);
    await launch;
    await new Promise(setImmediate);
    assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待', '关闭 BetterGI.exe', '启动 排队任务']);
    assert.deepEqual(d.sent.map(m => [m.type, m.rideId, m.ready]), [['ride-ready', '旧车', true]]);
});

for (const cancel of [true, false]) {
    test('普通冷却在预留发车期间到期，' + (cancel ? '取消后恢复排队任务' : '发车成功后清除排队任务'), async () => {
        const { d, operations, ordinaryStart, rideStart } = rideLaunchDesktop();
        d.run(`
            const timers = new Map();
            setTimeout = (fn, ms) => {
                const id = Symbol();
                timers.set(id, { fn, ms });
                return id;
            };
            clearTimeout = id => timers.delete(id);
            const expireTimers = ms => {
                for (const [id, timer] of [...timers]) {
                    if (timer.ms === ms && timers.delete(id)) timer.fn();
                }
            };
            addDragonTask('联机等待');
            addDragonTask('排队任务');
        `);
        await new Promise(setImmediate);
        await d.run("prepare('本车')");
        assert.equal(d.sent.at(-1).ready, true);
        ordinaryStart.resolve(101);
        await new Promise(setImmediate);
        d.advance(30000);
        d.run('expireTimers(30000)');
        await new Promise(setImmediate);
        assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待']);

        rideStart.resolve(102);
        if (cancel) {
            d.run("handleRideCancel({rideId:'本车'})");
            await new Promise(setImmediate);
            assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待', '关闭 BetterGI.exe', '启动 排队任务']);
        } else {
            await d.run("depart('本车')");
            d.advance(120000);
            d.run('expireTimers(120000)');
            await new Promise(setImmediate);
            assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待', '关闭 BetterGI.exe', '启动 联机']);
        }
    });
}

test('已有联机一条龙启动中和启动后的保护期均拒绝另一车就绪', async () => {
    const { d, operations, rideStart } = rideLaunchDesktop();
    d.run("startOnlineDragon('联机')");
    await new Promise(setImmediate);
    await d.run("prepare('启动中来车')");
    rideStart.resolve(102);
    await new Promise(setImmediate);
    await d.run("prepare('保护期来车')");
    assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机']);
    assert.deepEqual(d.sent.map(m => [m.type, m.rideId, m.ready]),
        [['ride-ready', '启动中来车', false], ['ride-ready', '保护期来车', false]]);
});

test('旧车扫描迟到，新车匹配信息已落盘后仍保持新车内容', async () => {
    const { d, files } = rideDesktop();
    const scanning = deferred(), release = deferred();
    d.api.listImageMetadata = async () => {
        scanning.resolve();
        await release.promise;
        return { success:true, files:[] };
    };
    const oldRide = d.run("prepare('旧车')");
    await scanning.promise;
    d.run("handleRideCancel({rideId:'旧车'})");
    d.api.listImageMetadata = async () => ({success:true, files:[]});
    await d.run("prepare('新车')");
    release.resolve();
    await oldRide;
    assert.equal(files.get('同一目录/匹配信息.json'), '新车');
    assert.deepEqual(d.sent.filter(m => m.ready).map(m => m.rideId), ['新车']);
});

test('已经提交的旧车匹配写入必须在新车扫描和落盘之前结束', async () => {
    const { d, files } = rideDesktop();
    const writing = deferred(), release = deferred();
    const write = d.api.writeFile;
    d.api.writeFile = async (name, data, done) => {
        if (JSON.parse(data).onlineInfo.rideIdentifier === '旧车') { writing.resolve(); await release.promise; }
        write(name, data, done);
    };
    const oldRide = d.run("prepare('旧车')");
    await writing.promise;
    d.run("handleRideCancel({rideId:'旧车'})");
    let scanned;
    d.api.listImageMetadata = async () => { scanned = files.get('同一目录/匹配信息.json'); return {success:true, files:[]}; };
    const newRide = d.run("prepare('新车')");
    release.resolve();
    await Promise.all([oldRide, newRide]);
    assert.equal(scanned, '旧车');
    assert.equal(files.get('同一目录/匹配信息.json'), '新车');
});

test('同目录旧车图片写盘期间换车，新车读取落盘结果且旧车余图不再写入', async () => {
    const { d, files } = rideDesktop();
    await d.run("prepare('旧车')");
    const writing = deferred(), release = deferred();
    d.api.saveImageFile = async (name, data) => {
        if (data === '旧图') { writing.resolve(); await release.promise; }
        files.set(name, data);
    };
    const oldImages = d.run(`handleRideImages({rideId:'旧车', images:[
        {fileName:'甲.png',imageData:'旧图'}, {fileName:'乙.png',imageData:'过期图片'}]}); preparedRide.images`);
    await writing.promise;
    d.run("handleRideCancel({rideId:'旧车'})");
    let scanned;
    d.api.listImageMetadata = async () => { scanned = files.get('同一目录/targets/甲.png'); return { success:true, files:[] }; };
    const newRide = d.run("prepare('新车')");
    release.resolve();
    await Promise.all([oldImages, newRide]);
    await d.run("handleRideImages({rideId:'新车',images:[{fileName:'甲.png',imageData:'新图'}]}); preparedRide.images");
    assert.equal(scanned, '旧图');
    assert.equal(files.get('同一目录/targets/甲.png'), '新图');
    assert.equal(files.has('同一目录/targets/乙.png'), false);
});

test('重连时新指令只接管同一房间，断线时未发出的其他排队项保留', () => {
    const d = desktop();
    d.run("reconnectOnlineUsers = ['甲房','乙房'].map(room => ({username:'用户', uid:'123456789', room, notHost:true, memberOnly:false}))");
    d.run("recoverOnlineUsers()");
    assert.equal(d.run('reconnectOnlineUsers.length'), 2);
    d.reconnect();
    d.run("dispatchFileCommand('online', {...reconnectOnlineUsers[0]}, true, 1); recoverOnlineUsers(); recoverOnlineUsers()");
    assert.deepEqual(d.sent.filter(m => m.type === 'user-online').map(m => [m.room, m.memberOnly]),
        [['甲房', false], ['乙房', false]]);
    assert.equal(d.run('reconnectOnlineUsers.length'), 0);
});

test('旧车没有收益或炸车报告，迟到的重新上线和一条龙仍不能作用于新车', async () => {
    const d = desktop();
    d.snapshot('late');
    d.run("snapshot.content = JSON.stringify({'mojiang-command':true, command:'online', params:{rideIdentifier:'车一', username:'乙',uid:'123',room:'房'}, 'command*':'start-dragon','params*':{rideIdentifier:'车一',dragonName:'等待'}}); currentRideIdentifier = '车二'");
    d.reconnect();
    await d.consume();
    assert.deepEqual(d.sent, []);
    assert.equal(d.run('pendingFileControls.size'), 0);
});

test('仅当前账号当前车次的自动上线在冷却到期重投一次，换车、切号和下线撤销待发项', async () => {
    for (const choice of ['保持', '换车', '切号', '下线', '断线后恢复', '过期']) {
        const d = desktop();
        await d.reconnect();
        d.run("const params = { username:'甲号', uid:'100000001', room:'房间', memberOnly:true, notHost:true, rideIdentifier:'车一' };");
        d.run("dispatchFileCommand('online', params, true, 1)");
        assert.equal(d.sent[0].rideIdentifier, '车一');
        assert.equal(d.sent[0].cooldownRetry, false);
        d.run("deferAutoOnline({ accountId:'乙', data:params, retryAfterMs:10000 }); deferAutoOnline({accountId:'甲', data:{...params, rideIdentifier:'车零'}, retryAfterMs:10000})");
        assert.equal(d.run('pendingFileControls.size'), 0);
        d.run("for(let i = 0; i < 2; i++) deferAutoOnline({accountId:'甲', data:params, retryAfterMs:10000})");
        d.advance(9999);
        d.run('drainFileControls()');
        assert.equal(d.sent.length, 1);
        if (choice === '换车') d.run("currentRideIdentifier = '车二'");
        if (choice === '切号') d.run("bindCommandAccount('乙')");
        if (choice === '下线') d.run("goOffline('100000001', '房间')");
        if (choice === '断线后恢复') d.run('socket.connected = false; isLoggedIn = false');
        if (choice === '过期') d.advance(61000);
        d.advance(1);
        d.run('drainFileControls()');
        await d.reconnect();
        d.run('drainFileControls()');
        const retried = choice === '保持' || choice === '断线后恢复';
        assert.equal(d.sent.length, retried ? 2 : 1, choice);
        if (retried) {
            assert.equal(d.sent[1].cooldownRetry, true);
            assert.equal(d.sent[1].memberOnly, true);
        }
        assert.equal(d.run('pendingFileControls.size'), 0);
    }
});

test('保护中的桌面重连保留排队项，保护结束时恢复，无重复上线', async () => {
    const d = desktop();
    await d.reconnect();
    d.run("timerType = 'protection'; reconnectOnlineUsers = [{username:'甲',uid:'100000001',room:'房间',notHost:true}]; recoverOnlineUsers()");
    assert.equal(d.sent.length, 0);
    d.run('timerType = null; recoverOnlineUsers(); recoverOnlineUsers()');
    assert.equal(d.sent.filter(m => m.type === 'user-online').length, 1);
});

test('一键预设使用弹窗目录和通用模板，主进程拒绝未选路径，保存或模板写入失败均不报成功', async () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'client', 'main.js'), 'utf8');
    const permissions = main.slice(main.indexOf('const configPath ='), main.indexOf("ipcMain.on('get-app-path'"));
    const fileIpc = main.slice(main.indexOf("ipcMain.handle('read-file'"), main.indexOf('function commandSnapshot('));
    for (const failure of ['', '未选择', '写入失败', '替换失败']) {
        const root = 'C:\\模拟客户端', bgi = 'D:\\临时目录\\模拟 BGI';
        const files = new Map(), ipc = new Map();
        for (const folder of ['OneDragon', 'ScriptGroup']) {
            const dir = path.join(__dirname, '..', 'client', 'modelUser', folder);
            for (const name of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
                files.set(path.win32.join(root, 'modelUser', folder, name), fs.readFileSync(path.join(dir, name), 'utf8'));
            }
        }
        const ctx = vm.createContext({
            path: path.win32, clientFolder: root, app: { getAppPath: () => root }, crypto: require('node:crypto'),
            ipcMain: { on() {}, handle: (name, handler) => ipc.set(name, handler) },
            fs: {
                existsSync: file => files.has(file), mkdirSync() {},
                readFileSync(file) { if (!files.has(file)) throw Error('找不到模拟文件'); return files.get(file); },
                openSync(file, flag) { assert.equal(flag, 'wx'); assert(!files.has(file)); files.set(file, ''); return file; },
                closeSync() {}, unlinkSync(file) { files.delete(file); },
                renameSync(temp, file) {
                    if (failure === '替换失败' && file.endsWith('config.json')) throw Error('模拟替换失败');
                    files.set(file, files.get(temp));
                    files.delete(temp);
                },
                writeFileSync(file, text) {
                    if (failure === '写入失败' && file.includes('联机等待.json')) {
                        files.set(file, text.slice(0, 17));
                        throw Error('模拟写入失败');
                    }
                    files.set(file, text);
                }
            }, bgi
        });
        vm.runInContext(permissions + fileIpc, ctx);
        if (failure !== '未选择') vm.runInContext('selectedFolders.add(key(bgi))', ctx);
        const old = bgi + '\\User\\OneDragon\\联机等待.json';
        if (failure === '写入失败') files.set(old, '已有模板');
        if (failure === '替换失败') files.set(root + '\\config.json', '已有配置');
        const d = desktop();
        const invoke = (name, args, callback) => {
            try { callback(null, ipc.get(name)(null, args)); } catch (e) { callback(e.message); }
        };
        d.api.getAppPath = () => root;
        d.api.readFile = (file, callback) => invoke('read-file', file, callback);
        d.api.writeFile = (filePath, content, callback) => invoke('write-file', { filePath, content }, callback);
        d.run("updateScheduleList = () => {}; let alerts = [], popups = []; alert = msg => alerts.push(msg)");
        d.run("document.createElement = () => ({style:{}, appendChild(){}}); document.body = {appendChild: node => popups.push(node.id)}");
        d.run("document.getElementById('bgi-folder-path').textContent = '旧目录'");
        for (const [key, value] of Object.entries({ 'modal-bgi-folder': bgi, 'modal-game-name': '队员', 'modal-uid': '100000002',
            'modal-room': '房间', 'modal-dragon': '联机团购', 'connection-name-input': '模拟电脑' })) {
            d.run('document.getElementById(' + JSON.stringify(key) + ').value = ' + JSON.stringify(value));
        }
        await d.run('handlePresetFormSubmit({preventDefault(){}})');
        assert.equal(d.run('popups.length'), failure ? 0 : 1);
        assert.equal(d.run('alerts.length'), failure ? 1 : 0);
        assert.equal([...files.keys()].some(name => name.endsWith('.tmp')), false);
        if (failure === '未选择' || failure === '替换失败') {
            assert.equal(d.run('getBgiFolderPath()'), '旧目录');
            assert.equal(d.run('schedules.length'), 0);
            if (failure === '替换失败') assert.equal(files.get(root + '\\config.json'), '已有配置');
            assert.equal(files.size, failure === '未选择' ? 8 : 9);
            continue;
        }
        assert.equal(d.run('getBgiFolderPath()'), bgi);
        const saved = JSON.parse(files.get(root + '\\config.json'));
        assert.equal(saved.bgiFolder, bgi);
        assert.equal(saved.schedules.length, 4);
        const oldContents = [...files.entries()];
        d.run("document.getElementById('modal-bgi-folder').value = 'D:\\\\新目录'");
        await d.run('handlePresetFormSubmit({preventDefault(){}})');
        assert.match(d.run('alerts.at(-1)'), /同游戏名、同 UID.*手工处理/);
        assert.equal(d.run('getBgiFolderPath()'), bgi);
        assert.equal(d.run('schedules.length'), 4);
        assert.deepEqual([...files.entries()], oldContents);
        assert.equal(files.size, 17);
        if (failure === '写入失败') assert.equal(files.get(old), '已有模板');
        if (failure) assert.match(d.run('alerts[0]'), /联机等待\.json/);
        const group = JSON.parse(files.get(bgi + '\\User\\ScriptGroup\\狗粮批发.json'));
        assert.equal(group.projects.find(p => p.name === 'AAA狗粮批发').jsScriptSettingsObject.autoOnline, '队员-100000002-房间');
        if (!failure) {
            const next = 'D:\\另一个已选择的目录';
            ctx.next = next;
            vm.runInContext('selectedFolders.add(key(next))', ctx);
            d.api.selectFolder = async () => next;
            await d.run('selectBGIFolder()');
            assert.equal(d.run('getBgiFolderPath()'), next);
            assert.equal(vm.runInContext('desktopConfig.bgiFolder', ctx), next);
            assert.equal(JSON.parse(files.get(root + '\\config.json')).schedules[0].action.config.jsFolder,
                bgi + '\\User\\JsScript\\ArtifactsGroupPurchasing');
            const failed = 'D:\\未选目录';
            d.api.selectFolder = async () => failed;
            d.run('showAlertModal = (title, msg) => alerts.push(msg)');
            await d.run('selectBGIFolder()');
            assert.equal(d.run('getBgiFolderPath()'), next);
            assert.equal(d.run('config.bgiFolder'), next);
            assert.equal(vm.runInContext('desktopConfig.bgiFolder', ctx), next);
            assert.match(d.run('alerts.at(-1)'), /目录未更改/);
            const watchPath = next + '\\监听文件.txt';
            ctx.watchPath = watchPath;
            vm.runInContext('selectedFiles.add(key(watchPath))', ctx);
            files.set(watchPath, '执行后追加');
            const consume = ipc.get('consume-keyword');
            assert.equal(consume(null, { file:watchPath, content:'执行', keyword:'执行' }), false);
            assert.equal(files.get(watchPath), '执行后追加');
            assert.equal(consume(null, { file:watchPath, content:'执行后追加', keyword:'执行' }), true);
            assert.equal(files.get(watchPath), '后追加');
        }
    }
});

test('空排队列表可见冷却任务，点击取消后到期不会重试，也不会发送下线命令', async () => {
    const d = desktop();
    await d.reconnect();
    d.run("deferAutoOnline({accountId:'甲', data:{uid:'100000123',username:'测试',room:'房间',rideIdentifier:'车一'},retryAfterMs:9000})");
    const list = d.run("document.getElementById('online-list')");
    assert.equal(list.children.length, 1);
    const [label, action] = list.children[0].children;
    assert.match(label.innerHTML, /<span class="user-text">测试<\/span> \(UID: 100\*\*\*123\).*<span class="user-text">房间<\/span>/);
    assert.match(label.textContent, /冷却中.*重试一次/);
    assert.doesNotMatch(label.textContent, /100000123/);
    assert.equal(action.textContent, '取消自动上线');
    action.onclick();
    assert.equal(list.children.length, 0);
    assert.match(list.innerHTML, /暂无上线用户/);
    d.advance(9100);
    d.run('drainFileControls()');
    assert.equal(d.sent.length, 0);
    assert.equal(d.run('pendingFileControls.size'), 0);
});

test('编辑文件指令时兼容手工调度和旧预设，切回定时触发后仍有有效动作', () => {
    for (const legacy of [false, true]) {
        const d = desktop();
        d.run("schedules = [{id:'one', name:'测试指令', trigger:{type:'file-command',config:{filePath:'模拟目录/command.json'}}}]");
        if (legacy) d.run("schedules[0].action = { type:'file-command', config:{} }");
        d.run(`
            const element = id => document.getElementById(id);
            const action = element('action-type');
            action.options = ['start-dragon','auto-online','start-online-dragon','execute-file'].map(value => ({value}));
            action.closest = () => element('action-section');
            document.querySelector = selector => element(selector.slice(1));
            editSchedule('one', {stopPropagation(){}});
        `);
        assert.equal(d.run("element('schedule-modal').style.display"), 'flex');
        assert.equal(d.run("element('command-file-path').textContent"), '模拟目录/command.json');
        assert.equal(d.run('action.disabled'), true);
        d.run("element('trigger-type').value = 'cron'; updateTriggerForm(); updateActionForm()");
        assert.equal(d.run('action.disabled'), false);
        assert.equal(d.run('action.value'), 'start-dragon');
        assert.equal(d.run("element('start-dragon-config').style.display"), 'block');
        d.run("element('trigger-type').value = 'trigger-ride'; updateTriggerForm()");
        assert.equal(d.run('action.value'), 'start-online-dragon');
    }
});

test('主进程只按当前 Windows 用户及固定程序名关闭，循环复核共用 10 秒', async () => {
  const code = fs.readFileSync(path.join(__dirname, '../client/main.js'), 'utf8');
  const ipc = code.slice(code.indexOf('// 关闭进程。'), code.indexOf('// 日志功能'));
  const bgi = 'BetterGI.exe', game = 'YuanShen.exe';
  const empty = 'PAIR:101:0:0', busy = 'PAIR:101:1:0', unknown = {code:5};
  async function simulate(name, states, {codes=[], costs=[], domain='模拟域', username='模拟用户'}={}) {
    const logs = [], killed = [], limits = [], queries = [];
    let close, now = 0;
    vm.runInNewContext(ipc, {
      path, app:{isPackaged:true}, os:{userInfo:()=>({username})},
      process:{pid:101, resourcesPath:'客户端 目录/resources', env:{USERNAME:'其他', USERDOMAIN:domain}},
      performance:{now:()=>now}, ipcMain:{handle(channel, handler){if (channel==='close-process') close=handler;}},
      writeClientLog: (_level,msg) => logs.push(msg),
      setTimeout(fn,ms){ assert.ok(ms>0 && now+ms<=10000); now+=ms; fn(); },
      execFile(file,args,options,done) {
        limits.push(options.timeout);
        assert.ok(options.windowsHide && options.timeout>0 && options.timeout<=2000 && now+options.timeout<=10000);
        assert.ok(now < 10000);
        now += Math.min(costs.shift() || 0,options.timeout);
        if (path.basename(file) === 'taskkill.exe') {
          assert.deepEqual(Array.from(args),['/F','/FI','USERNAME eq 模拟域\\模拟用户','/IM',args[4]]);
          assert.ok([bgi,game].includes(args[4]));
          killed.push(args[4]);
          const code=codes.shift();
          return done(code ? {code} : null,Buffer.alloc(0),Buffer.from('私有命令输出'));
        }
        assert.equal(file,path.join('客户端 目录/resources','mojang-process-query.exe'));
        assert.deepEqual(Array.from(args),['101',name]);
        queries.push(now);
        const response=states.length>1 ? states.shift() : states[0];
        if (response==='超时') return done({killed:true},Buffer.from(empty));
        if (typeof response==='object') return done(response,Buffer.from(empty));
        done(null,Buffer.from(response));
      }
    });
    const job = close(null,name);
    assert.equal(close(null,name),job);
    const result=await job;
    assert.doesNotMatch(logs.join(' '),/模拟用户|模拟域|私有|PAIR:101/);
    return {result,logs,killed,queries,limits,now};
  }
  assert.deepEqual((await simulate(bgi,[empty])).killed,[]);
  for (const name of ['其他.exe','*','']) await assert.rejects(simulate(name,[busy]),/进程名无效/);
  for (const identity of [{domain:''},{username:''},{username:'*'}]) {
    await assert.rejects(simulate(bgi,[busy],identity),/无法确认当前 Windows 用户/);
  }
  // 原日志 74/606/72/55 ms，第三次复核查空为模拟对照。未确认期间不得把错误回包当空表。
  const delayed=await simulate(game,['PAIR:101:0:1',unknown,unknown,empty],{costs:[74,606,72,55,47]});
  assert.deepEqual(delayed.killed,[game]);
  assert.deepEqual(delayed.queries,[74,752,1307,1854]);
  assert.equal(delayed.result.closed,true);
  assert.ok(!delayed.result.timedOut);
  assert.match(delayed.logs.join(' '),/关闭命令 taskkill.*退出码 0.*退出复核.*未确认.*退出复核.*未确认.*退出复核.*0 个/);
  for (const response of [unknown,{code:3},{code:4},{code:'ENOENT'},'超时','私有清单','PAIR:102:0:0','PAIR:101:0:1']) {
    const unresolved=await simulate(bgi,[busy,response]);
    assert.deepEqual(unresolved.killed,[bgi]);
    assert.ok(unresolved.queries.length>3);
    assert.equal(unresolved.now,10000);
    assert.equal(unresolved.result.timedOut,true);
    assert.equal(unresolved.result.closed,true);
    assert.match(unresolved.logs.at(-1),/10 秒.*未确认退出.*按成功处理/);
  }
  const restarted=await simulate('both',['PAIR:101:2:1','PAIR:101:0:3',busy,empty],{codes:[1,0,0,0]});
  assert.deepEqual(restarted.killed,[bgi,game,game,bgi]);
  assert.equal(restarted.now,1000);
  assert.ok(!restarted.result.timedOut);
  const stuck=await simulate('both',['PAIR:101:1:1'],{codes:[5,1,0,128]});
  assert.equal(stuck.now,10000);
  assert.ok(stuck.killed.filter(n=>n===game).length>2);
  assert.equal(stuck.result.timedOut,true);
  assert.match(stuck.logs.at(-1),/BetterGI.exe 1 个.*YuanShen.exe 1 个/);
  const slow=await simulate('both',['PAIR:101:1:1','超时'],{costs:[1850,1900,2000,2000,2000]});
  assert.equal(slow.now,10000);
  assert.deepEqual(slow.limits,[2000,2000,2000,2000,1750]);
  assert.equal(slow.result.timedOut,true);
});

test('上线检查只读本地已保存调度，按 BGI 的 JSON 名称选择一条龙，缺少程序和脚本时拒绝', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mojang-config-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const code = fs.readFileSync(path.join(__dirname, '../client/main.js'), 'utf8');
  const script = code.slice(code.indexOf("ipcMain.handle('check-ride-setup'"), code.indexOf('// BetterGI 找不到指定名称时'));
  const jsFolder = path.join(root, 'User', 'JsScript', '模拟');
  const dragons = path.join(root, 'User', 'OneDragon');
  const request = { folder:root, username:'测试', uid:'100000001', jsFolder, configName:'联机' };
  const desktopConfig = { bgiFolder: root, schedules: [{ trigger:{type:'trigger-ride',config:{username:'测试',uid:100000001}},
    action:{type:'start-online-dragon',config:{jsFolder,configName:'联机'}} }] };
  let check;
  vm.runInNewContext(script,{ fs, path, desktopConfig, validPath:path.isAbsolute, ipcMain:{handle(_channel,fn){check=fn;}} });
  for (const override of [{uid:'200000001'}, {username:'另一个'}, {folder:'另一个'}, {jsFolder:root}, {configName:'别的'}]) {
    assert.equal(await check(null,{...request,...override}), 'CONFIG_CHANGED');
  }
  assert.equal(await check(null,request),'BGI_MISSING');
  fs.writeFileSync(path.join(root,'BetterGI.exe'),'');
  fs.mkdirSync(jsFolder, {recursive:true});
  fs.writeFileSync(path.join(jsFolder,'manifest.json'),'{"main":"main.js"}');
  assert.equal(await check(null,request),'SCRIPT_MISSING');
  fs.writeFileSync(path.join(jsFolder,'main.js'),'');
  assert.equal(await check(null,request),'DRAGON_MISSING');
  fs.writeFileSync(path.join(jsFolder,'manifest.json'),'{"main":"入口.js"}');
  assert.equal(await check(null,request),'SCRIPT_MISSING');
  fs.writeFileSync(path.join(jsFolder,'入口.js'),'');
  assert.equal(await check(null,request),'DRAGON_MISSING');
  fs.mkdirSync(dragons);
  fs.writeFileSync(path.join(dragons,'联机.json'), '{"Name":"其他"}');
  assert.equal(await check(null,request),'DRAGON_INVALID');
  fs.writeFileSync(path.join(dragons,'另存的配置.json'), '\uFEFF{"Name":"联机"}');
  assert.equal(await check(null,request),'');
});

function cancellationDesktop() {
  const app = rideLaunchDesktop();
  const { d } = app;
  d.run(`
    const timers = new Map();
    setTimeout = (fn, ms) => { const id = Symbol(); timers.set(id, { fn, ms }); return id; };
    clearTimeout = id => timers.delete(id);
    const departNew = rideId => handleRideMessage2({ rideId, seatUid:'1', requireLaunchAck:true, cancelCleanup:true });
    const cancelNew = (rideId='新车', seatUid='1') => handleRideCancel({
      rideId, seatUid, reason:'第4席启动失败', cleanup:true, remainingMs:109000, originalRooms:['测试房间','候补房']
    });
  `);
  return app;
}

async function progressDesktop() {
  const {d,rideStart}=cancellationDesktop();
  const state = {d, raw:null, match:null};
  d.api.writeFile = (_file, text, done)=>{state.match=JSON.parse(text);done();};
  d.api.readRideProgress = async folder => {assert.equal(folder,'同一目录'); return state.raw;};
  d.run("supportsRideProgress = true");
  await d.run(`handleRideMessage1({rideId:'进度车',seatUid:'1',progressProtocol:1,
    rideInfo:{host:{uid:'1',username:'甲'},members:[],room:'测试房间'}})`);
  rideStart.resolve(112);
  await d.run("departNew('进度车')");
  state.snapshot = (steps,extra={}) => {
    state.raw=JSON.stringify({channel:state.match.progressChannel,rideIdentifier:'进度车',uid:'1',
      steps:steps.map(stage=>({stage,at:d.run('Date.now()')})),...extra});
  };
  state.poll=()=>d.run('pollRideProgress(progressMonitor)');
  state.reports=()=>d.sent.filter(m=>m.type==='report-ride-progress');
  return state;
}

test('进度快照校验通道、车次和席位，累积补传，每个节点只入队一次，绝不执行控制指令',async()=>{
  const s=await progressDesktop();
  assert.ok(s.match.progressChannel);
  for(const extra of [{uid:'2'},{channel:'旧通道'},{rideIdentifier:'前车'}]) {
    s.snapshot(['started'],extra);
    await s.poll();
  }
  s.raw='{"未写完"';
  await s.poll();
  assert.deepEqual(s.reports(),[]);
  s.snapshot(['started','waiting','close-process','report-crash']);
  await s.poll(); await s.poll();
  assert.deepEqual(s.reports().map(m=>m.stage),['started','waiting']);
  assert.ok(s.reports().every(m=>m.rideId==='进度车' && m.uid==='1' && !m.channel && !m.progressChannel));
  for(const {reportId} of s.reports()) s.d.run('handleReportAck')({reportId,success:true});
  s.d.run("isLoggedIn=socket.connected=false");
  s.snapshot(['started','waiting','full','finished']);
  await s.poll();
  assert.equal(s.d.run('progressMonitor'),null);
  assert.equal(s.d.run('retryQueue.size'),2);
  assert.equal(s.reports().length,2);
  s.d.run("currentRideIdentifier='下一车';retryQueue=readReportQueue()");
  s.d.reconnect();
  assert.deepEqual(s.reports().slice(2).map(m=>[m.rideId,m.stage]),[['进度车','full'],['进度车','finished']]);
  assert.equal(s.d.sent.some(m=>m.type==='report-crash'),false);
});

test('同账号断网时读写失败，重连合并未确认进度，切换账号不串发且已确认的不再重发',async()=>{
  for (const failure of ['写入','读取','部分写入']) {
    const s=await progressDesktop();
    const { d }=s;
    d.run("isLoggedIn=socket.connected=false; const get=localStorage.getItem, put=localStorage.setItem;");
    const stages=['started','waiting','full','cleared','finished'];
    if(failure==='部分写入') {s.snapshot(stages.slice(0,2));await s.poll();}
    if(failure!=='读取') d.run("localStorage.setItem=(key,value)=>{if(key.startsWith('pendingReports:'))throw Error('暂时不可写');put(key,value);}");
    s.snapshot(stages);
    await s.poll();
    assert.equal(d.run('progressMonitor'),null);
    assert.equal(d.run('retryQueue.size'),5);
    if(failure==='读取') d.run("localStorage.getItem=key=>{if(key.startsWith('pendingReports:'))throw Error('暂时不可读');return get(key);}");
    d.run("bindCommandAccount('乙');retryQueue=readReportQueue()");
    d.reconnect();
    assert.equal(s.reports().length,0);
    d.run("bindCommandAccount('甲');retryQueue=readReportQueue()");
    d.reconnect();
    assert.deepEqual(s.reports().map(m=>m.stage),stages);
    const first=s.reports()[0].reportId;
    d.run("handleReportAck")({reportId:first,success:true});
    d.run("localStorage.getItem=get;localStorage.setItem=put;bindCommandAccount('甲');retryQueue=readReportQueue()");
    d.reconnect();
    assert.deepEqual(s.reports().slice(5).map(m=>m.stage),stages.slice(1));
    assert.equal(d.run("JSON.parse(get('pendingReports:甲')).length"),4);
    for (const m of s.reports().slice(5)) d.run("handleReportAck")({reportId:m.reportId,success:true});
    d.run("retryQueue=readReportQueue()");
    d.reconnect();
    assert.equal(s.reports().length,9);
    assert.equal(d.run('retryQueue.size'),0);
  }
});

test('登录首次读队列失败不让新记录覆盖磁盘报告，读取恢复后按编号合并仅发送本账号',()=>{
  const history = [['先前报告',{message:{type:'report-ride-progress',reportId:'先前报告',rideId:'上一车',stage:'entered',uid:'1'}}]];
  const storage=new Map([['pendingReports:甲',JSON.stringify(history)]]);
  const read=storage.get.bind(storage);
  storage.get=key=>{if(key==='pendingReports:甲')throw Error('暂时不可读');return read(key);};
  const d=desktop(storage);
  d.run("supportsRideProgress=true;queueRideStep({owner:'甲',rideId:'车一',uid:'1',progressChannel:'通道'},'started')");
  assert.deepEqual(JSON.parse(read('pendingReports:甲')),history);
  storage.get=read;
  d.reconnect();
  assert.deepEqual(d.sent.map(m=>m.stage).sort(),['entered','started']);
  assert.equal(JSON.parse(read('pendingReports:甲')).length,2);
});

test('取消、切号、换车或调度删除后才回来的进度一律不转发',async()=>{
  for(const action of ["cancelNew('进度车')","bindCommandAccount('乙')","currentRideIdentifier='另一车'","schedules=[]"]) {
    const s=await progressDesktop();
    const wait=deferred();
    s.d.api.readRideProgress=()=>wait.promise;
    s.snapshot(['started','finished']);
    const late=s.poll();
    await s.d.run(action);
    wait.resolve(s.raw);
    await late;
    assert.deepEqual(s.reports(),[],action);
  }
});

test('主进程仅读取已配置团购目录下的固定进度文件，拒绝异常路径和超限内容',()=>{
  const main=fs.readFileSync(path.join(__dirname,'../client/main.js'),'utf8');
  const block=main.slice(main.indexOf("ipcMain.handle('read-ride-progress'"),main.indexOf('\n});',main.indexOf("ipcMain.handle('read-ride-progress'"))+4);
  let read, size=10, regular=true, count=0;
  vm.runInNewContext(block,{path,validPath:s=>!!s,groupDirectories:()=>['模拟目录'],key:x=>x,
    ipcMain:{handle:(_,fn)=>{read=fn;}},fs:{lstatSync:()=>({isFile:()=>regular,size}),
      readFileSync(file){assert.equal(file,path.join('模拟目录','ride-progress.json'));count++;return '\uFEFF{"ok":true}';}}});
  assert.equal(read(null,'其他目录'),null);
  assert.equal(read(null,'模拟目录'),'{"ok":true}');
  size=8193;
  assert.equal(read(null,'模拟目录'),null);
  size=10;regular=false;
  assert.equal(read(null,'模拟目录'),null);
  assert.equal(count,1);
});

for (const success of [true, false]) {
  test('启动' + (success ? '成功' : '失败') + '席均清理，保留原保护时间，单房取消不会变成手工下线', async () => {
    const { d, operations, rideStart } = cancellationDesktop();
    await d.run("prepare('新车')");
    assert.equal(d.sent.at(-1).supportsCancelCleanup, true);
    const departing = d.run("departNew('新车')");
    await new Promise(setImmediate);
    if (success) rideStart.resolve(123);
    else rideStart.reject(new Error('模拟启动失败'));
    await departing;
    assert.equal(d.sent.at(-1).success, success);
    await d.run("cancelNew('旧车')");
    await d.run("cancelNew('新车','2')");
    assert.deepEqual(operations, ['关闭 BetterGI.exe','启动 联机']);
    d.advance(11000);
    d.run("document.getElementById('close-genshin-checkbox').checked = true");
    await d.run('cancelNew()');
    await d.run('cancelNew()');
    assert.deepEqual(operations, ['关闭 BetterGI.exe','启动 联机','关闭 both']);
    assert.deepEqual(d.sent.map(m => m.type), ['ride-ready','ride-started','ride-cleaned']);
    assert.equal(d.sent.at(-1).success, true);
    assert.equal(d.run('currentRideIdentifier'), '');
    assert.equal(d.run('remainingRideProtection()'), 109000);
    assert.equal(d.run("addDragonTask('不应启动')"), false);
    const list = d.run("document.getElementById('online-list')");
    assert.equal(list.children.length, 2);
    const [label, cancel] = list.children[0].children;
    assert.match(label.textContent, /联机保护中.*重排一次/);
    cancel.onclick();
    assert.deepEqual({ ...d.sent.at(-1) }, { type:'user-offline', uid:'1', room:'测试房间', cancelledRideId:'新车' });
    d.run("handleRideRequeue({ rideId:'新车', uid:'1', pendingRooms:['候补房'], reason:'已取消自动上线' })");
    assert.equal(list.children.length, 1);
    cancel.onclick();
    assert.equal(d.sent.length, 4);
    d.advance(109000);
    d.run("handleRideRequeue({ rideId:'新车', uid:'1', pendingRooms:[], restored:['候补房'] })");
    assert.equal(d.run('launchRecovery'), null);
    assert.equal(d.run('remainingRideProtection()'), 0);
    assert.equal(list.children.length, 0);
  });
}

for (const source of ['文件一条龙','联机发车']) {
  test('文件关闭未完成时' + source + '等待同一关闭结果，新进程不会被旧操作关闭', async () => {
    const mock = processHandoffDesktop();
    const {d,actions} = mock;
    mock.delayKill = 'BetterGI.exe';
    d.snapshot('关闭');
    d.run("snapshot.content=JSON.stringify({'mojiang-command':true,command:'close-process',params:{process:'BGI'}})");
    if (source === '文件一条龙') {
      d.run("snapshot.content=JSON.stringify({...JSON.parse(snapshot.content),'command*':'start-dragon','params*':{dragonName:'联机等待'}})");
    }
    assert.equal(await d.consume(),true);
    await new Promise(setImmediate);
    assert.deepEqual(actions,['关201']);
    d.advance(500);
    let launching;
    if (source === '文件一条龙') d.run('drainFileControls()');
    else {
      await d.run("prepare('新车')");
      launching = d.run("departNew('新车')");
    }
    await new Promise(setImmediate);
    assert.equal(mock.pids.has('BetterGI.exe'),false);
    assert.equal(d.sent.some(m => m.type === 'ride-started'),false);
    mock.finish();
    await launching;
    await new Promise(setImmediate);
    assert.deepEqual(actions,['关201','开202']);
    assert.equal(mock.pids.get('BetterGI.exe'),'202');
    if (source === '联机发车') {
      assert.equal(d.sent.at(-1).type,'ride-started');
      assert.equal(d.sent.at(-1).success,true);
    }
  });
}

// 授权、超时、启停都走桌面实际 IPC 代码。进程表、命令、时钟由内存替身提供，不访问电脑上的游戏。
function processHandoffDesktop() {
  const {d} = cancellationDesktop();
  const main = fs.readFileSync(path.join(__dirname,'../client/main.js'),'utf8');
  const preload = fs.readFileSync(path.join(__dirname,'../client/preload.js'),'utf8');
  const handlers = new Map();
  const state = {d, actions:[], queries:[], commands:[], logs:[], pids:new Map([['BetterGI.exe','201'],['YuanShen.exe','301']]),
    other:new Map([['BetterGI.exe','901'],['YuanShen.exe','902']])};
  const rendererEvents = new (require('node:events').EventEmitter)();
  const sender = Object.assign(new (require('node:events').EventEmitter)(), {
    isDestroyed:()=>false, send:(type,...args)=>rendererEvents.emit(type,{},...args)
  });
  state.sender = sender;
  state.rendererEvents = rendererEvents;
  const invoke = (channel,...args) => Promise.resolve(handlers.get(channel)({sender},...args));
  const source = main.slice(main.indexOf('let activeBgi ='),main.indexOf('function readLocalJson(')) +
    main.slice(main.indexOf('// 关闭进程。'),main.indexOf('// 日志功能'));
  const clock = d.run('Date');
  const started = clock.now();
  state.elapsed = () => clock.now() - started;
  vm.runInNewContext(source,{
    path, __dirname, app:{isPackaged:false}, os:{userInfo:()=>({username:'模拟用户'})},
    process:{pid:101,env:{USERDOMAIN:'模拟域',USERNAME:'模拟用户'}}, Date:clock, performance:{now:state.elapsed}, TextDecoder,
    writeClientLog: (level,text)=>state.logs.push({level,text}),
    setTimeout(fn,ms) {
      if (state.pauseGuards) return setTimeout(fn,ms);
      const timer = {active:true};
      queueMicrotask(()=>{
        if (!timer.active) return;
        d.advance(ms);
        state.onWait?.(ms);
        fn();
      });
      return timer;
    },
    clearTimeout(timer) { if (state.pauseGuards) clearTimeout(timer); else timer.active=false; },
    ipcMain:{handle:(name,fn)=>handlers.set(name,fn)}, desktopConfig:{bgiFolder:'测试BGI'}, validPath:()=>true, key:x=>x,
    spawn(file) {
      assert.equal(path.basename(file),'BetterGI.exe');
      const child = new (require('node:events').EventEmitter)();
      child.pid = 202;
      child.unref = () => {};
      if (state.failSpawn) {
        state.rejectSpawn = () => child.emit('error', new Error('模拟创建失败'));
        return child;
      }
      state.pids.set('BetterGI.exe','202');
      state.actions.push('开202');
      queueMicrotask(()=>child.emit('spawn'));
      return child;
    },
    execFile(file,args,options,done) {
      if (path.basename(file) === 'mojang-process-query.exe') {
        assert.equal(file,path.join(__dirname,'node_modules','.cache','mojang','mojang-process-query.exe'));
        assert.equal(args[0],'101');
        const name=args[1];
        state.queries.push(name);
        const sample = () => {
          const bgi=name!=='YuanShen.exe' && state.pids.has('BetterGI.exe');
          const game=name!=='BetterGI.exe' && state.pids.has('YuanShen.exe');
          done(null,Buffer.from('PAIR:101:'+Number(bgi)+':'+Number(game)));
        };
        const action=state.onQuery?.(name,state.queries.length);
        if (action === '未确认') return done({code:5},Buffer.alloc(0));
        if (action === '超时') { d.advance(options.timeout); return done({killed:true},Buffer.alloc(0)); }
        if (action === '等待' || state.delayList) { state.delayList=false; state.sample=sample; return; }
        return sample();
      }
      assert.equal(path.basename(file),'taskkill.exe');
      const target=args[args.indexOf('/IM')+1];
      const table=args.includes('USERNAME eq 模拟域\\模拟用户') ? state.pids : state.other;
      const pid=table.get(target);
      state.commands.push([...args]);
      if (pid) state.actions.push('关'+pid);
      if (!state.refuseClose) table.delete(target);
      const finish=()=>done(state.refuseClose ? {code:5} : null,Buffer.alloc(0));
      if (state.delayKill===target) { state.delayKill=null; state.finish=finish; return; }
      finish();
    }
  });
  vm.runInNewContext(preload,{ crypto:{randomUUID}, window:{addEventListener(){}}, require(name) {
    assert.equal(name,'electron');
    return {ipcRenderer:Object.assign(rendererEvents,{invoke}),contextBridge:{exposeInMainWorld(_key,api) {
      d.api.closeProcess = api.closeProcess;
      d.api.startProcess = api.startProcess;
    }}};
  }});
  state.invoke = invoke;
  return state;
}

for (const name of ['BetterGI.exe','YuanShen.exe']) {
  for (const early of [true,false]) {
    test(name + ' 退出期间同一用户重新打开，补关后允许重排：' + (early ? '先收到取消' : '先启动成功'),async()=>{
      const mock = processHandoffDesktop();
      const {d} = mock;
      const bgi = name === 'BetterGI.exe';
      mock.delayKill = name;
      d.run("document.getElementById('close-genshin-checkbox')").checked = !bgi;
      await d.run("prepare('新车')");
      const launch = d.run("departNew('新车')");
      await new Promise(setImmediate);
      const cancel = early ? d.run('cancelNew()') : null;
      mock.pids.set(name,'409');
      mock.finish();
      await launch;
      if (!early) assert.equal(d.sent.at(-1).success,true);
      await (cancel || d.run('cancelNew()'));
      assert.equal(mock.pids.has(name),false);
      assert.deepEqual(mock.actions,['关201',...(bgi ? [] : ['关301']),'关409',...(early ? [] : ['开202','关202'])]);
      assert.equal(d.sent.at(-1).type,'ride-cleaned');
      assert.equal(d.sent.at(-1).success,true);
      assert.equal(d.run('launchRecovery.rooms.length'),2);
      assert.deepEqual([...mock.other.values()],['901','902']);
    });
  }
}

for (const early of [false,true]) {
  test('启动失败未返回 PID，取消仍按用户和程序名清理：' + (early ? '先收到取消' : '先报失败'), async () => {
    for (const name of [null, 'BetterGI.exe', 'YuanShen.exe']) {
      const mock = processHandoffDesktop();
      const { d } = mock;
      mock.failSpawn = true;
      d.run("document.getElementById('close-genshin-checkbox').checked=true");
      await d.run("prepare('新车')");
      const launch = d.run("departNew('新车')");
      await new Promise(setImmediate);
      const cleanup = early && d.run('cancelNew()');
      if (name) mock.pids.set(name,'401');
      mock.rejectSpawn();
      await launch;
      if (!early) assert.equal(d.sent.at(-1).reasonCode,'DRAGON_START');
      await (cleanup || d.run('cancelNew()'));
      assert.deepEqual(mock.actions,['关201','关301',...(name ? ['关401'] : [])]);
      assert.equal(d.sent.at(-1).type,'ride-cleaned');
      assert.equal(d.sent.at(-1).success,true);
      assert.equal(d.run('launchRecovery.rooms.length'),2);
    }
  });
}

test('锄地调度关闭原神后连续两次未确认，查空立即启动，重开继续关，撤销不启动',async()=>{
  for (const mode of ['已退出','已重开','已撤销']) {
    const mock = processHandoffDesktop();
    const {d} = mock;
    mock.pids.delete('BetterGI.exe');
    mock.onQuery = (_name,round) => {
      if (round === 2 || round === 3) {
        if (round === 3 && mode === '已撤销') d.run('schedules = []');
        return '未确认';
      }
      if (round === 4 && mode !== '已退出') mock.pids.set('YuanShen.exe','409');
    };
    await d.run(`
      document.getElementById('close-genshin-checkbox').checked = true;
      schedules = [{id:'farm', name:'锄地', trigger:{type:'cron'}, action:{type:'start-dragon',config:{configName:'锄地'}}}];
      executeSchedule(schedules[0]);
    `);
    const launch=d.run('activeDragonLaunch');
    if (mode === '已撤销') await assert.rejects(launch,{reasonCode:'CONFIG_CHANGED'});
    else await launch;
    assert.deepEqual(mock.actions,mode==='已撤销' ? ['关301'] : ['关301',...(mode==='已重开'?['关409']:[]),'开202']);
    assert.ok(mock.elapsed()<10000);
    assert.equal(mock.queries.length,mode==='已重开'?5:4);
    assert.ok(mock.commands.every(args=>args.at(-1)==='YuanShen.exe'));
    assert.ok(mock.queries.every(n=>n==='both'));
  }
});

for (const phase of ['手动关闭','普通调度','联机发车','取消重排']) {
  test(phase+' 持续查不清或仍在运行，满 10 秒按成功继续，不追加第二轮等待',async()=>{
    for (const closeGame of [true,false]) for (const fault of ['未确认','仍在运行','超时']) {
      const mock=processHandoffDesktop();
      const {d}=mock;
      const tag=[phase,closeGame,fault].join('/');
      d.run("document.getElementById('close-genshin-checkbox')").checked=closeGame;
      if (phase==='联机发车'||phase==='取消重排') await d.run("prepare('新车')");
      if (phase==='取消重排') {
        await d.run("departNew('新车')");
        if (closeGame) mock.pids.set('YuanShen.exe','302');
        mock.actions.length=0;
        mock.queries.length=0;
      }
      mock.refuseClose=fault==='仍在运行';
      mock.onQuery=(_name,round)=>round===1?null:fault;
      const target=phase==='手动关闭' && closeGame?'YuanShen.exe':closeGame?'both':'BetterGI.exe';
      if (phase==='手动关闭') {
        assert.equal(await d.run(closeGame?'closeGenshin(true)':'closeBGI()'),true);
      } else if (phase==='普通调度') {
        d.run("addDragonTask('锄地')");
        await d.run('activeDragonLaunch');
      } else if (phase==='联机发车') {
        await d.run("departNew('新车')");
        assert.equal(d.sent.at(-1).type,'ride-started');
        assert.equal(d.sent.at(-1).success,true);
      } else {
        await d.run('cancelNew()');
        assert.equal(d.sent.at(-1).type,'ride-cleaned');
        assert.equal(d.sent.at(-1).success,true);
        assert.equal(d.run('launchRecovery.rooms.length'),2);
        assert.equal(d.run('timers.get(launchRecovery.timer).ms'),99000);
      }
      assert.equal(mock.elapsed(),10000,tag);
      assert.ok(mock.queries.length>=4 && mock.queries.every(x=>x===target),tag);
      assert.equal(mock.actions.filter(x=>x==='开202').length,Number(phase==='普通调度'||phase==='联机发车'),tag);
      assert.equal(mock.logs.filter(l=>l.level==='warning' && /10 秒.*按成功处理/.test(l.text)).length,1,tag);
      assert.ok(d.logs.some(l=>/清理超时.*按成功处理/.test(l.msg)),tag);
      if (fault==='仍在运行') assert.ok(mock.actions.filter(a=>a.startsWith('关')).length>2,tag);
      if (!closeGame) assert.equal(mock.pids.get('YuanShen.exe'),'301',tag);
      assert.deepEqual([...mock.other.values()],['901','902'],tag);
      assert.equal(d.run('pendingProgramCloses.size'),0);
    }
  });
}

test('联机发车首查即不可读，仍按同用户精确关闭并在 10 秒放行，取消另开一个有效清理周期', async () => {
  const mock=processHandoffDesktop();
  const {d}=mock;
  await d.run("prepare('新车')");
  mock.onQuery=()=> '未确认';
  await d.run("departNew('新车')");
  assert.equal(mock.elapsed(),10000);
  assert.equal(d.sent.at(-1).success,true);
  await d.run('cancelNew()');
  assert.equal(mock.elapsed(),20000);
  assert.deepEqual(mock.actions,['关201','开202','关202']);
  assert.equal(d.sent.at(-1).success,true);
  assert.equal(d.run('launchRecovery.rooms.length'),2);
});

test('发车关闭途中取消共用剩余时间，超时只回一条清理成功，不启动旧车',async()=>{
  const mock=processHandoffDesktop();
  const {d}=mock;
  d.run("document.getElementById('close-genshin-checkbox').checked=true");
  await d.run("prepare('新车')");
  let cleanup;
  mock.onQuery=(_name,n)=>{
    if (n===4) cleanup=d.run('cancelNew()');
    if (n>1) return '未确认';
  };
  await d.run("departNew('新车')");
  await cleanup;
  assert.equal(mock.elapsed(),10000);
  assert.deepEqual(mock.actions,['关201','关301']);
  assert.deepEqual(d.sent.map(m=>m.type),['ride-ready','ride-cleaned']);
  assert.equal(d.sent.at(-1).success,true);
  assert.equal(d.run('launchRecovery.rooms.length'),2);
});

test('文件联机后等待期间收益和上线只提交一次，同名重开继续关，断网不丢本机任务',async()=>{
  for (const mode of ['成功','持续超时','另开','短暂断网']) {
    const mock=processHandoffDesktop();
    const { d }=mock;
    mock.onQuery=(_name,n)=>{
      if (n===2) return '超时';
      if (n===3 && mode==='另开') mock.pids.set('BetterGI.exe','302');
      if (n===3 && mode==='短暂断网') d.run('socket.connected=isLoggedIn=false');
      if (n>2 && mode==='持续超时') return '超时';
    };
    d.snapshot('一次');
    d.run(`const batch = JSON.parse(snapshot.content);
      batch['command**']='start-dragon'; batch['params**']={dragonName:'联机后'};
      snapshot.content=JSON.stringify(batch);`);
    assert.equal(await d.consume(),true);
    d.advance(500);
    d.run("timers.forEach(t=>{if(t.ms===500)t.fn()})");
    await new Promise(setImmediate);
    assert.deepEqual(mock.actions,['关201',...(mode==='另开'?['关302']:[]),'开202']);
    assert.equal(d.sent.filter(m=>m.type==='report-gain').length,1);
    assert.equal(d.sent.filter(m=>m.type==='user-online').length,1);
    assert.equal(d.run('activeDragonLaunch'),null);
    assert.equal(await d.consume(),false);
  }
});

test('补关前校验换号、调度、目录、替换、手动关闭、过期及新车，已撤销任务不得继续',async()=>{
  for (const change of ["bindCommandAccount('乙')",'schedules=[]',"schedules[0].action.config.configName='修改'",
    "getBgiFolderPath=()=> '其他BGI'","addDragonTask('替代')","prepare('新车')","closeGenshin(true)",
    'currentRideIdentifier="换车"','过期']) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    const starts=[];
    d.api.startProcess=async (_exe,[,name])=>{starts.push(name);return 202;};
    mock.onQuery=(_name,n)=>n===2?'未确认':n===3?'等待':null;
    d.run("addDragonTask('联机等待',false,{schedule:schedules[0]})");
    await new Promise(setImmediate);
    mock.pids.set('BetterGI.exe','409');
    if (change==='过期') d.advance(31000);
    else await d.run(change);
    mock.sample();
    await new Promise(setImmediate);
    const replaced=change.includes('替代');
    assert.deepEqual(starts,replaced?['替代']:[],change);
    assert.equal(mock.actions.filter(a=>a==='关409').length,Number(replaced),change);
    assert.equal(d.run('activeDragonLaunch'),null);
  }
});

test('关闭后复核查不清只读重查，清理时限不随查询次数重置',async()=>{
  for (const closeGame of [false,true]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    mock.onQuery=(_name,n)=>n===2?'超时':n===3?'未确认':null;
    d.run("addDragonTask('联机等待',false,{closeGame:"+closeGame+"})");
    await d.run('activeDragonLaunch');
    assert.deepEqual(mock.actions,closeGame?['关201','关301','开202']:['关201','开202']);
    assert.equal(mock.elapsed(),3000);
    assert.equal(mock.queries.length,4);
  }
});

test('手动关闭先发起，普通调度中途加入，补查后只执行仍有效的任务',async()=>{
  for (const change of ['正常','手动','替代','来车','切号']) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    mock.onQuery=(_name,n)=>n===2?'未确认':n===3?'等待':null;
    const starts=[];
    d.api.startProcess=async (_exe,[,name])=>{starts.push(name);return 202;};
    const manual=d.run('closeBGI()');
    d.run("addDragonTask('联机等待',false,{schedule:schedules[0]})");
    await new Promise(setImmediate);
    let repeat;
    if (change==='手动') repeat=d.run('closeBGI()');
    if (change==='替代') d.run("addDragonTask('替代')");
    if (change==='来车') await d.run("prepare('新车')");
    if (change==='切号') d.run("bindCommandAccount('乙')");
    mock.sample();
    await manual;
    if (repeat) assert.equal(await repeat,true);
    await new Promise(setImmediate);
    assert.deepEqual(starts,change==='正常'?['联机等待']:change==='替代'?['替代']:[],change);
    assert.deepEqual(mock.actions,['关201']);
    assert.equal(d.run('pendingDragonTask || activeDragonLaunch'),null);
  }
});

test('文件先关 BGI，再等 500 毫秒启动，补查前后加入均不越过替代任务，文件只消费一次',async()=>{
  for (const joinedLate of [false,true]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    let count=0;
    mock.onQuery=(_name,n)=>n===2&&!joinedLate?'等待':n===3?'未确认':n===4?'等待':null;
    d.api.consumeCommand=async()=>{ count++;return true; };
    const starts=[];
    d.api.startProcess=async (_exe,[,name])=>{starts.push(name);return 202;};
    d.snapshot('只读一次');
    d.run(`snapshot.content=JSON.stringify({'mojiang-command':true,command:'close-process',params:{process:'BGI'},
      'command*':'start-dragon','params*':{dragonName:'联机等待'}})`);
    if (joinedLate) mock.onQuery=(_name,n)=>n===2?'未确认':n===3?'等待':null;
    assert.equal(await d.consume(),true);
    await new Promise(setImmediate);
    d.advance(500);
    d.run('drainFileControls()');
    if (!joinedLate) {
      mock.pids.set('BetterGI.exe','409');
      mock.sample();
      await new Promise(setImmediate);
    }
    d.run("addDragonTask('替代')");
    mock.sample();
    await new Promise(setImmediate);
    assert.equal(await d.consume(),false);
    assert.equal(count,1);
    assert.deepEqual(starts,['替代']);
    assert.deepEqual(mock.actions,joinedLate?['关201']:['关201','关409']);
    assert.equal(d.run('pendingDragonTask'),null);
  }
});

test('同批复核发现 BGI 或原神重开，普通、联机和三种取消时序均补关同用户实例',async()=>{
  for (const phase of ['普通','联机','启动前取消','有PID','无PID']) for (const instance of [null,'BetterGI.exe','YuanShen.exe']) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    const launched=phase==='有PID'||phase==='无PID';
    if (phase!=='普通') await d.run("prepare('新车')");
    if (phase==='无PID') mock.failSpawn=true;
    if (!launched) mock.onQuery=(_name,n)=>n===2?'等待':null;
    const launch=phase==='普通'?d.run("addDragonTask('等待')"):d.run("departNew('新车')");
    await new Promise(setImmediate);
    if (launched) {
      if (mock.failSpawn) mock.rejectSpawn();
      await launch;
      mock.pids.set('YuanShen.exe','302');
      mock.queries.length=0;
      mock.onQuery=(_name,n)=>n===2?'等待':null;
    }
    const cleanup=(launched||phase==='启动前取消') && d.run('cancelNew()');
    await new Promise(setImmediate);
    if (instance) mock.pids.set(instance,'409');
    mock.sample();
    await Promise.all([launch,cleanup]);
    await new Promise(setImmediate);
    assert.equal(mock.actions.filter(x=>x==='关409').length,Number(!!instance));
    if (cleanup) {
      assert.equal(d.sent.at(-1).type,'ride-cleaned');
      assert.equal(d.run('launchRecovery.rooms.length'),2);
    } else assert.ok(mock.actions.includes('开202'));
    if (phase!=='普通') assert.equal(d.sent.at(-1).success,true);
  }
});

test('独立关闭与本次清理交错，等它完成后在剩余时间内检查同一批目标',async()=>{
  for (const phase of ['普通','联机','取消']) for (const closeGame of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    d.run("document.getElementById('close-genshin-checkbox')").checked=closeGame;
    if (phase!=='普通') await d.run("prepare('新车')");
    if (phase==='取消') await d.run("departNew('新车')");
    mock.queries.length=0;
    mock.onQuery=(_name,n)=>n===2?'等待':null;
    const request=phase==='普通'?d.run("addDragonTask('等待')"):phase==='联机'?d.run("departNew('新车')"):d.run('cancelNew()');
    await new Promise(setImmediate);
    const first=mock.sample;
    mock.delayList=true;
    const manual=d.run('closeGenshin(true)');
    await new Promise(setImmediate);
    const second=mock.sample;
    assert.notEqual(first,second);
    first();
    await new Promise(setImmediate);
    mock.pids.set('BetterGI.exe','409');
    d.advance(1100);
    second();
    await Promise.all([request,manual]);
    await new Promise(setImmediate);
    assert.equal(mock.actions.filter(a=>a==='关409').length,1);
    assert.equal(d.run('pendingProgramCloses.size'),0);
    if (phase==='取消') assert.equal(d.run('launchRecovery.rooms.length'),2);
    else assert.equal(mock.actions.at(-1),'开202');
  }
});

test('独立关闭耗去部分时限，补查失败也只能使用剩余时间',async()=>{
  const mock=processHandoffDesktop();
  const {d}=mock;
  await d.run("prepare('新车')");
  mock.onQuery=(_name,n)=>n===2?'等待':n>4?'未确认':null;
  const request=d.run("departNew('新车')");
  await new Promise(setImmediate);
  await d.run('closeGenshin(true)');
  d.advance(7500);
  mock.sample();
  await request;
  assert.equal(mock.elapsed(),10000);
  assert.equal(d.sent.at(-1).success,true);
  assert.equal(mock.actions.at(-1),'开202');
  assert.equal(mock.logs.filter(l=>/按成功处理/.test(l.text)).length,1);
});

test('未勾选关闭原神，独立手机关闭与普通、联机或取消交错时只合并必要操作',async()=>{
  for (const phase of ['普通','联机','取消']) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    if (phase!=='普通') await d.run("prepare('新车')");
    mock.delayKill='BetterGI.exe';
    const request=phase==='普通'?d.run("addDragonTask('等待')"):d.run("departNew('新车')");
    await new Promise(setImmediate);
    const cleanup=phase==='取消' && d.run('cancelNew()');
    await d.run("handleMobileControlCommand('close-game',{targetSocketId:'手机'},'关闭')");
    await new Promise(setImmediate);
    mock.pids.set('YuanShen.exe','303');
    mock.finish();
    await Promise.all([request,cleanup]);
    await new Promise(setImmediate);
    assert.equal(mock.pids.get('YuanShen.exe'),'303');
    assert.deepEqual(mock.actions,cleanup?['关201','关301']:['关201','关301','开202']);
    if (phase!=='普通') assert.equal(d.sent.find(m=>m.type===(cleanup?'ride-cleaned':'ride-started')).success,true);
  }
});

async function requestDesktopClose(d, source, bgi) {
  if (source==='文件') {
    d.snapshot('关闭');
    d.run("snapshot.content=JSON.stringify({'mojiang-command':true,command:'close-process',params:{process:"+(bgi?"'BGI'":"'原神'")+"}})");
    assert.equal(await d.consume(),true);
  } else if (source==='手机') {
    await d.run('handleMobileControlCommand')(bgi?'close-bgi':'close-game',{targetSocketId:'手机'},'测试');
  } else d.run(bgi?'closeBGI()':'closeGenshin(true)');
  await new Promise(setImmediate);
}

test('取消按当前勾选判断原神，手机、桌面与文件关闭后又开的实例也在同一规则内',async()=>{
  for (const source of ['手机','桌面','文件']) for (const before of [false,true]) for (const after of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    const box=d.run("document.getElementById('close-genshin-checkbox')");
    box.checked=before;
    await d.run("prepare('新车')");
    await d.run("departNew('新车')");
    if (before) mock.pids.set('YuanShen.exe','302');
    box.checked=true;
    await requestDesktopClose(d,source,false);
    assert.ok(!mock.pids.has('YuanShen.exe'));
    box.checked=after;
    mock.pids.set('YuanShen.exe','303');
    await d.run('cancelNew()');
    assert.equal(mock.actions.includes('关303'),after);
    assert.equal(mock.pids.has('YuanShen.exe'),!after);
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
  }
});

test('取消前更改关原神设置，晚回的原清理结果只覆盖当时勾选的目标',async()=>{
  for (const before of [true,false]) for (const after of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    const box=d.run("document.getElementById('close-genshin-checkbox')");
    box.checked=before;
    await d.run("prepare('新车')");
    mock.onQuery=(_name,n)=>n===2?'等待':null;
    const launch=d.run("departNew('新车')");
    await new Promise(setImmediate);
    box.checked=after;
    mock.pids.set('YuanShen.exe','303');
    mock.pids.set('BetterGI.exe','409');
    const cleanup=d.run('cancelNew()');
    mock.sample();
    await Promise.all([launch,cleanup]);
    assert.ok(!mock.actions.includes('开202'));
    assert.equal(mock.actions.includes('关303'),after);
    assert.equal(mock.actions.filter(a=>a==='关409').length,1);
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
  }
});

test('晚加入共享关闭时不沿用之前的空表，独立关闭已结束或仍在途均能处理新 BGI',async()=>{
  for (const timing of ['已结束','在途','无其他关闭']) for (const ride of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    const initial=d.api.closeProcess;
    const held=deferred();
    let first=true;
    d.api.closeProcess=async (...args)=>{
      const result=await initial(...args);
      if (first) {first=false;await held.promise;}
      return result;
    };
    const manual=d.run('closeBGI()');
    await new Promise(setImmediate);
    let game;
    if (timing!=='无其他关闭') {
      if (timing==='在途') mock.delayKill='YuanShen.exe';
      game=d.run('closeGenshin(true)');
      await new Promise(setImmediate);
    }
    mock.pids.set('BetterGI.exe','409');
    if (ride) await d.run("prepare('新车')");
    const request=ride?d.run("departNew('新车')"):d.run("addDragonTask('等待')");
    await new Promise(setImmediate);
    held.resolve();
    if (timing==='在途') mock.finish();
    await Promise.all([request,game,manual]);
    await new Promise(setImmediate);
    assert.deepEqual(mock.actions.slice(-2),['关409','开202']);
    if (ride) assert.equal(d.sent.at(-1).success,true);
  }
});

test('发车前独立关闭原神，发车和取消分别按各自的勾选执行',async()=>{
  for (const source of ['手机','桌面','文件']) for (const during of [true,false]) {
    for (const remove of [true,false]) {
      const mock=processHandoffDesktop();
      const {d}=mock;
      const box=d.run("document.getElementById('close-genshin-checkbox')");
      await d.run("prepare('新车')");
      let launch;
      if (during) {
        mock.delayKill='BetterGI.exe';
        launch=d.run("departNew('新车')");
        await new Promise(setImmediate);
      }
      box.checked=true;
      await requestDesktopClose(d,source,false);
      box.checked=false;
      mock.pids.set('YuanShen.exe','303');
      if (during) mock.finish();
      await (launch||d.run("departNew('新车')"));
      assert.equal(d.sent.at(-1).success,true);
      assert.equal(mock.pids.get('YuanShen.exe'),'303');
      box.checked=remove;
      await d.run('cancelNew()');
      assert.equal(mock.actions.includes('关303'),remove);
      assert.equal(d.sent.at(-1).success,true);
    }
  }
});

test('已就绪后重开同名程序，发车只关必关目标，不按旧进程号拦截',async()=>{
  for (const closeGame of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    await d.run("prepare('新车')");
    await d.run('closeGenshin(true)');
    mock.pids.set('YuanShen.exe','303');
    mock.pids.set('BetterGI.exe','409');
    d.run("document.getElementById('close-genshin-checkbox')").checked=closeGame;
    await d.run("departNew('新车')");
    assert.deepEqual(mock.actions,['关301','关409',...(closeGame?['关303']:[]),'开202']);
    assert.equal(d.sent.at(-1).success,true);
  }
});

test('原神关闭前取消并改为保留，不再下发关闭，明确的手动关闭仍可执行',async()=>{
  for (const manual of [false,true]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    mock.delayKill='BetterGI.exe';
    await d.run("prepare('新车')");
    const launch=d.run("departNew('新车')");
    await new Promise(setImmediate);
    d.run("document.getElementById('close-genshin-checkbox').checked=false");
    const cleanup=d.run('cancelNew()');
    const authorize=manual && d.run('closeGenshin(true)');
    mock.finish();
    await Promise.all([launch,cleanup,authorize]);
    assert.deepEqual(mock.actions,manual?['关201','关301']:['关201']);
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
  }
});

test('已启动的车取消时，原神早于或晚于 BGI 启动都按同一用户及当前勾选处理',async()=>{
  for (const before of [false,true]) for (const closeGame of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    d.run("document.getElementById('close-genshin-checkbox')").checked=!before;
    await d.run("prepare('新车')");
    await d.run("departNew('新车')");
    if (!before) mock.pids.set('YuanShen.exe','305');
    d.run("document.getElementById('close-genshin-checkbox')").checked=closeGame;
    await d.run('cancelNew()');
    assert.equal(mock.pids.has('YuanShen.exe'),!closeGame);
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
    assert.deepEqual([...mock.other.values()],['901','902']);
  }
});

test('同窗重载和渲染退出使旧关闭失效，目标及请求编号不匹配的回执无效',async()=>{
  for (const mode of ['重载','退出','等待重载','同页逆序','换回执']) {
    const mock = processHandoffDesktop();
    const {d,sender} = mock;
    mock.pauseGuards = true;
    const prompts=[];
    const send = sender.send;
    sender.send = (type,...args)=>prompts.push([type,...args]);
    mock.delayList = mode === '重载' || mode === '退出';
    const close = d.run('closeBGI()');
    await new Promise(setImmediate);
    if (mode === '同页逆序' || mode === '换回执') {
      const game = d.run('closeGenshin(true)');
      await new Promise(setImmediate);
      assert.equal(prompts.length,2);
      if (mode === '换回执') {
        const [,id,token,name]=prompts[0];
        await mock.invoke('confirm-process-close',token,prompts[1][1],name,true);
        await mock.invoke('confirm-process-close',token,id,prompts[1][3],true);
        assert.deepEqual(mock.actions,[]);
      }
      send(...prompts[1]);
      assert.equal(await game,true);
      send(...prompts[0]);
      assert.equal(await close,true);
      assert.deepEqual(mock.actions,['关301','关201']);
    } else {
      if (mode === '退出') sender.emit('render-process-gone');
      else sender.emit('did-start-navigation',{},'file:///mock',false,true);
      if (mode === '等待重载') send(...prompts[0]);
      else mock.sample();
      assert.equal(await close,false);
      assert.deepEqual(mock.actions,[]);
      sender.send=send;
      assert.equal(await d.run('closeGenshin(true)'),true);
      assert.deepEqual(mock.actions,['关301']);
    }
    assert.equal(mock.rendererEvents.listenerCount('check-process-close'),0);
    assert.equal(sender.eventNames().length,0);
  }
});

test('复核中收到手动关闭、新任务或新车，旧任务不再启动，独立授权仍有效',async()=>{
  for (const change of ['手动','替代','来车']) for (const game of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    const starts=[];
    d.api.startProcess=async (_exe,[,name])=>{starts.push(name);return 202;};
    mock.onQuery=(_name,n)=>n===2?'超时':n===3?'等待':null;
    d.run("addDragonTask('联机等待',false,{closeGame:"+game+"})");
    await new Promise(setImmediate);
    const target=game?'YuanShen.exe':'BetterGI.exe';
    mock.pids.set(target,'501');
    let manual;
    if (change==='来车') await d.run("prepare('新车')");
    if (change==='替代') d.run("addDragonTask('替代',false,{closeGame:"+game+"})");
    if (change==='手动') manual=d.run(game?'closeGenshin(true)':'closeBGI()');
    mock.sample();
    if (manual) assert.equal(await manual,true);
    await new Promise(setImmediate);
    assert.deepEqual(starts,change==='替代'?['替代']:[]);
    assert.equal(mock.actions.filter(a=>a==='关501').length,Number(change!=='来车'));
    assert.equal(d.run('activeDragonLaunch'),null);
  }
});

test('联机轮询时调度已删除或目录变更，禁止追加关闭和启动',async()=>{
  for (const change of ['schedules=[]',"getBgiFolderPath=()=> '另一个目录'"]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    await d.run("prepare('新车')");
    mock.onQuery=(_name,n)=>{
      if (n===2) {
        mock.pids.set('BetterGI.exe','409');
        d.run(change);
      }
    };
    await d.run("departNew('新车')");
    assert.deepEqual(mock.actions,['关201']);
    assert.equal(d.sent.at(-1).reasonCode,'CONFIG_CHANGED');
  }
});

test('快照晚回，换号、删改调度和换目录都不得再响应旧任务的关闭或启动',async()=>{
  for (const step of ['首查','补关']) for (const change of [
    "bindCommandAccount('乙')",'schedules=[]',"schedules[0].action.config.configName='改名'","getBgiFolderPath=()=> '其他目录'"
  ]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    mock.onQuery=(_name,n)=>n===(step==='首查'?1:2)?'等待':null;
    d.run("addDragonTask('联机等待',false,{schedule:schedules[0],closeGame:true})");
    await new Promise(setImmediate);
    mock.pids.set('BetterGI.exe','409');
    mock.pids.set('YuanShen.exe','410');
    await d.run(change);
    mock.sample();
    await new Promise(setImmediate);
    assert.deepEqual(mock.actions,step==='首查'?[]:['关201','关301']);
    assert.equal(d.run('activeDragonLaunch'),null);
  }
});

test('原神关闭期间重开 BGI，下一轮只关残留目标，联机和取消各自只报告一次',async()=>{
  for (const cancel of [true,false]) for (const changed of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    mock.delayKill='YuanShen.exe';
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    await d.run("prepare('新车')");
    const launch=d.run("departNew('新车')");
    await new Promise(setImmediate);
    if (changed) mock.pids.set('BetterGI.exe','203');
    const cleanup=cancel && d.run('cancelNew()');
    mock.finish();
    await Promise.all([launch,cleanup]);
    assert.deepEqual(mock.actions,['关201','关301',...(changed?['关203']:[]),...(cancel?[]:['开202'])]);
    assert.deepEqual(d.sent.map(m=>m.type),['ride-ready',cancel?'ride-cleaned':'ride-started']);
    assert.equal(d.sent.at(-1).success,true);
    if (cancel) assert.equal(d.run('launchRecovery.rooms.length'),2);
  }
});

test('已提交启动后取消，原神关闭时 BGI 又出现也需要补关，启动失败不例外',async()=>{
  for (const failed of [false,true]) for (const changed of [true,false]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    mock.failSpawn=failed;
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    await d.run("prepare('新车')");
    const launch=d.run("departNew('新车')");
    await new Promise(setImmediate);
    if (failed) mock.rejectSpawn();
    await launch;
    mock.pids.set('YuanShen.exe','311');
    mock.delayKill='YuanShen.exe';
    const cleanup=d.run('cancelNew()');
    await new Promise(setImmediate);
    if (changed) mock.pids.set('BetterGI.exe','203');
    mock.finish();
    await cleanup;
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
    assert.equal(mock.pids.size,0);
    assert.deepEqual(mock.actions,['关201','关301',...(failed?[]:['开202','关202']),'关311',...(changed?['关203']:[])]);
  }
});

test('关闭后进程表一时不可读，取消时按最新可读结果继续关同名程序',async()=>{
  for (const reopened of [false,true]) {
    const mock=processHandoffDesktop();
    const {d}=mock;
    mock.onQuery=(_name,n)=>n===2?'未确认':n===3?'等待':null;
    await d.run("prepare('新车')");
    const launch=d.run("departNew('新车')");
    await new Promise(setImmediate);
    const cleanup=d.run('cancelNew()');
    if (reopened) mock.pids.set('BetterGI.exe','207');
    mock.sample();
    await Promise.all([launch,cleanup]);
    assert.deepEqual(mock.actions,reopened?['关201','关207']:['关201']);
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
  }
});

for (const mode of ['先取样','后取样','等待中取消','其他页面关闭']) {
  test('关原神时又收到关闭 BGI，启动交接不会误关新进程：' + mode,async()=>{
    const mock = processHandoffDesktop();
    const {d} = mock;
    mock.delayKill = 'YuanShen.exe';
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    await d.run("prepare('新车')");
    const launch = d.run("departNew('新车')");
    await new Promise(setImmediate);
    assert.deepEqual(mock.actions,['关201','关301']);
    mock.delayList = true;
    let other;
    if (mode==='其他页面关闭') other = mock.invoke('close-process','BetterGI.exe');
    else {
      d.snapshot('关闭');
      d.run("snapshot.content=JSON.stringify({'mojiang-command':true,command:'close-process',params:{process:'BGI'}})");
      assert.equal(await d.consume(),true);
    }
    if (mode==='先取样') { mock.sample(); await new Promise(setImmediate); }
    mock.finish();
    await new Promise(setImmediate);
    let cleanup;
    if (mode!=='先取样') {
      assert.ok(!mock.pids.has('BetterGI.exe'));
      if (mode==='等待中取消') cleanup = d.run('cancelNew()');
      if (other) {
        assert.equal(d.sent.at(-1).reasonCode,'CLOSE_PENDING');
        cleanup = d.run('cancelNew()');
      }
      mock.sample();
    }
    await Promise.all([launch,cleanup,other]);
    if (cleanup) {
      assert.deepEqual(mock.actions,['关201','关301']);
      assert.equal(d.sent.some(m=>m.type==='ride-started' && m.success),false);
      assert.equal(d.sent.at(-1).type,'ride-cleaned');
      assert.equal(d.sent.at(-1).success,!other);
    } else {
      assert.deepEqual(mock.actions,['关201','关301','开202']);
      assert.equal(mock.pids.get('BetterGI.exe'),'202');
      assert.equal(d.sent.at(-1).type,'ride-started');
      assert.equal(d.sent.at(-1).success,true);
    }
  });
}

for (const bgi of [true,false]) {
  test((bgi ? 'BGI' : '原神') + ' 启动后收到其他关闭，取消前后均按同名补关且只重排一次', async () => {
    for (const source of ['文件','桌面','手机']) for (const early of [true,false]) {
      const mock = processHandoffDesktop();
      const {d} = mock;
      const name = bgi ? 'BetterGI.exe' : 'YuanShen.exe';
      d.run("document.getElementById('close-genshin-checkbox')").checked = !bgi;
      await d.run("prepare('新车')");
      await d.run("departNew('新车')");
      assert.equal(d.sent.at(-1).success,true);
      if (!bgi) mock.pids.set(name,'302');
      mock.delayKill = name;
      await requestDesktopClose(d, source, bgi);
      const cleanup = early ? d.run('cancelNew()') : null;
      const replacement = bgi ? '203' : '303';
      mock.pids.set(name,replacement);
      mock.finish();
      await new Promise(setImmediate);
      assert.equal(d.run('pendingProgramCloses.size'),0);
      await (cleanup || d.run('cancelNew()'));
      assert.ok(!mock.pids.has(name));
      assert.equal(mock.actions.filter(x=>x==='关'+replacement).length,1);
      const cleaned = d.sent.filter(m=>m.type==='ride-cleaned');
      assert.equal(cleaned.length,1);
      assert.equal(cleaned[0].success,true);
      assert.equal(d.run('launchRecovery.rooms.length'),2);
      assert.equal(d.run('launchRecovery.cleanupRide'),null);
    }
  });
}

test('取消与手动关闭交错，两种完成顺序均关同用户新开的原神', async () => {
  for (const launched of [true,false]) for (const gameFirst of [true,false]) {
    const mock = processHandoffDesktop();
    const {d} = mock;
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    await d.run("prepare('新车')");
    if (!launched) mock.delayKill='BetterGI.exe';
    const launch = d.run("departNew('新车')");
    if (launched) {
      await launch;
      mock.pids.set('YuanShen.exe','302');
      mock.delayKill='BetterGI.exe';
    }
    await new Promise(setImmediate);
    const cleanup = d.run('cancelNew()');
    await new Promise(setImmediate);
    assert.equal(d.run('preparedRide'),null);
    const finishBgi = mock.finish;
    mock.delayKill = 'YuanShen.exe';
    const game = d.run('closeGenshin()');
    await new Promise(setImmediate);
    const finishGame = mock.finish;
    assert.notEqual(finishGame,finishBgi);
    mock.pids.set('YuanShen.exe','303');
    if (gameFirst) { finishGame(); await game; finishBgi(); }
    else { finishBgi(); await new Promise(setImmediate); finishGame(); }
    await Promise.all([game,cleanup,launch]);
    assert.ok(!mock.pids.has('YuanShen.exe'));
    assert.equal(mock.actions.filter(x=>x==='关303').length,1);
    assert.equal(d.sent.at(-1).type,'ride-cleaned');
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(d.run('launchRecovery.rooms.length'),2);
  }
});

test('取消按用户清理同名 BGI，保留未勾选的原神，下一车重新检查', async () => {
  for (const replaced of [true,false]) {
    const mock = processHandoffDesktop();
    const {d} = mock;
    await d.run("prepare('新车')");
    await d.run("departNew('新车')");
    assert.equal(mock.pids.get('BetterGI.exe'),'202');
    if (replaced) mock.pids.set('BetterGI.exe','203');
    await d.run('cancelNew()');
    assert.equal(d.sent.at(-1).success,true);
    assert.equal(mock.actions.at(-1),replaced ? '关203' : '关202');
    assert.equal(mock.pids.has('BetterGI.exe'),false);
    assert.equal(mock.pids.get('YuanShen.exe'),'301');
    assert.equal(d.run('launchRecovery.rooms.length'),2);
    d.advance(109000);
    d.run('releaseLaunchRecovery(launchRecovery)');
    await d.run("prepare('下一车')");
    await d.run("departNew('下一车')");
    assert.equal(d.sent.at(-1).rideId,'下一车');
    assert.equal(d.sent.at(-1).success,true);
  }
});

test('取消车恢复只清除当前桌面同 UID 已恢复房间的报错，迟到快照同样生效', async () => {
  for (const room of ['测试房间','其他房']) {
    const {d,rideStart} = cancellationDesktop();
    await d.run("prepare('新车')");
    rideStart.resolve(123);
    await d.run("departNew('新车')");
    await d.run('cancelNew()');
    d.run('showRideProblem')('1','名称不符',room);
    const box = d.run("document.getElementById('ride-problem')");
    d.advance(109000);
    d.run("handleRideRequeue({rideId:'新车',uid:'1',pendingRooms:[],restored:['测试房间','候补房']})");
    assert.equal(box.hidden,room==='测试房间');
    if (room === '其他房') {
      d.run("updateOnlineList = () => {}");
      d.run("applyOnlineSnapshot([{uid:'1',room:'其他房',isCurrentSocket:false},{uid:'1',room:'测试房间',isCurrentSocket:true}])");
      assert.equal(box.hidden,false);
      d.run("applyOnlineSnapshot([{uid:'1',room:'其他房',isCurrentSocket:true}])");
      assert.equal(box.hidden,true);
    }
  }
});

test('启动调用尚未返回时取消，等启动结束后关 BGI，未勾选原神则跳过，不补发启动成功', async () => {
  const { d, operations, rideStart } = cancellationDesktop();
  await d.run("prepare('新车')");
  const launch = d.run("departNew('新车')");
  await new Promise(setImmediate);
  const cleanup = d.run('cancelNew()');
  await new Promise(setImmediate);
  assert.deepEqual(operations, ['关闭 BetterGI.exe','启动 联机']);
  assert.equal(d.run("addDragonTask('新任务')"), false);
  await d.run("prepare('误发车')");
  assert.equal(d.sent.at(-1).ready, false);
  d.advance(4300);
  rideStart.resolve(11);
  await Promise.all([launch, cleanup]);
  assert.deepEqual(operations, ['关闭 BetterGI.exe','启动 联机','关闭 BetterGI.exe']);
  assert.equal(d.run('timers.get(launchRecovery.timer).ms'), 104700);
  assert.equal(d.sent.some(m => m.type === 'ride-started'), false);
  assert.equal(d.sent.at(-1).type, 'ride-cleaned');
});

test('第 15 车回放：关旧 BGI 时收到取消，复用关闭确认，不再启动且保留原房间', async () => {
  const { d } = cancellationDesktop();
  const inFlight = deferred();
  const closed = [];
  d.api.closeProcess = name => { closed.push(name); return closed.length === 1 ? inFlight.promise : false; };
  d.api.startProcess = async () => assert.fail('取消后禁止启动');
  await d.run("prepare('新车')");
  const launch = d.run("departNew('新车')");
  await new Promise(setImmediate);
  const cleanup = d.run('cancelNew()');
  d.advance(355);
  inFlight.resolve(true);
  await Promise.all([launch, cleanup]);
  assert.deepEqual(closed, ['BetterGI.exe']);
  assert.deepEqual(d.sent.map(m => m.type), ['ride-ready','ride-cleaned']);
  assert.equal(d.sent.at(-1).success, true);
  assert.equal(d.run('launchRecovery.rooms.length'), 2);
  assert.equal(d.run('timers.get(launchRecovery.timer).ms'), 108645);
});

test('取消等待中按配置复用尚未启动前的同批关闭结果，含超时放行',async()=>{
  for (const timedOut of [true,false]) {
    const {d}=cancellationDesktop();
    const inFlight=deferred();
    const calls=[];
    d.run("document.getElementById('close-genshin-checkbox').checked=true");
    d.api.closeProcess=name=>{calls.push(name);return inFlight.promise;};
    d.api.startProcess=()=>assert.fail('取消后禁止启动');
    await d.run("prepare('新车')");
    const launch=d.run("departNew('新车')");
    await new Promise(setImmediate);
    const cleanup=d.run('cancelNew()');
    inFlight.resolve(timedOut?{closed:true,timedOut:true,queryRetried:true}:true);
    await Promise.all([launch,cleanup]);
    assert.deepEqual(calls,['both']);
    assert.equal(d.sent.at(-1).success,true);
  }
});

test('取消时关闭请求被撤回或接口不可用，不能冒充已等满 10 秒',async()=>{
  for (const closeGame of [false,true]) for (const result of [false,{cancelled:true},null]) {
    const {d,rideStart}=cancellationDesktop();
    await d.run("prepare('新车')");
    rideStart.resolve(9);
    await d.run("departNew('新车')");
    d.run("document.getElementById('close-genshin-checkbox')").checked=closeGame;
    d.api.closeProcess=result===null?null:async()=>result;
    await d.run('cancelNew()');
    const reply=d.sent.at(-1);
    assert.equal(reply.type,'ride-cleaned');
    assert.equal(reply.success,false);
    assert.equal(reply.reasonCode,closeGame?'CLOSE_BOTH':'CLOSE_BGI');
    assert.equal(d.run('launchRecovery.rooms.length'),0);
    assert.match(d.run("document.getElementById('ride-problem').textContent"),/已停止自动上线/);
  }
});

test('关闭旧进程未得到成功回执时，取消必须重新确认，不能直接放行', async () => {
  for (const second of [true, false]) {
    const { d } = cancellationDesktop();
    const pending = deferred();
    let count = 0;
    const targets = [];
    d.api.closeProcess = name => { targets.push(name); return ++count === 1 ? pending.promise : second; };
    await d.run("prepare('新车')");
    const launch = d.run("departNew('新车')");
    await new Promise(setImmediate);
    const cleanup = d.run('cancelNew()');
    pending.resolve(false);
    await Promise.all([launch, cleanup]);
    assert.equal(count, 2);
    assert.deepEqual(targets,['BetterGI.exe','BetterGI.exe']);
    assert.equal(d.sent.at(-1).success, second);
    assert.equal(d.run('launchRecovery.rooms.length'), second ? 2 : 0);
  }
});

for (const change of ['切号','重连']) {
  test('清理中' + change + '不会跨连接发送清理回执或恢复原车', async () => {
    const { d, rideStart } = cancellationDesktop();
    await d.run("prepare('新车')");
    rideStart.resolve(1);
    await d.run("departNew('新车')");
    const pending = deferred();
    d.api.closeProcess = () => pending.promise;
    const cleanup = d.run('cancelNew()');
    d.run(change === '切号' ? "bindCommandAccount('乙')" : "socket = { connected:true, emit:(_name, data) => sent.push(data) }");
    pending.resolve(true);
    await cleanup;
    assert.equal(d.sent.some(m => m.type === 'ride-cleaned'), false);
    assert.equal(d.run('launchRecovery.rooms.length'), 0);
    assert.equal(d.run('remainingRideProtection()'), 109000);
    assert.equal(d.run("document.getElementById('online-list').children.length"), 0);
  });
}

test('取消手机截图时匹配原请求和手机，停止等待截图和分片回执', async () => {
  const d = desktop();
  d.reconnect();
  const shot = deferred();
  d.api.captureDesktop = () => shot.promise;
  const request = d.run("handleMobileControlCommand('get-screenshot', {targetSocketId:'手机'}, '请求')");
  await d.run("handleMobileControlCommand('cancel-screenshot', {targetSocketId:'其他'}, '请求')");
  assert.equal(d.run('screenshotRequests.size'), 1);
  await d.run("handleMobileControlCommand('cancel-screenshot', {targetSocketId:'手机'}, '请求')");
  shot.resolve({ width:480, height:320, base64:'模拟' });
  await request;
  assert.equal(d.sent.length, 0);
  const uploading = d.run("const atob = () => '模拟'; handleMobileControlCommand('get-screenshot', {targetSocketId:'手机'}, '请求2')");
  await new Promise(setImmediate);
  assert.equal(d.run('remoteChunkAcknowledgements.size'), 1);
  await d.run("handleMobileControlCommand('cancel-screenshot', {targetSocketId:'手机'}, '请求2')");
  await uploading;
  assert.equal(d.run('remoteChunkAcknowledgements.size + screenshotRequests.size'), 0);
  assert.deepEqual(d.sent.map(m => m.dataType), ['screenshot-meta', 'image']);
});

function scheduledDesktop() {
  const d = desktop();
  d.reconnect();
  d.run(`
    schedules = [{ id:'命令', name:'手工命令', trigger:{type:'file-command', config:{filePath:'command.json'}} }];
    const executeMobile = () => handleMobileControlCommand('execute-schedule', { scheduleId:'命令', targetSocketId:'手机' });
    const watch = { id:'监听', name:'空关键词监听', trigger:{type:'file-watch',config:{filePath:'watch.txt',keyword:''}},
      action:{type:'start-dragon',config:{configName:'普通任务'}} };
    const timers = new Map(), calls = [];
    setTimeout = (fn, ms) => { const id = Symbol(); timers.set(id,{ fn, ms }); return id; };
    clearTimeout = id => timers.delete(id);
    addDragonTask = name => { calls.push(name); return true; };
  `);
  d.api.getFileContent = async () => '';
  d.api.readCommand = async () => d.run('snapshot');
  return d;
}

test('手机和手工、轮询同时读取同一指令，仅消费一次并回传真实结果', async () => {
  const d = scheduledDesktop();
  d.snapshot('共用指令');
  const [first,second] = await Promise.all([d.run("executeMobile()"), d.run("executeSchedule(schedules[0])")]);
  assert.equal(first, undefined);
  const result = d.sent.find(msg => msg.type === 'mobile-command-execution-result');
  assert.equal([result.success, second.success].filter(Boolean).length, 1);
  assert.equal(d.sent.filter(m => m.type === 'report-gain').length, 1);
  assert.equal(d.sent.filter(m => m.type === 'user-online').length, 1);
  await d.run('executeMobile()');
  assert.equal(d.sent.at(-1).success, false);
  assert.match(d.sent.at(-1).resultMessage, /已处理/);
  for (const [read, pattern] of [
    [async () => null, /没有待执行/],
    [async () => { throw Error('文件被占用'); }, /读取指令文件失败/],
    [async () => ({ content:'{' }), /JSON/],
    [async () => ({ content:'{"mojiang-command":true}' }), /没有有效/]
  ]) {
    d.api.readCommand = read;
    await d.run('executeMobile()');
    assert.equal(d.sent.at(-1).success, false);
    assert.match(d.sent.at(-1).resultMessage, pattern);
  }
});

test('空关键词监听在前，下一轮照样处理团购报告，每轮至多触发一项', async () => {
  const d = scheduledDesktop();
  d.snapshot('自动');
  d.run('schedules.unshift(watch); startFileWatchers()');
  const tick = async () => {
    d.advance(10000);
    await d.run('constNextTick()');
    await new Promise(setImmediate);
  };
  d.run(`const constNextTick = () => {
    const id = fileWatcherState.checkInterval;
    const {fn} = timers.get(id);
    timers.delete(id);
    return fn();
  };`);
  await tick();
  assert.equal(d.run('calls.length'), 1);
  assert.equal(d.sent.length, 0);
  await tick();
  assert.equal(d.run('calls.length'), 1);
  assert.deepEqual(d.sent.map(m => m.type), ['report-gain','user-online']);
  await tick();
  assert.equal(d.run('calls.length'), 2);
  assert.equal(d.sent.length, 2);
});

for (const stage of ['读取文件', '替换关键词', '读取指令', '确认指令']) {
  test(stage + '尚未结束时重启监听，旧回调不执行动作也不重复挂接轮询', async () => {
    const d = scheduledDesktop();
    const pause = deferred();
    let written;
    d.snapshot('模拟换代');
    if (stage === '读取文件' || stage === '替换关键词') {
      d.run("schedules = [watch]; watch.trigger.config.keyword = '执行'");
      d.api.getFileContent = () => stage === '读取文件' ? pause.promise : Promise.resolve('执行');
      d.api.consumeKeyword = () => new Promise(resolve => { written = (_err, value) => resolve(value); });
    } else if (stage === '读取指令') d.api.readCommand = () => pause.promise;
    else d.api.consumeCommand = () => pause.promise;
    d.run('startFileWatchers()');
    d.advance(10000);
    const first = d.run('const oldTimer = fileWatcherState.checkInterval; const oldPoll = timers.get(oldTimer); timers.delete(oldTimer); oldPoll.fn()');
    await new Promise(setImmediate);
    d.run('schedules = []; startFileWatchers()');
    if (stage === '替换关键词') written(null, true);
    else pause.resolve(stage === '读取指令' ? d.run('snapshot') : stage === '确认指令' ? true : '执行');
    await first;
    assert.equal(d.run('calls.length'), 0);
    assert.equal(d.sent.some(m => m.type === 'user-online'), false);
    assert.equal(d.run('[...timers.values()].filter(t => t.ms === 1000).length'), 1);
  });
}

test('调度写入失败时保留原列表，成功后去掉旧动作和执行时间，普通设置保存不会覆盖新列表', async () => {
  const d = scheduledDesktop();
  const writes = [];
  d.api.getAppPath = () => '模拟目录';
  d.api.writeFile = (_path, text, done) => writes.push({ data:JSON.parse(text), done });
  d.run(`
    const old = schedules[0];
    old.action = { type:'file-command',config:{filePath:'无效旧目录'} };
    old.nextRunTime = 123;
    currentEditScheduleId = old.id;
    getBgiFolderPath = () => '本机目录';
    const el = id => document.getElementById(id);
    el('trigger-type').value = 'file-command';
    el('schedule-name').value = '已编辑';
    el('command-file-path').textContent = 'new.json';
    el('connection-name-input').value = '桌面';
    let confirmed;
    showConfirmModal = (_title, _text, cb) => { confirmed = cb(true); };
    showAlertModal = title => calls.push(title);
    closeScheduleModal = () => calls.push('已关闭');
    startFileWatchers = () => calls.push('已重启');
    updateScheduleList = () => calls.push('已刷新');
  `);
  const failure = d.run('saveSchedule()');
  await new Promise(setImmediate);
  assert.equal(d.run('schedules[0] === old'), true);
  assert.equal(d.run('calls.length'), 0);
  writes.shift().done('模拟拒绝');
  await failure;
  assert.equal(d.run('schedules[0] === old'), true);
  assert.deepEqual([...d.run('calls')], ['保存失败']);
  const ok = d.run('saveSchedule()');
  await d.run('saveSchedule()');
  await new Promise(setImmediate);
  assert.equal(writes.length, 1);
  const later = d.run("saveConfig({type:'change'})");
  writes.shift().done(null,true);
  await ok;
  await new Promise(setImmediate);
  assert.deepEqual([...d.run('calls')], ['保存失败','已刷新','已重启','已关闭']);
  const saved = writes.shift();
  assert.deepEqual(saved.data.schedules, [{ id:'命令',name:'已编辑',trigger:{type:'file-command',config:{filePath:'new.json'}} }]);
  saved.done(null,true);
  await later;
  for (const success of [false,true]) {
    const deletion = d.run("deleteSchedule('命令',{stopPropagation(){}}); confirmed");
    await new Promise(setImmediate);
    assert.equal(d.run('schedules.length'), 1);
    const attempt = writes.shift();
    assert.equal(attempt.data.schedules.length, 0);
    attempt.done(null,success);
    await deletion;
    assert.equal(d.run('schedules.length'), success ? 0 : 1);
  }
  assert.deepEqual([...d.run('calls')].slice(-3), ['删除失败','已刷新','已重启']);
});

test('跨重启的未消费收益只能由原账号接收，切号后再次重启也不越过切换时间', async () => {
  const storage = new Map();
  const initial = desktop(storage);
  initial.snapshot('保留');
  await initial.consume();
  initial.advance(100);
  const prior = desktop(storage);
  prior.snapshot('原账号');
  prior.run('snapshot.modified = desktopStartedAt - 1000');
  assert.equal(await prior.consume(), true);
  assert.equal(prior.run("readReportQueue().has('原账号')"), true);
  for (let n = 0; n < 2; n++) {
    const switched = desktop(storage, '乙');
    switched.snapshot('不能跨账号');
    switched.run('snapshot.modified = desktopStartedAt - 1000');
    await switched.consume();
    switched.reconnect();
    assert.equal(switched.run('readReportQueue().size'), 0);
    assert.equal(switched.sent.length, 0);
  }
  const back = desktop(storage);
  assert.equal(back.run("readReportQueue().has('原账号') && readReportQueue().has('保留')"), true);
});

test('登录后只采信当前连接名，等写入完成再读配置，首次新增定时调度启动监听', async () => {
  const d = desktop();
  d.reconnect();
  const pending = deferred();
  const events = [];
  d.api.readFile = (_path, done) => {
    events.push('读取');
    done(null, JSON.stringify({ connectionId:'上次连接', schedules:[] }));
  };
  d.run("connectionId = '当前连接'; updateScheduleList = () => {}; clearCompletedClientUpdateState = () => {}; showMainApp = () => {}");
  d.run('value => configWrites = value')(pending.promise);
  const entering = d.run('enterMainApp()');
  await new Promise(setImmediate);
  assert.deepEqual(events, []);
  pending.resolve(true);
  await new Promise(setImmediate);
  assert.deepEqual(events, ['读取']);
  assert.equal(d.run('connectionId'), '当前连接');
  d.run("isLoggedIn = false; startFileWatchers = () => {}; saveConfig = async next => {schedules=next; return true;}");
  await d.run("persistSchedules([{ id:'cron', trigger:{ type:'cron' }, nextRunTime:Date.now()+600000 }])");
  assert.equal(d.run('cronWatcherState.isRunning'), true);
  await entering;
});

test('读取 AutoMojang 实际生成的文件指令，缺参、未支持的关闭动作和联机保护均不误报成功', async () => {
  const script = fs.readFileSync(path.join(__dirname,'../js/AutoMojang/main.js'),'utf8');
  for (const [commandType, param1, success, note] of [
    ['自动上线','玩家',false,/UID/],
    ['关闭进程','mojang',false,/不支持/],
    ['启动一条龙','',false,/为空/],
    ['启动一条龙','普通任务',false,/联机保护/],
    ['向服务端发送信息','模拟内容',true,/已接收/]
  ]) {
    const d = scheduledDesktop();
    let content;
    await vm.runInNewContext(script, { settings:{ commandType, param1 }, log:{info(){}},
      file:{WriteTextSync(file, text) { assert.equal(file,'command.json'); content=text; }} });
    d.snapshot('命令');
    d.run('value => {snapshot.content=value}')(content);
    d.run('addDragonTask = () => false');
    await d.run('executeMobile()');
    const reply = d.sent.at(-1);
    assert.equal(reply.type, 'mobile-command-execution-result');
    assert.equal(reply.success, success);
    assert.match(reply.resultMessage, note);
    if (success) {
      assert.equal(d.sent[0].type, 'custom-message');
      assert.equal(d.logs.some(row => row.msg.includes(param1)), false);
    }
  }
});

test('同批文件动作中部分参数有误时，先持久化有效报告并准确反馈被跳过的动作', async () => {
  const d = scheduledDesktop();
  d.snapshot('混合');
  d.run("const parsed = JSON.parse(snapshot.content); delete parsed['params*'].room; snapshot.content = JSON.stringify(parsed)");
  await d.run('executeMobile()');
  assert.deepEqual(d.sent.map(m=>m.type), ['report-gain','mobile-command-execution-result']);
  assert.equal(d.sent[1].success, false);
  assert.match(d.sent[1].resultMessage, /第 2 条.*房间/);
  assert.ok(d.run("readReportQueue().has('混合')"));
});

function changeDesktopOwner(d, transition) {
    if (transition === '切号') d.run("bindCommandAccount('乙')");
    else d.run("socket = null; document.getElementById('main-container').classList.add = () => {}; document.getElementById('login-container').classList.remove = () => {}; logout()");
}

for (const transition of ['注销', '切号']) {
    test('普通一条龙冷却中' + transition + '，旧账号已排队的任务不再启动', async () => {
        const {d, operations, ordinaryStart, rideStart} = rideLaunchDesktop();
        d.run("let expire; setTimeout = (fn, ms) => { if(ms === 30000) expire = fn; return 1; }; addDragonTask('联机等待')");
        ordinaryStart.resolve(101);
        await new Promise(setImmediate);
        d.run("addDragonTask('旧任务', false, {closeGame:true})");
        assert.equal(d.run('pendingDragonTask.configName'), '旧任务');
        changeDesktopOwner(d, transition);
        d.run('expire()');
        rideStart.resolve(102);
        await new Promise(setImmediate);
        assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待']);
        assert.equal(d.run('pendingDragonTask'), null);
    });
    for (const step of ['BetterGI.exe','both']) {
        test('普通一条龙等待关闭 ' + step + ' 时' + transition + '，不继续旧账号操作', async () => {
            const {d, operations, ordinaryStart} = rideLaunchDesktop();
            const closing = deferred();
            d.api.closeProcess = name => {
                operations.push('关闭 ' + name);
                return name === step ? closing.promise : Promise.resolve(true);
            };
            d.run("addDragonTask('联机等待', false, {closeGame:"+(step==='both')+"})");
            await new Promise(setImmediate);
            assert.equal(operations.at(-1), '关闭 ' + step);
            changeDesktopOwner(d, transition);
            const previous = [...operations];
            closing.resolve(true);
            ordinaryStart.resolve(103);
            await new Promise(setImmediate);
            assert.deepEqual(operations, previous);
            assert.equal(d.run('activeDragonLaunch'), null);
        });
    }
}

for (const change of ['删除', '改路径', '原样重读']) {
    test('断网消费文件后调度' + change + '，重连保留报告且只执行仍有效的控制动作', async () => {
        const d = scheduledDesktop();
        d.snapshot('重连');
        d.run('isLoggedIn = socket.connected = false');
        await d.run('executeSchedule(schedules[0])');
        assert.equal(d.run('pendingFileControls.size'), 1);
        d.run('schedules = JSON.parse(JSON.stringify(schedules))');
        if (change === '删除') d.run('schedules = []');
        if (change === '改路径') d.run("schedules[0].trigger.config.filePath = '新目录/command.json'");
        d.reconnect();
        assert.deepEqual(d.sent.map(m => m.type), change === '原样重读' ? ['report-gain','user-online'] : ['report-gain']);
        assert.equal(d.run('pendingFileControls.size'), 0);
    });
}

test('年度定时任务每次到期只执行一次，先推进下一次时间，跨过闰年', () => {
  const d = scheduledDesktop();
  d.advance(new Date(2026,11,31,23,59,59).getTime() - d.run('Date.now()'));
  d.run(`
    const annual = {name:'元旦', trigger:{type:'cron', config:{expression:'0 0 1 1 *'}}};
    schedules = [annual];
    executeSchedule = entry => calls.push(entry.nextRunTime);
    startCronWatchers();
  `);
  assert.equal(d.run('annual.nextRunTime'), new Date(2027,0,1).getTime());
  for (const year of [2027,2028,2029]) {
    d.advance(new Date(year,0,1).getTime() - d.run('Date.now()'));
    for (let i=0; i<3; i++) {
      d.run('checkCronSchedules()');
      d.advance(1000);
    }
    assert.equal(d.run('calls.length'), year - 2026);
    assert.equal(d.run('calls.at(-1)'), new Date(year+1,0,1).getTime());
    assert.equal(d.run('annual.nextRunTime'), new Date(year+1,0,1).getTime());
  }
});

test('定时校验和保存共用有效日历，旧的无效任务不能继承到期时间', async () => {
  const d = scheduledDesktop();
  const start = new Date(2096,1,29,0,0).getTime();
  d.advance(start - d.run('Date.now()'));
  d.run(`
    const field = id => document.getElementById(id);
    const input = field('cron-expression');
    input.focus = () => {};
    field('schedule-name').value = '测试';
    field('trigger-type').value = 'cron';
    field('action-type').value = 'execute-file';
    field('execute-file-path').value = '模拟程序';
    const notices = [], previews = [], writes = [];
    showAlertModal = (_title, message) => notices.push(message);
    showConfirmModal = (_title, text, callback) => { previews.push(text); callback(true); };
    persistSchedules = async entries => { writes.push(entries[0]); return false; };
    const stale = { trigger:{type:'cron', config:{expression:'0 0 31 2 *'}}, nextRunTime:1 };
    schedules = [stale];
    executeSchedule = () => calls.push('不应执行');
    calculateNextRunTime(stale);
    startCronWatchers();
    checkCronSchedules();
    schedules = [];
  `);
  assert.equal(d.run('calls.length'), 0);
  assert.ok(!d.run('stale.nextRunTime'));
  for (const expression of ['0 0 31 2 *','0 18 15 13 *','60 1 * * *','0 0 * * 7','0 24 * * *','0 0 0 1 *','0 2x * * *']) {
    d.run('input.value = '+JSON.stringify(expression)+'; validateCronExpression()');
    await d.run('saveSchedule()');
  }
  assert.equal(d.run('notices.length'), 14);
  assert.equal(d.run('writes.length + previews.length'), 0);
  for (const [expression, next] of [
    ['0 0 29 2 *', new Date(2104,1,29)],
    ['0 18 * * *', new Date(2096,1,29,18)],
    ['0 0 15 * *', new Date(2096,2,15)],
    ['* * * * *', new Date(2096,1,29,0,1)]
  ]) {
    d.run('input.value = '+JSON.stringify(expression)+'; validateCronExpression()');
    await d.run('saveSchedule()');
    assert.equal(d.run('writes.at(-1).nextRunTime'),next.getTime(),expression);
    assert.ok(d.run('previews.at(-1)').includes(next.toLocaleString()));
  }
});

test('登录前调度不启动，登录后短暂掉线继续监听与定时，主动退出后暂停且旧回调失效', async () => {
    const d = scheduledDesktop();
    // 固定在下一分钟到来前 10 秒，使用有效表达式，忽略文件里过期的运行时间。
  d.advance(50000 - d.run('Date.now() % 60000'));
  d.api.readFile = (_file, done) => done(null, JSON.stringify({schedules:[
        { id:'监听',name:'监听',trigger:{type:'file-watch',config:{filePath:'watch.txt'}},
          action:{type:'start-dragon',config:{configName:'文件'}} },
        { id:'定时', name:'定时', trigger:{type:'cron',config:{expression:'* * * * *'}},nextRunTime:1,
          action:{type:'start-dragon',config:{configName:'定时'}} }
    ]}));
    d.run("accountId = ''; isLoggedIn = false; updateScheduleList = () => {}; const running = () => fileWatcherState.isRunning || cronWatcherState.isRunning;");
    d.run('const fire = ms => { for(const [id, t] of [...timers]) if(t.ms === ms && timers.delete(id)) t.fn(); }');
    await d.run('loadConfig()');
    d.run('fire(500); startFileWatchers(); startCronWatchers()');
    assert.equal(d.run('running()'), false);
    d.run("isLoggedIn = true; bindCommandAccount('甲')");
    await d.run('loadConfig()');
    d.run('fire(500)');
    assert.equal(d.run('fileWatcherState.isRunning && cronWatcherState.isRunning'), true);
    d.run('socket.connected = isLoggedIn = false');
    d.advance(10000);
    d.run('fire(1000); fire(10000)');
    await new Promise(setImmediate);
    assert.deepEqual([...d.run('calls')].sort(), ['定时','文件'].sort());
    d.run('isLoggedIn = true');
    await d.run('loadConfig()');
    changeDesktopOwner(d, '注销');
    d.advance(60000);
    d.run('fire(500); fire(1000); fire(10000); fire(60000)');
    await new Promise(setImmediate);
    assert.equal(d.run('running()'), false);
    assert.equal(d.run('calls.length'), 2);
});

test('调度来源在普通冷却期间被删除，排队的一条龙不能继续执行', async () => {
    const { d, operations, ordinaryStart, rideStart } = rideLaunchDesktop();
    d.run("let expire; setTimeout = (fn, ms) => { if (ms === 30000) expire = fn; return 1; }; addDragonTask('联机等待')");
    ordinaryStart.resolve(100);
    await new Promise(setImmediate);
    d.run("schedules = [{ id:'定时',name:'定时',trigger:{type:'cron'},action:{ type:'start-dragon',config:{configName:'旧任务'} } }]");
    assert.equal((await d.run('executeSchedule(schedules[0])')).success, true);
    d.run('schedules = []; expire()');
    rideStart.resolve(102);
    await new Promise(setImmediate);
    assert.deepEqual(operations, ['关闭 BetterGI.exe', '启动 联机等待']);
});

for (const change of ['删除', '改路径', '回执前改路径', '原样重读', '取消后旧回执', '先后两个房间']) {
    test('五分钟冷却保留原文件调度，' + change + '时按原请求处理', async () => {
        const d = scheduledDesktop();
        d.snapshot('冷却来源');
        d.run("snapshot.content = JSON.stringify({'mojiang-command':true, command:'online', params:{uid:'123',username:'甲号',room:'房间',rideIdentifier:'车一'}})");
        assert.equal((await d.run('executeSchedule(schedules[0])')).success, true);
        const request = d.sent.at(-1);
        assert.equal(request.type, 'user-online');
        const reply = request => d.run('notice => deferAutoOnline(notice)')({
            accountId:'甲', retryAfterMs:300000, autoOnlineRequestId:request.autoOnlineRequestId,
            data:{uid:'123',username:'甲号',room:request.room,rideIdentifier:'车一'}
        });
        const edit = () => d.run("schedules = [{...schedules[0], trigger:{type:'file-command',config:{filePath:'other.json'}}}]");
        if (change === '回执前改路径') edit();
        reply(request);
        if (change === '删除') d.run('schedules = []');
        if (change === '改路径') edit();
        if (change === '原样重读') d.run('schedules = JSON.parse(JSON.stringify(schedules))');
        if (change === '取消后旧回执') {
            d.run("document.getElementById('online-list').children[0].children[1].onclick()");
            reply(request);
        }
        if (change === '先后两个房间') {
            d.run("dispatchFileCommand('online', {uid:'123',username:'甲号',room:'第二间',rideIdentifier:'车一'},true,1,schedules[0])");
            const second = d.sent.at(-1);
            assert.notEqual(request.autoOnlineRequestId, second.autoOnlineRequestId);
            reply(second);
            d.run("cancelDeferredOnline('123','房间')");
        }
        d.advance(300000);
        d.run('drainFileControls(); drainFileControls()');
        assert.deepEqual(d.sent.filter(m=>m.cooldownRetry).map(m=>m.room),
            change === '原样重读' ? ['房间'] : change === '先后两个房间' ? ['第二间'] : []);
        assert.equal(d.run('pendingFileControls.size'),0);
    });
}

// 仅在指定了本次打包的 upload 目录时运行。更新器会删除 ZIP，因此只传入临时副本。
if (process.env.MOJANG_UPDATE_DIR) {
    const { spawnSync } = require('node:child_process');
    const os = require('node:os');
    const upload = path.resolve(process.env.MOJANG_UPDATE_DIR);
    const root = path.resolve(__dirname, '..');

    function updateFixture(t, file) {
        const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'mojang-zip-'));
        t.after(() => {
            if (path.dirname(parent) === path.resolve(os.tmpdir()) && path.basename(parent).startsWith('mojang-zip-')) {
                fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
            }
        });
        const dir = path.join(parent, '更新测试 [含空格] ');
        const target = dir + '长'.repeat(Math.max(1, 160 - dir.length));
        fs.mkdirSync(target);
        const archive = path.join(parent, 'package.zip');
        fs.copyFileSync(path.join(upload, file), archive);
        function install(kind, mode) {
            const result = spawnSync('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                '-File', path.join(root, 'client/updater.ps1'), archive, target, kind, 'false', mode
            ], { windowsHide: true, timeout: 90000, stdio: 'ignore' });
            if (result.error) throw result.error;
            assert.equal(fs.existsSync(archive + '.ready'), false);
            return { status: result.status, log: fs.readFileSync(path.join(target, 'updater.log'), 'utf8') };
        }
        return { target, archive, install };
    }

    test('桌面 ZIP 可由 Windows 更新器解压并进入握手，安装前取消保留原文件', t => {
        const { target, archive, install } = updateFixture(t, 'mojang.zip');
        fs.mkdirSync(path.join(target, 'resources'));
        const asar = path.join(target, 'resources', 'app.asar');
        fs.writeFileSync(asar, '原始客户端');
        fs.writeFileSync(archive + '.cancel', 'cancel');
        const result = install('main', 'handshake');
        assert.equal(result.status, 1);
        assert.match(result.log, /Updater ready marker created/);
        assert.match(result.log, /Update cancelled before installation/);
        assert.equal(fs.readFileSync(asar, 'utf8'), '原始客户端');
    });

    test('团购 ZIP 在长中文目录可更新，保留运行记录、命令和自定义图片', t => {
        const { target, install } = updateFixture(t, 'ArtifactsGroupPurchasing.zip');
        const group = path.join(root, 'js/ArtifactsGroupPurchasing');
        const saved = ['匹配信息.json', '运行结果.txt', 'command.json', 'records/测试.json', 'targets/测试.png',
            'assets/targetItems/保留/禽肉.png'];
        for (const name of saved) {
            fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
            fs.writeFileSync(path.join(target, name), '用户数据');
        }
        const result = install('groupPurchasing', 'standalone');
        assert.equal(result.status, 0, result.log);
        assert.match(result.log, /Update completed/);
        for (const name of saved) assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), '用户数据');
        for (const name of ['manifest.json', 'main.js', 'settings.json']) {
            assert.ok(fs.readFileSync(path.join(target, name)).equals(fs.readFileSync(path.join(group, name))), name);
        }
        const assets = fs.readdirSync(path.join(target, 'assets'), { recursive: true });
        assert.ok(assets.some(name => name.includes('[') && name.endsWith('.png')), '缺少含方括号的素材路径');
    });
}

// 发车调度直接读取团购目录，测试中不创建任何 file-command 调度。
async function placeholderDesktop(host = false, storage = new Map()) {
    const d = desktop(storage), operations = [];
    let match, snapshot, seq = 0;
    d.api.closeProcess = async name => { operations.push(name); return true; };
    d.api.startProcess = async (_name, [,name], _folder, channel) => {
        operations.push(name);
        if (name === '联机') assert.equal(channel, match.placeholderChannel);
        return 132;
    };
    d.api.takePlaceholder = async task => { operations.push('交接' + task.player); return true; };
    d.api.finishPlaceholder = async task => { operations.push(task.reason); return {}; };
    d.api.readCommand = async () => snapshot;
    d.api.consumeCommand = async (_file, id) => {
        if (snapshot?.id !== id) return false;
        snapshot = null;
        return true;
    };
    d.api.writeFile = (_name, text, done) => { match = JSON.parse(text); done(); };
    d.api.listImageMetadata = async () => ({ success:true, files:[] });
    d.api.readImageMetadata = async () => ({ success:false });
    d.run(`socket.connected = isLoggedIn = true;
        getBgiFolderPath = () => 'D:/模拟';
        schedules = [{ id:'发车', trigger:{type:'trigger-ride',config:{uid:'2',username:'甲'}},
            action:{type:'start-online-dragon',config:{jsFolder:'D:/模拟/User/JsScript/ArtifactsGroupPurchasing',configName:'联机'}} }];
        const current = { uid:'2',username:'甲' }, other = {uid:'1',username:'乙'};
        const info = {host:${host ? 'current' : 'other'},members:[${host ? 'other' : 'current'},{uid:'3',username:'丙'},{uid:'4',username:'丁'}],room:'测试'};
        const prepare = () => handleRideMessage1({ rideId:'本车',seatUid:'2',rideInfo:info,placeholderProtocol:1 });
        const launch = () => handleRideMessage2({rideId:'本车',seatUid:'2',requireLaunchAck:true,cancelCleanup:true});
        const step = () => checkPlaceholderTask(placeholderTask);
        const endProtection = () => { timerType = null; dragonTimer = null; resetPreparedRide(); };
        const ack = (data = {}) => handlePlaceholderMessage({type:'placeholder-ack',rideId:'本车',uid:'2',player:${host ? 1 : 3},
            request:'placeholder-ready',accepted:true,...data});
        const release = (data = {}) => handlePlaceholderMessage({type:'placeholder-resume',rideId:'本车',uid:'2',player:3,...data});
    `);
    await d.run('prepare()');
    await d.run('launch()');
    assert.equal(match.onlineInfo.rideIdentifier, '本车');
    assert.ok(match.placeholderChannel);
    operations.length = 0;
    const put = async (command, fields) => {
        snapshot = {id:String(++seq), modified:d.run('Date.now()'), content:JSON.stringify({
            'mojiang-command':true, command:'placeholder-' + command, params:{
                uid:'2', channel:match.placeholderChannel, rideIdentifier:'本车', ...fields
            }
        })};
        await d.run('step()');
    };
    const declare = fields => put('declare',{host, enabled:!host, dragonName:host ? '' : '自定收尾', ...fields});
    const occupy = () => put('ready',{player:3,startedAt:d.run('Date.now()')});
    return { ...d, operations, put, declare, occupy };
}

test('留空声明不接管，过期车次、其他 UID 或重复声明不能替换本车配置', async () => {
    const d = await placeholderDesktop();
    await d.declare({ rideIdentifier:'旧车' });
    await d.declare({ uid:'3' });
    await d.declare({ channel:'旧通道' });
    await d.occupy();
    assert.equal(d.run('placeholderTask.stage'),'declaring');
    await d.declare({ enabled:false, dragonName:'' });
    assert.equal(d.run('placeholderTask'),null);
    assert.deepEqual(d.operations,[]);
    assert.deepEqual(d.sent.map(m=>m.type),['ride-ready','ride-started']);
});

for (const closeGame of [false, true]) {
    test('原3P先收到通知再完成关进程，保护后只按普通配置启动一次，关闭原神=' + closeGame, async () => {
        const d = await placeholderDesktop();
        const closed = deferred();
        d.api.takePlaceholder = async task => {
            assert.equal(task.dragonName,'自定收尾');
            d.operations.push('交接');
            return closed.promise;
        };
        d.run("document.getElementById('close-genshin-checkbox').checked = " + closeGame);
        await d.declare();
        await d.declare({dragonName:'后来的配置'});
        await d.occupy();
        assert.equal(d.sent.at(-1).type,'placeholder-ready');
        assert.equal(d.sent.at(-1).player,3);
        assert.equal(d.sent.at(-1).dragonName,undefined);
        const first = d.run('ack()');
        await d.run('ack()');
        await d.run("release({rideId:'过期车'})");
        await d.run('release({player:2})');
        assert.equal(d.run('placeholderTask.reason'),undefined);
        await d.run('release()');
        closed.resolve(true);
        await first;
        await d.run('step()');
        assert.deepEqual(d.operations,['交接']);
        d.advance(120000);
        d.run('endProtection()');
        await d.run('step()');
        await d.run('release()');
        await new Promise(setImmediate);
        assert.deepEqual(d.operations,['交接','released',closeGame ? 'both' : 'BetterGI.exe','自定收尾']);
        assert.equal(d.sent.filter(m=>m.type==='placeholder-finished').length,1);
        assert.equal(d.sent.some(m=>m.type==='user-online'),false);
    });
}

test('短暂断网仍按占位开始时间满90分钟处理，迟到通知不重复启动', async () => {
    const d = await placeholderDesktop();
    await d.declare();
    await d.occupy();
    d.advance(30000);
    await d.run('ack()');
    d.run('endProtection();socket.connected=isLoggedIn=false');
    d.advance(90*60000-30001);
    await d.run('step()');
    assert.deepEqual(d.operations,['交接3']);
    d.advance(1);
    await d.run('step()');
    d.reconnect();
    await d.run('release()');
    await new Promise(setImmediate);
    assert.deepEqual(d.operations,['交接3','timeout','BetterGI.exe','自定收尾']);
});

test('接管后客户端重启仅同账号同调度恢复，保存原截止时间，收到离场回执时只执行一次', async () => {
    const storage = new Map();
    const first = await placeholderDesktop(false, storage);
    await first.declare();
    await first.occupy();
    await first.run('ack()');
    const deadline = first.run('placeholderTask.deadline');
    const protectedUntil = first.run('dragonProtectedUntil');
    const again = desktop(storage);
    const operations = [];
    again.api.finishPlaceholder = async () => ({});
    again.api.closeProcess = async () => true;
    again.api.startProcess = async (_name,[,name]) => { operations.push(name); };
    again.run("isLoggedIn = socket.connected = true; currentRideIdentifier = ''; getBgiFolderPath = () => 'D:/模拟'; schedules = " +
        JSON.stringify(first.run('schedules')) + ';restorePlaceholder()');
    assert.equal(again.run('placeholderTask.deadline'),deadline);
    await again.run('checkPlaceholderTask(placeholderTask)');
    assert.equal(again.sent.at(-1).type,'placeholder-ready');
    assert.equal(again.sent.at(-1).placeholderKey,first.sent[0].placeholderKey);
    await again.run("handlePlaceholderMessage({type:'placeholder-resume',rideId:'本车',uid:'2',player:3})");
    assert.equal(again.run('placeholderTask.protectedUntil'), protectedUntil);
    again.advance(protectedUntil - again.run('Date.now()') - 1);
    await again.run('checkPlaceholderTask(placeholderTask)');
    assert.deepEqual(operations, []);
    again.advance(1);
    await again.run('checkPlaceholderTask(placeholderTask)');
    await new Promise(setImmediate);
    assert.deepEqual(operations,['自定收尾']);
    again.run('restorePlaceholder()');
    assert.equal(again.run('placeholderTask'),null);
});

for (const failure of ['关闭失败','保存失败','未确认','切号','调度已删除','主目录变更','取消发车']) {
    test('占位交接异常不会执行过期任务或自动上线：' + failure, async () => {
        const storage = new Map(), d = await placeholderDesktop(false, storage);
        await d.declare();
        await d.occupy();
        if (failure === '保存失败') storage.set = () => { throw Error('已满'); };
        if (failure === '关闭失败') d.api.takePlaceholder = async () => { throw Error('已退出'); };
        if (failure === '未确认') {
            d.advance(45000);
            await d.run('step()');
        }
        if (failure === '取消发车') await d.run("handleRideCancel({rideId:'本车',seatUid:'2'})");
        await d.run('ack()');
        if (failure === '切号') d.run("bindCommandAccount('乙')");
        if (failure === '调度已删除') d.run("schedules=[]");
        if (failure === '主目录变更') d.run("getBgiFolderPath = () => '其他目录'");
        d.run('endProtection()');
        d.advance(90*60000);
        await d.run('release()');
        await d.run('placeholderTask && step()');
        assert.equal(d.run('placeholderTask'),null);
        assert.deepEqual(d.operations.filter(x=>x!=='交接3'),[]);
        assert.equal(d.sent.some(m=>m.type==='user-online'),false);
    });
}

test('房主自身留空仍传达逐席通知，重连重发，单席回执不能提前清掉清场通知', async () => {
    const d = await placeholderDesktop(true);
    await d.declare();
    await d.run('ack()');
    await d.put('release',{released:[2]});
    assert.equal(d.sent.at(-1).type,'placeholder-release');
    assert.deepEqual([...d.sent.at(-1).released],[2]);
    d.run('isLoggedIn=socket.connected=false');
    await d.put('release',{released:[2,3],all:true});
    d.run('isLoggedIn=socket.connected=true;restorePlaceholder()');
    await d.run('step()');
    assert.equal(d.sent.at(-1).type,'placeholder-ready');
    await d.run('ack()');
    await d.run('step()');
    assert.equal(d.sent.at(-1).all,true);
    await d.run("ack({request:'placeholder-release',released:[2]})");
    assert.equal(d.run('placeholderTask.release.all'),true);
    await d.run("ack({request:'placeholder-release',all:true})");
    assert.equal(d.run('placeholderTask'),null);
    assert.deepEqual(d.operations,[]);
});

test('发车脚本与主目录不一致不能就绪，就绪后删调度、改目标或改主目录不执行旧任务',async () => {
    const { d, files } = rideDesktop();
    d.run("getBgiFolderPath = () => 'D:/新目录';schedules[0].action.config.jsFolder='D:/旧目录/User/JsScript/ArtifactsGroupPurchasing'");
    await d.run("prepare('错车')");
    assert.equal(d.sent.at(-1).ready,false);
    assert.equal(files.size,0);
    d.run("getBgiFolderPath = () => 'd:/旧目录/'");
    await d.run("prepare('正确')");
    assert.equal(d.sent.at(-1).ready,true);
    for (const change of ['schedules=[]',"schedules[0].action.config.configName='另一个'","getBgiFolderPath=()=> '切换目录'"]) {
        const {d,operations} = rideLaunchDesktop();
        await d.run("prepare('本车')");
        d.run(change);
        await d.run("depart('本车')");
        assert.equal(d.sent.at(-1).success,false);
        assert.deepEqual(operations,[]);
    }
});

test('写入匹配信息和关闭旧 BGI 期间删除调度均会中止发车',async () => {
    const {d} = rideDesktop();
    d.api.writeFile = (_file,_data,done) => { d.run('schedules=[]'); done(); };
    await d.run("prepare('本车')");
    assert.equal(d.sent.at(-1).ready,false);
    const ready = rideLaunchDesktop();
    await ready.d.run("prepare('本车')");
    ready.d.api.closeProcess = async () => { ready.d.run('schedules=[]'); return true; };
    await ready.d.run("depart('本车')");
    assert.equal(ready.d.sent.at(-1).success,false);
    assert.deepEqual(ready.operations,[]);
});

test('占位收尾清理失败或进程未启动时不能回报启动成功',async () => {
    for (const fail of ['清理失败','启动失败']) {
        const d = await placeholderDesktop();
        await d.declare();
        await d.occupy();
        await d.run('ack()');
        d.advance(120000);
        d.run('endProtection()');
        const waited = deferred();
        if (fail === '清理失败') d.api.closeProcess = () => waited.promise;
        else d.api.startProcess = () => waited.promise;
        await d.run('release()');
        const ended = d.run('step()');
        await new Promise(setImmediate);
        assert.equal(d.sent.some(m=>m.type==='placeholder-finished'),false);
        if (fail === '清理失败') waited.resolve(false);
        else waited.reject(Error(fail));
        await ended;
        assert.equal(d.sent.at(-1).type,'placeholder-finished');
        assert.equal(d.sent.at(-1).success,false);
    }
});

test('离场时断线，重启只补结束回执，收到匹配回执后停止重试',async () => {
    const storage = new Map(), d = await placeholderDesktop(false,storage);
    await d.declare();
    await d.occupy();
    await d.run('ack()');
    d.advance(400000);
    d.run('endProtection()');
    await d.run('release()');
    d.run('isLoggedIn=socket.connected=false');
    await d.run('step()');
    assert.equal(d.sent.some(m=>m.type==='placeholder-finished'),false);
    assert.equal(d.operations.filter(x=>x==='自定收尾').length,1);
    const other = desktop(storage,'乙');
    other.run('isLoggedIn=socket.connected=true;restorePlaceholder()');
    assert.equal(other.sent.length,0);
    const back = desktop(storage);
    back.run('isLoggedIn=socket.connected=true;restorePlaceholder()');
    assert.equal(back.run('placeholderTask'),null);
    assert.equal(back.sent.at(-1).type,'placeholder-finished');
    assert.equal(back.sent.at(-1).success,true);
    assert.equal(back.sent.at(-1).dragonName,undefined);
    const ack = {type:'placeholder-ack',request:'placeholder-finished',rideId:'本车',uid:'2',player:3,accepted:true};
    await back.run('handlePlaceholderMessage')({...ack,player:4});
    back.run('processRetryQueue()');
    assert.equal(back.sent.length,2);
    await back.run('handlePlaceholderMessage')(ack);
    back.run('processRetryQueue();restorePlaceholder()');
    assert.equal(back.sent.length,2);
});

test('交接中重载页面继续等同一次关进程，目录变更立即结束占位保护',async () => {
    const storage = new Map(), d = await placeholderDesktop(false,storage);
    const close = deferred();
    d.api.takePlaceholder = () => close.promise;
    await d.declare();
    await d.occupy();
    const original = d.run('ack()');
    const second = desktop(storage);
    second.api.takePlaceholder = d.api.takePlaceholder;
    second.run("isLoggedIn=socket.connected=true;currentRideIdentifier='';getBgiFolderPath=()=> 'D:/模拟';schedules=" + JSON.stringify(d.run('schedules')));
    const restoring = second.run('restorePlaceholder()');
    assert.equal(second.run('placeholderTask.stage'),'taking');
    close.resolve(true);
    await Promise.all([original,restoring]);
    assert.equal(second.run('placeholderTask.stage'),'holding');
    assert.equal(second.run("schedules=[];placeholderBusy()"),false);
    assert.equal(second.run('placeholderTask'),null);
    assert.equal(second.sent.at(-1).type,'placeholder-finished');
});

test('房主正为启用接管的队员等待时，定时任务不得抢占，离场即解除保护',async () => {
    const d = await placeholderDesktop(true);
    await d.declare();
    await d.run('ack()');
    d.run('endProtection()');
    assert.equal(d.run('placeholderBusy()'),false);
    await d.run("ack({type:'placeholder-guard',remainingMs:5400000})");
    assert.equal(d.run("addDragonTask('定时任务')"),false);
    assert.deepEqual(d.operations,[]);
    await d.run("ack({type:'placeholder-guard',remainingMs:0})");
    assert.equal(d.run('placeholderBusy()'),false);
});

test('发车只清前车残留的单条占位指令，保留混合报告与正在写入的新内容',async () => {
    const d = await placeholderDesktop();
    let consumed = 0;
    const command = { 'mojiang-command':true, command:'placeholder-declare', params:{channel:'旧通道',uid:'2',rideIdentifier:'前车'} };
    const snap = () => ({content:JSON.stringify(command),modified:d.run('Date.now()')-1,id:'旧快照'});
    d.api.readCommand = async () => snap();
    d.api.consumeCommand = async (_file,id) => { assert.equal(id,'旧快照'); consumed++; return false; };
    await d.run('step()');
    assert.equal(consumed,1);
    command['command*']='report-gain';
    await d.run('step()');
    assert.equal(consumed,1);
    assert.equal(d.run('placeholderTask.stage'),'declaring');
});

test('真实临时进程与指令文件：逐车核对后仅结束本次子进程，成功记录去重、超时不记成功', {timeout:20000}, async t => {
    const os = require('node:os'), {spawn} = require('node:child_process'), {once} = require('node:events');
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'mojang-handoff-'));
    const folder = path.join(root,'模拟测试'), jsFolder = path.join(folder,'User','JsScript','占位测试');
    const dragonFolder = path.join(folder,'User','OneDragon');
    const processes = [], ipc = new Map();
    // 所有进程均为本测试启动的 Node，不查找或操作机器上任何真实的同名程序。
    t.after(async () => {
        for (const child of processes) {
            if (child.exitCode !== null || child.signalCode !== null) continue;
            const done = once(child,'exit');
            child.kill();
            await done;
        }
        assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
        fs.rmSync(root,{recursive:true,force:true});
    });
    fs.mkdirSync(jsFolder,{recursive:true});
    fs.mkdirSync(dragonFolder,{recursive:true});
    const main = fs.readFileSync(path.join(__dirname,'..','client','main.js'),'utf8');
    const definitions = main.slice(main.indexOf('const configPath ='),main.indexOf("ipcMain.on('get-app-path'")) +
        main.slice(main.indexOf('function commandPath('),main.indexOf('for (const [channel, type, allowed]')) +
        main.slice(main.indexOf('// 关闭进程。'), main.indexOf('// 日志功能'));
    const ctx = vm.createContext({
        fs, path, clientFolder:root, crypto:require('node:crypto'), setTimeout, clearTimeout,
        ipcMain:{on(){},handle:(name,fn)=>ipc.set(name,fn)},
        spawn(exe,args,options) {
            assert.equal(exe,path.join(folder,'BetterGI.exe'));
            assert.deepEqual(Array.from(args),['startOneDragon','联机']);
            assert.equal(options.cwd,folder);
            const child=spawn(process.execPath,['-e','setTimeout(()=>{},25000)'],{cwd:folder,stdio:'ignore',windowsHide:true});
            processes.push(child);
            return child;
        }
    });
    const invoke = (name,data) => ipc.get(name)(null,data);
    fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({bgiFolder:folder,schedules:[
        {trigger:{type:'trigger-ride'},action:{config:{jsFolder}}}
    ]}));
    vm.runInContext(definitions+'\nloadDesktopPermissions()',ctx);
    const command = path.join(jsFolder,'command.json');
    fs.writeFileSync(command,'{"command":"placeholder-declare"}');
    const snap = invoke('read-command',command);
    fs.writeFileSync(command,'{"command":"placeholder-ready"}');
    assert.equal(invoke('consume-command',{file:command,id:snap.id}),false);
    assert.equal(invoke('consume-command',{file:command,id:invoke('read-command',command).id}),true);
    assert.equal(fs.readFileSync(command,'utf8'),'{}');
    assert.throws(()=>invoke('read-command',path.join(root,'command.json')),/不属于/);
    const task = { folder,jsFolder,channel:randomUUID(),uid:'100000002',rideId:'测试车',player:3,
        dragonName:'我的收尾',startedAt:Date.now(),reason:'released' };
    const matchFile = path.join(jsFolder,'匹配信息.json');
    const match = {myPosition:'2',placeholderChannel:task.channel,onlineInfo:{uid:task.uid,rideIdentifier:task.rideId,gameName:'乙'}};
    fs.writeFileSync(matchFile,JSON.stringify(match));
    const dragonFile = path.join(dragonFolder,task.dragonName+'.json');
    fs.writeFileSync(dragonFile,JSON.stringify({Name:'另一个'}));
    const start = channel=>invoke('start-dragon',{name:'联机',folder,channel});
    await start(randomUUID());
    await start(task.channel);
    assert.throws(()=>invoke('take-placeholder',task),/未找到/);
    fs.writeFileSync(dragonFile,'\uFEFF'+JSON.stringify({Name:task.dragonName}));
    for (const change of [{uid:'别的UID'},{channel:randomUUID()},{rideId:'旧车'},{dragonName:'../不允许'},{jsFolder:root}]) {
        assert.throws(()=>invoke('take-placeholder',{...task,...change}));
    }
    assert.equal(processes.every(child=>!child.killed),true);
    const first=invoke('take-placeholder',task);
    assert.equal(invoke('take-placeholder',task),first);
    assert.equal(await first,true);
    assert.equal(processes[0].killed,false);
    assert.equal(processes[0].exitCode,null);
    assert.equal(processes[1].killed,true);
    assert.equal(await invoke('take-placeholder',task),true);
    const recordFile=path.join(jsFolder,'records','乙.json');
    assert.equal(fs.existsSync(recordFile),false);
    invoke('finish-placeholder',{...task,reason:'timeout'});
    assert.equal(fs.existsSync(recordFile),false);
    for(let i=0;i<2;i++) assert.equal(invoke('finish-placeholder',task).recordError,false);
    const records=JSON.parse(fs.readFileSync(recordFile,'utf8')).todayRecords;
    assert.equal(records.length,1);
    assert.deepEqual(records[0].onlineInfo,match.onlineInfo);
    assert.equal(records[0].isHost,false);
    assert.equal(records[0].isCrash,false);
    // 同名另一 UID 即使具有相同车次标识，也不能挡住当前席位写入。数字和文本 UID 属于同一席位。
    const another = {...task, uid:'100000009'};
    fs.writeFileSync(matchFile, JSON.stringify({...match,onlineInfo:{...match.onlineInfo, uid:another.uid}}));
    assert.equal(invoke('finish-placeholder',another).recordError,false);
    fs.writeFileSync(matchFile, JSON.stringify({...match,onlineInfo:{...match.onlineInfo, uid:Number(another.uid)}}));
    assert.equal(invoke('finish-placeholder',another).recordError,false);
    const both = JSON.parse(fs.readFileSync(recordFile,'utf8')).todayRecords;
    assert.deepEqual(both.map(entry => String(entry.onlineInfo.uid)), [task.uid,another.uid]);
    const next=randomUUID();
    fs.writeFileSync(matchFile,JSON.stringify({...match,placeholderChannel:next}));
    assert.throws(()=>invoke('finish-placeholder',task),/已变更/);
    await start(next);
    await assert.rejects(invoke('take-placeholder',{...task,channel:next,startedAt:Date.now()-45001}),/交接超时/);
    assert.equal(processes[2].killed,false);
});

function desktopConnection() {
    const d = desktop();
    d.run("socket=null; const hooks={}; io=()=>({connected:true,on:(id,fn)=>{hooks[id]=fn},emit:(_id,msg)=>sent.push(msg)});"+
        "const getInput=document.getElementById;document.getElementById=id=>{const node=getInput(id);node.value??='';return node};"+
        "document.getElementById('login-account').value='甲';startConnection();enterMainApp=saveConfig=()=>{};hooks.message({type:'login-success',accountId:'甲'});"+
        "updateOnlineList=()=>{};updateRoomsDisplay=()=>{};"+
        "const roomList=['甲房','乙房'].map(room=>({uid:'1',username:'用户',room,isCurrentSocket:true,memberOnly:true,notHost:true}));"+
        "roomList.push({...roomList[0],uid:'2'},{...roomList[0],uid:'3',isCurrentSocket:false});"+
        "const snapshotRooms=items=>hooks.message({type:'rooms-status',data:[],allOnlineItems:items});"+
        "const disconnect=()=>{socket.connected=false;hooks.disconnect('模拟断网')};"+
        "const recover=()=>{isLoggedIn=socket.connected=true;recoverOnlineUsers()}");
    return d;
}

test('重连先恢复同 UID 可当房主的房间，保留其他 UID 位置和仅队员顺序', async () => {
    const d = desktopConnection();
    await d.run("snapshotRooms([roomList[0],roomList[2],roomList[1],{...roomList[0],room:'主房',notHost:false,memberOnly:false}])");
    d.run('disconnect();recover();recover()');
    assert.deepEqual(d.sent.filter(m => m.type === 'user-online').map(m => [m.uid,m.room,m.notHost,m.memberOnly]),
        [['1','主房',false,false],['2','甲房',true,true],['1','甲房',true,true],['1','乙房',true,true]]);
    assert.equal(d.run('reconnectOnlineUsers.length'),0);
});

for(const when of ['断网前回执未到','断网期间','收到回执但快照未到']) {
    test('手工下线只排除所选 UID 和房间，断线重连不反向上线：'+when,async()=>{
        const d=desktopConnection();
        await d.run('snapshotRooms(roomList)');
        if (when==='断网期间') d.run('disconnect()');
        d.run("goOffline('1','甲房')");
        if(when==='断网前回执未到') await d.run('snapshotRooms(roomList)');
        if(when==='收到回执但快照未到') await d.run("hooks.message({type:'user-offline-success',data:{uid:'1',room:'甲房'}})");
        if(when!=='断网期间') d.run('disconnect()');
        d.run('recover();recover()');
        assert.deepEqual(d.sent.filter(m=>m.type==='user-online').map(m=>[m.uid,m.room,m.memberOnly]),[['1','乙房',true],['2','甲房',true]]);
        assert.equal(d.sent.filter(m=>m.type==='user-offline').length,when==='断网期间'?0:1);
    });
}

test('下线后明确再次上线可恢复同一房间，切换账号清空取消意图',async()=>{
    const d=desktopConnection();
    await d.run('snapshotRooms(roomList)');
    d.run("goOffline('1','甲房');sendMessageToServer({type:'user-online',uid:'1',room:'甲房',username:'用户'})");
    await d.run('snapshotRooms(roomList)');
    d.run('disconnect();recover()');
    assert.equal(d.sent.filter(m=>m.type==='user-online'&&m.uid==='1'&&m.room==='甲房').length,2);
    d.run("goOffline('1','甲房');bindCommandAccount('乙')");
    assert.equal(d.run('reconnectOnlineUsers.length'),0);
});

test('团购手动和自动更新安装到读到版本的同一目录，缺失全部清单时仍允许首次安装',async()=>{
    for (const mode of ['手动','启动','首次']) {
        const d=desktopConnection(), installed=[];
        d.api.getFileContent=async file=>{
            if (mode==='首次' || file!=='目录乙/manifest.json') throw Error('未找到');
            return JSON.stringify({version:'2.7.0'});
        };
        d.api.installUpdate=async options=>installed.push(options.folder);
        d.run("groupFolders=()=>['目录甲','目录乙'];closeVersionCheckModal=showMainApp=()=>{}; startupGroupUpdateAllowed=true;setTimeout=fn=>{fn();return 1}");
        if (mode==='启动') await d.run("handleVersionInfo({data:{version:VERSION,groupPurchasingVersion:'2.8.0'}})");
        else await d.run('downloadGroupUpdate()');
        assert.deepEqual(installed,[mode==='首次'?'目录甲':'目录乙']);
    }
});

test('更新检查期间换目录，不能安装到新目录或已删除的旧目录',async()=>{
    const d=desktop(), checked=deferred(), installed=[];
    d.api.getFileContent=()=>checked.promise;
    d.api.installUpdate=async options=>installed.push(options.folder);
    d.run("groupFolders=()=>['目录甲','目录乙'];closeVersionCheckModal=()=>{}");
    const job=d.run('downloadGroupUpdate()');
    d.run("groupFolders=()=>['目录丙']");
    checked.resolve(JSON.stringify({version:'2.7.0'}));
    assert.equal((await job).success,false);
    assert.deepEqual(installed,[]);
});

test('主进程在下载或预解压期间移除团购目录，不会提交安装',async()=>{
    const {EventEmitter}=require('node:events');
    const main=fs.readFileSync(path.join(__dirname,'..','client','main.js'),'utf8');
    const start=main.indexOf("ipcMain.handle('install-update'");
    const handler=main.slice(start,main.indexOf('\n});',start)+4);
    for(const step of ['下载后','解压后','正常']) {
        const noop=()=>{},folder=path.resolve('模拟团购'), writes=[], child=new EventEmitter();
        let install, configured=true, spawned=false;
        const ctx=vm.createContext({
            ipcMain:{handle(_channel,fn){install=fn;}},app:{isPackaged:true},clientFolder:folder,
            activeUpdate:null,path,AbortController,releaseOrigin:'模拟',os:{tmpdir:()=>folder},
            validPath:path.isAbsolute,key:f=>f,canUpdateGroup:dir=>configured && dir===folder,
            fetch:async()=>({ok:true,headers:{get:()=>0}}),require:()=>({Readable:{fromWeb:()=>new EventEmitter()}}),
            pipeline:async()=>{if(step==='下载后')configured=false;},
            spawn:()=>{spawned=true;return child;},
            setInterval(fn){queueMicrotask(()=>{if(step==='解压后')configured=false;fn();child.emit('exit',0);});},
            clearInterval:noop,fs:{existsSync:()=>true,createWriteStream:noop,writeFileSync:file=>writes.push(path.extname(file)),
                promises:{mkdtemp:async()=>folder,mkdir:noop,unlink:async()=>{},rmdir:async()=>{}}}
        });
        vm.runInContext(handler,ctx);
        const job=install({sender:{isDestroyed:()=>true}},{id:'测试',kind:'groupPurchasing',folder});
        if(step==='正常') await job;
        else await assert.rejects(job,/目录已变更|已取消更新/);
        assert.equal(spawned,step!=='下载后');
        assert.deepEqual(writes,step==='正常'?['.commit']:step==='解压后'?['.cancel']:[]);
    }
});

test('混合车次指令逐条判断，后附报告不改变控制动作的车次，独立报告保留',async()=>{
    for(const reverse of [true,false]){
        const d=desktop();
        d.snapshot('多车');
        d.reconnect();
        d.run("const executed=[];addDragonTask=name=>{executed.push(name);return true}");
        const parts=[
            ['start-dragon',{dragonName:'旧收尾',rideIdentifier:'旧车'}],
            ['start-dragon',{dragonName:'新收尾',rideIdentifier:'车一'}],
            ['start-dragon',{dragonName:'归属不明'}],
            ['report-gain',{gameAccount:'旧账号',rideIdentifier:'旧车',reportId:'旧报告',expGain:10}],
            ['report-gain',{gameAccount:'新账号',rideIdentifier:'车一',reportId:'新报告',expGain:20}]
        ];
        const data={'mojiang-command':true};
        (reverse?parts.reverse():parts).forEach(([type,params],i)=>{data['command'+'*'.repeat(i)]=type;data['params'+'*'.repeat(i)]=params;});
        d.run('text=>{snapshot.content=text}')(JSON.stringify(data));
        await d.consume();
        for(let i=0;i<4;i++){d.advance(500);d.run('drainFileControls()');}
        assert.deepEqual([...d.run('executed')],['新收尾']);
        assert.deepEqual(d.sent.map(m=>m.reportId).sort(),['新报告','旧报告'].sort());
    }
});

test('服务器返回的可用房间同步到手动上线与调度，刷新保留仍可用的选择',async()=>{
    const d=desktopConnection();
    const update=rooms=>d.run('hooks.message')({type:'available-rooms',data:rooms});
    const selects=['online-room','schedule-online-room'].map(id=>d.run('id=>document.getElementById(id)')(id));
    await update(['大澡堂','候补房']);
    for(const select of selects){
        assert.deepEqual(select.children.map(o=>o.value),['大澡堂','候补房']);
        select.value='候补房';
    }
    await update(['新房','候补房']);
    for(const select of selects) assert.equal(select.value,'候补房');
    await update([]);
    for(const select of selects) assert.deepEqual(select.children.map(o=>o.value),['大澡堂']);
});

test('手机触发常驻程序在 spawn 后即获成功回执，启动失败与脚本退出失败均如实返回',async()=>{
    const {EventEmitter}=require('node:events');
    const main=fs.readFileSync(path.join(__dirname,'..','client','main.js'),'utf8');
    const ipc=main.slice(main.indexOf("ipcMain.handle('execute-file'"),main.indexOf('// 关闭进程',main.indexOf("ipcMain.handle('execute-file'")));
    for (const ext of ['.exe','.EXE','.cmd','.ps1','启动失败.exe']) {
        const file=path.resolve('模拟'+ext), child=new EventEmitter(), d=desktop();
        let execute;
        child.unref=()=>{};
        vm.runInNewContext(ipc,{ipcMain:{handle(_name,fn){execute=fn;}},path,key:f=>f,validPath:path.isAbsolute,
            selectedFiles:new Set([file]),spawn:()=>child});
        d.api.executeFile=value=>execute(null,value);
        d.reconnect();
        d.run('value=>{schedules=[{id:"应用",name:"测试",trigger:{type:"manual"},action:{type:"execute-file",config:{filePath:value}}}]}')(file);
        const call=d.run("handleMobileControlCommand('execute-schedule',{scheduleId:'应用',targetSocketId:'手机',requestId:'本次'},'本次')");
        if(ext.startsWith('启动失败')) child.emit('error',Error('模拟启动失败'));
        else child.emit('spawn');
        await new Promise(setImmediate);
        const script=['.cmd','.ps1'].includes(ext);
        assert.equal(d.sent.length,script?0:1);
        child.emit('exit',1);
        await call;
        assert.equal(d.sent.length,1);
        assert.equal(d.sent[0].success,ext==='.exe'||ext==='.EXE');
        assert.equal(d.sent[0].requestId,'本次');
        if(d.sent[0].success) assert.match(d.sent[0].resultMessage,/已启动/);
    }
});

test('同账号重启时原调度或目录失效，只补占位结束回执，不把执行权交给另一个账号', async () => {
    const original = new Map(), first = await placeholderDesktop(false, original);
    await first.declare();
    await first.occupy();
    await first.run('ack()');
    const saved = JSON.parse(original.get('mojang-placeholder-v1'));
    const config = JSON.stringify(first.run('schedules'));
    for (const stage of ['holding', 'taking']) {
        for (const change of ["getBgiFolderPath=()=> '新路径'", "schedules=[]",
            "schedules[0].action.config.configName='新联机'", "currentRideIdentifier='后车'"]) {
            const storage = new Map(original);
            storage.set('mojang-placeholder-v1', JSON.stringify({ ...saved, stage }));
            const other = desktop(storage, '乙');
            other.run('isLoggedIn=socket.connected=true; restorePlaceholder()');
            assert.equal(other.sent.length, 0);
            assert.ok(storage.get('mojang-placeholder-v1'));
            const again = desktop(storage);
            again.advance(400000);
            again.run("isLoggedIn=socket.connected=true; currentRideIdentifier=''; getBgiFolderPath=()=> 'D:/模拟'; schedules=" +
                config + ';' + change + ';restorePlaceholder()');
            assert.equal(again.run('placeholderTask'), null);
            assert.equal(storage.get('mojang-placeholder-v1'), '');
            assert.equal(again.sent.length, 1);
            const end = again.sent[0];
            assert.equal(end.type, 'placeholder-finished');
            assert.equal(end.success, false);
            assert.equal(end.uid, saved.uid);
            assert.equal(end.placeholderKey, saved.key);
            assert.equal(end.rideId, saved.rideId);
            assert.equal(JSON.parse(storage.get('mojang-placeholder-v1-ends')).length, 1);
            again.run('processRetryQueue()');
            assert.equal(again.sent[1].type, 'placeholder-finished');
            await again.run('handlePlaceholderMessage')({ ...end, type: 'placeholder-ack', request: end.type, accepted: true });
            again.run('processRetryQueue()');
            assert.equal(again.sent.length, 2);
        }
    }
});

test('普通调度与占位轮询无论谁先读取，清场通知与收益均不丢失，单独轮询不清空普通指令', async () => {
    for (const first of ['调度', '轮询']) {
        const storage = new Map(), d = await placeholderDesktop(true, storage);
        await d.declare();
        await d.run('ack()');
        const task = d.run('placeholderTask');
        const file = task.jsFolder.replaceAll('/', '\\') + '\\command.json';
        const params = { channel:task.channel, uid:task.uid, rideIdentifier:task.rideId, released:[2,3], all:true };
        let snapshot = { id:'混合收尾', modified:d.run('Date.now()'), content:JSON.stringify({
            'mojiang-command':true, command:'report-gain',
            params:{ reportId:'本车收益', rideIdentifier:task.rideId, gameAccount:'甲', expGain:15 },
            placeholderRelease:params
        }) };
        d.api.readCommand = async () => snapshot;
        d.api.consumeCommand = async (_file, id) => {
            if (snapshot?.id !== id) return false;
            assert.equal(JSON.parse(storage.get('mojang-placeholder-v1')).release.all, true);
            snapshot = null;
            return true;
        };
        if (first === '轮询') {
            await d.run('step()');
            assert.ok(snapshot);
        }
        assert.equal(await d.run('consumeFileCommand')(file, snapshot), true);
        await d.run('step()');
        assert.equal(snapshot, null);
        assert.equal(d.sent.filter(m=>m.type==='report-gain').length, 1);
        const releases=d.sent.filter(m=>m.type==='placeholder-release');
        assert.equal(releases.length, 1);
        assert.deepEqual([...releases[0].released],[2,3]);
        assert.equal(releases[0].all,true);
        await d.run("ack({request:'placeholder-release',all:true})");
        assert.equal(d.run('placeholderTask'),null);
    }
});

test('房主拒绝错目录、错车、错通道或跳席通知，存储不足时仍能实时转发正确通知', async () => {
    const storage = new Map(), d = await placeholderDesktop(true, storage);
    await d.declare();
    await d.run('ack()');
    const task = d.run('placeholderTask');
    const release = {channel:task.channel, uid:task.uid, rideIdentifier:task.rideId, released:[2], all:true};
    const file = task.jsFolder + '/command.json';
    const remember = d.run('rememberHostRelease');
    remember('其他/command.json','无效',release);
    for (const change of [{uid:'其他'},{rideIdentifier:'旧车'},{channel:'错误'},{released:[3]}]) {
        remember(file,'无效',{...release,...change});
    }
    assert.equal(task.release,undefined);
    storage.set=()=>{throw Error('空间已满');};
    await d.put('release',{released:[2],all:true});
    assert.equal(d.sent.at(-1).type,'placeholder-release');
    assert.equal(d.sent.at(-1).all,true);
    assert.equal(d.run('placeholderTask.stage'),'host');
    assert.ok(d.logs.some(entry=>entry.msg.includes('房主占位状态保存失败')));
});

test('第35分钟到位的队员与房主，重启后仍保留最后五分钟的保护', async () => {
    for (const host of [false,true]) {
        const storage = new Map(), first=await placeholderDesktop(host,storage);
        await first.declare();
        first.advance(35*60000);
        if (!host) await first.occupy();
        await first.run('ack()');
        if (host) await first.run("ack({type:'placeholder-guard',remainingMs:5400000})");
        const again=desktop(storage);
        const until=first.run(host?'placeholderTask.guardUntil':'placeholderTask.deadline');
        again.advance(until - again.run('Date.now()') - 5*60000);
        again.run("isLoggedIn=socket.connected=true;currentRideIdentifier='';getBgiFolderPath=()=> 'D:/模拟';schedules=" +
            JSON.stringify(first.run('schedules')) + ';restorePlaceholder()');
        assert.equal(again.run('placeholderBusy()'),true);
        await again.run('checkPlaceholderTask(placeholderTask)');
        assert.equal(again.sent.at(-1).type,'placeholder-ready');
        if (!host) assert.equal(again.sent.at(-1).remainingMs,5*60000);
        assert.equal(again.run('placeholderBusy()'),true);
    }
});

// 每次启动使用新的页面和相同的开关设置，用共享存储模拟更新后重新启动。
async function clientUpdateDesktop(storage = new Map()) {
    const d = desktop(storage), installed = [];
    let config = {autoUpdateClient:true};
    d.api.getAppPath = () => '模拟目录';
    d.api.readFile = (_file, done) => done(null, JSON.stringify(config));
    d.api.writeFile = (_file, data, done) => { config = JSON.parse(data); done(null, true); };
    d.api.installUpdate = async ({kind}) => installed.push(kind);
    d.run(`
        const lookup = document.getElementById;
        document.getElementById = id => {
            const node = lookup(id);
            node.value ??= '';
            node.addEventListener = (name, fn) => { node[name] = fn; };
            return node;
        };
        document.querySelector = () => null;
        window.close = () => {};
        window.onload();
        const option = lookup('auto-update-client');
        const pending = (startedAt = new Date(Date.now()).toISOString()) => {
            localStorage.setItem(CLIENT_UPDATE_STATE_KEY, JSON.stringify({targetVersion:'99.0.0', startedAt}));
        };
        isLoggedIn = socket.connected = true;
        socket.on = socket.off = showMainApp = () => {};
        const checkClient = async version => {
            await enterMainApp();
            if (startupUpdateCheck) {
                await startupUpdateCheck.callback({type:'version-check-result', data:{version}});
            }
        };
    `);
    await d.run('window.mojangStartup');
    return { ...d, installed, check: () => d.run("checkClient('99.0.0')") };
}

test('同版本回滚后 5 分钟内不重复安装，重新登录不延长冷却，到期可重试', async () => {
    const storage = new Map(), first = await clientUpdateDesktop(storage);
    await first.check();
    assert.deepEqual(first.installed, ['main']);
    const original = first.run('readClientUpdateState()');
    assert.equal(original.targetVersion, '99.0.0');

    const retry = await clientUpdateDesktop(storage);
    retry.advance(Date.parse(original.startedAt) - retry.run('Date.now()') + 299999);
    await retry.check();
    assert.deepEqual(retry.installed, []);
    assert.equal(retry.run('readClientUpdateState().startedAt'), original.startedAt);
    assert.ok(retry.logs.some(item => item.msg.includes('1 秒后重新登录可重试')));
    retry.advance(1);
    await retry.check();
    assert.deepEqual(retry.installed, ['main']);
});

test('取消勾选不清除记录，重新勾选保存配置并解除同版本冷却', async () => {
    const d = await clientUpdateDesktop();
    d.run('pending()');
    await d.run('option.checked = false; option.change()');
    await d.check();
    assert.equal(d.run('option.checked'), false);
    assert.equal(d.run('readClientUpdateState().targetVersion'), '99.0.0');
    await d.run('option.checked = true; option.change()');
    assert.equal(d.run('readClientUpdateState()'), null);
    assert.deepEqual(d.installed, []);
    await d.check();
    assert.deepEqual(d.installed, ['main']);
});

test('更新目标更换、已安装成功或旧记录时间无效时不沿用冷却', async () => {
    for (const setup of [
        "markClientUpdatePending('98.0.0')", "pending(null)",
        "pending('无效')", "pending(new Date(Date.now() + 60000).toISOString())"
    ]) {
        const d = await clientUpdateDesktop();
        d.run(setup);
        await d.check();
        assert.deepEqual(d.installed, ['main'], setup);
    }
    const updated = await clientUpdateDesktop();
    await updated.run('markClientUpdatePending(VERSION); checkClient(VERSION)');
    assert.equal(updated.run('readClientUpdateState()'), null);
    assert.deepEqual(updated.installed, []);
});

test('下载失败未交接给更新器时不进入冷却，冷却中仍可手动更新', async () => {
    const d = await clientUpdateDesktop();
    const install = d.api.installUpdate;
    d.api.installUpdate = async () => { throw Error('模拟下载失败'); };
    await d.check();
    assert.equal(d.run('readClientUpdateState()'), null);
    d.api.installUpdate = install;
    d.run("pending(); lookup('version-check-modal').style.display = 'flex'");
    await d.check();
    assert.deepEqual(d.installed, []);
    await d.run("lookup('update-button').onclick()");
    assert.deepEqual(d.installed, ['main']);
});

function startupDesktop() {
    const d = desktopConnection();
    d.run(`
        const updateTimers = new Map(), versionListeners = new Set();
        setTimeout = (fn, ms) => { const id=Symbol(); updateTimers.set(id,{fn,ms}); return id; };
        clearTimeout = id => updateTimers.delete(id);
        socket.on = (_name,fn) => versionListeners.add(fn);
        socket.off = (_name,fn) => versionListeners.delete(fn);
        const replyVersion = {type:'version-check-result',data:{version:VERSION,groupPurchasingVersion:'2.9.2'}};
        startupGroupUpdateAllowed = true;
        groupFolders = () => ['本机目录'];
        showMainApp = () => logs.push({msg:'进入主界面'});
        showUpdateUI();
        setupAutoUpdateListener();
        const versionHandler = startupUpdateCheck.callback;
        const expireCheck = updateTimers.get(startupUpdateCheck.timer).fn;
    `);
    return d;
}

for (const change of ['注销','切号','断线']) {
    test('等待版本期间' + change + '，移除原连接监听，忽略延迟版本和超时', async () => {
        const d=startupDesktop();
        if (change==='断线') d.run('disconnect()');
        else changeDesktopOwner(d, change);
        assert.equal(d.run('startupUpdateCheck'),null);
        assert.equal(d.run('versionListeners.size'),0);
        assert.equal(d.run('[...updateTimers.values()].some(item=>item.ms===10000)'),false);
        assert.equal(d.run("document.getElementById('login-update-progress').style.display"),'none');
        d.run('expireCheck()');
        await d.run('versionHandler(replyVersion)');
        assert.equal(d.logs.some(row=>row.msg==='进入主界面'),false);
    });

    test('读取本地清单期间' + change + '，旧请求不安装、不累计次数、不进入新账号主页', async () => {
        const d=startupDesktop(), manifest=deferred(), installed=[];
        d.api.getFileContent=()=>manifest.promise;
        d.api.installUpdate=async options=>installed.push(options.folder);
        const checking=d.run('versionHandler(replyVersion)');
        assert.equal(d.run('versionListeners.size'),0);
        if (change==='断线') d.run('disconnect();socket={connected:true};isLoggedIn=true');
        else changeDesktopOwner(d, change);
        manifest.resolve(JSON.stringify({version:'2.7.0'}));
        await checking;
        assert.deepEqual(installed,[]);
        assert.equal(d.run('autoUpdateGroupCount'),0);
        assert.equal(d.run('[...updateTimers.values()].some(item=>item.ms===1000)'),false);
    });
}

test('启动自动下载期间断开只取消本次任务，不让旧回调再次进入主页', async () => {
    const d=startupDesktop(), download=deferred(), cancelled=[];
    let target;
    d.api.getFileContent=async()=>JSON.stringify({version:'2.7.0'});
    d.api.installUpdate=options=>{target=options;return download.promise;};
    d.api.cancelUpdate=async id=>{cancelled.push(id);download.reject(Error('已取消更新'));};
    const checking=d.run('versionHandler(replyVersion)');
    await new Promise(setImmediate);
    assert.equal(target.folder,'本机目录');
    d.run('disconnect();cancelStartupUpdate()');
    await checking;
    assert.deepEqual(cancelled,[target.id]);
    assert.equal(d.run('currentDownloadController'),null);
    assert.equal(d.run('[...updateTimers.values()].some(item=>item.ms===1000)'),false);
});

test('正常版本回执和超时只完成一次，切换账号后旧延时不会打开新账号主页', async () => {
    const d=startupDesktop();
    d.api.getFileContent=async()=>JSON.stringify({version:'2.9.2'});
    await d.run('versionHandler(replyVersion)');
    d.run('expireCheck()');
    changeDesktopOwner(d,'切号');
    d.run('for (const t of updateTimers.values()) if(t.ms === 1000) t.fn();');
    assert.equal(d.logs.some(row=>row.msg==='进入主界面'),false);
    const fresh=startupDesktop();
    fresh.run('expireCheck();expireCheck()');
    await fresh.run('versionHandler(replyVersion)');
    assert.equal(fresh.logs.filter(row=>row.msg==='进入主界面').length,1);
});

test('首位队员尚未接管时普通任务可替换房主 BGI，并在关闭前撤回本车声明', async () => {
    const d = await placeholderDesktop(true);
    await d.declare();
    await d.run('ack()');
    d.advance(125000);
    d.run('endProtection()');
    d.api.closeProcess = async name => {
        assert.equal(d.sent.at(-1).type,'placeholder-finished');
        assert.equal(d.sent.at(-1).player,1);
        assert.equal(d.sent.at(-1).success,false);
        d.operations.push(name);
        return true;
    };
    assert.equal(d.run("addDragonTask('日常任务')"),true);
    await new Promise(setImmediate);
    assert.deepEqual(d.operations,['BetterGI.exe','日常任务']);
    assert.equal(d.run('placeholderTask'),null);
    assert.equal(d.run('pendingPlaceholderEnds.size'),1);
    await d.run("ack({request:'placeholder-finished'})");
    assert.equal(d.run('pendingPlaceholderEnds.size'),0);
});

test('已确认清场时房主后续任务正常启动，断网后先重发真实清场通知', async () => {
    const d = await placeholderDesktop(true);
    await d.declare();
    await d.run('ack()');
    d.advance(125000);
    d.run('endProtection();socket.connected=isLoggedIn=false');
    await d.put('release',{released:[2],all:true});
    assert.equal(d.run("addDragonTask('联机后')"),true);
    await new Promise(setImmediate);
    assert.deepEqual(d.operations,['BetterGI.exe','联机后']);
    assert.equal(d.run('placeholderTask.release.all'),true);
    d.run('socket.connected=isLoggedIn=true;restorePlaceholder()');
    await d.run('step()');
    await d.run('ack()');
    await d.run('step()');
    assert.equal(d.sent.at(-1).type,'placeholder-release');
    await d.run("ack({request:'placeholder-release',all:true})");
    assert.equal(d.run('placeholderTask'),null);
    assert.equal(d.sent.some(m=>m.type==='placeholder-finished'),false);
});

test('断线时房主只确认原2P后关闭 BGI，重启补发已确认的席位，不冒充全部清场', async () => {
    for (const all of [false, true]) {
        const storage=new Map(), d=await placeholderDesktop(true,storage);
        await d.declare();
        await d.run('ack()');
        d.advance(210000);
        d.run('endProtection();socket.connected=isLoggedIn=false');
        await d.put('release',{ released:[2], all, abnormal:true });
        if (all) d.run('stopAccountTasks()');
        else await d.run('closeBGI()');
        assert.equal(d.run('placeholderTask'),null);
        const again=desktop(storage);
        again.run('isLoggedIn=socket.connected=true;restorePlaceholder()');
        const [end]=again.sent;
        assert.equal(end.type,'placeholder-finished');
        assert.equal(end.player,1);
        assert.deepEqual([...end.released],[2]);
        assert.equal(end.all,all);
        assert.equal(end.abnormal,true);
        assert.equal(end.channel,undefined);
        await again.run('handlePlaceholderMessage')({ ...end,type:'placeholder-ack',request:end.type,accepted:true });
        again.run('processRetryQueue()');
        assert.equal(again.sent.length,1);
    }
});

test('盗罐资格提示随只当地主选项变化，不重复查询或显示本车次数',async()=>{
    const d=await jarDesktop({host:true});
    const field=d.run('id=>document.getElementById(id)');
    const check=field('not-host'),hint=field('jar-quota'),status=field('jar-status');
    field('online-uid').value='100000001';
    field('online-room').value='罐';
    check.dataset={};
    d.run("roomCatalog={罐:{type:'jar'}};syncJarOptions(true)");
    const query=d.sent.at(-1);
    await d.reply(query,{count:2,activated:true,host:true,member:true});
    assert.match(hint.textContent,/2\/6.*可当队员/);
    check.checked=true;
    d.run('syncJarOptions()');
    assert.match(hint.textContent,/仅当地主/);
    assert.equal(d.sent.length,1);
    await d.poll('running');
    assert.match(status.textContent,/地主不跟跑/);
    assert.doesNotMatch(status.textContent,/今日/);
    d.advance(10000);
    d.run('syncJarOptions()');
    await d.reply(d.sent.at(-1),{count:2,activated:true,used:true,member:true,host:false});
    assert.match(hint.textContent,/已当地主.*暂不能当地主/);
    d.advance(10000);
    d.run('syncJarOptions()');
    await d.reply(d.sent.at(-1),{count:6,used:true,host:false,member:false});
    assert.match(hint.textContent,/6\/6.*次数已满/);
    field('online-room').value='团购';
    d.run('syncJarOptions(true)');
    assert.equal(hint.textContent,'');
    assert.equal(check.checked,false);
});

test('本车轮询立即更新同 UID 资格，迟到查询和其他 UID 不覆盖当前显示',async()=>{
    const d=await jarDesktop({host:true});
    const field=d.run('id=>document.getElementById(id)');
    const hint=field('jar-quota'),status=field('jar-status');
    field('online-room').value='罐';
    field('online-uid').value='100000001';
    field('not-host').checked=true;
    d.run("roomCatalog={罐:{type:'jar'}};syncJarOptions()");
    const old={count:2,activated:true,host:true,member:true,used:false};
    await d.reply(d.sent.at(-1),{...old,serverNow:1000});
    assert.match(hint.textContent,/2\/6.*仅当地主/);
    const poll=async(serverNow,count)=>{
        d.advance(3000);
        await d.cycle();
        await d.reply(d.sent.findLast(m=>m.action==='poll'),{
            serverNow,count,activated:true,host:false,member:true,used:true,jar:{phase:'running',stages:[]}
        });
    };
    await poll(4000,2);
    assert.match(hint.textContent,/2\/6.*已当地主.*暂不能当地主/);
    d.advance(8000);
    d.run('syncJarOptions()');
    const late=d.sent.at(-1);
    assert.equal(late.action,'query');
    await poll(15000,3);
    await d.reply(late,{...old,serverNow:12000});
    assert.match(hint.textContent,/3\/6.*已当地主/);
    assert.doesNotMatch(status.textContent,/今日/);
    field('online-uid').value='100000002';
    d.run('syncJarOptions()');
    await d.reply(d.sent.at(-1),{...old,uid:'100000002',count:1,serverNow:16000});
    await poll(18000,3);
    assert.match(hint.textContent,/1\/6.*仅当地主/);
    assert.match(status.textContent,/100000001.*今日 3\/6/);
    d.run("bindCommandAccount('乙')");
    assert.equal(hint.textContent,'');
    assert.equal(status.textContent,'');
});

async function jarDesktop({storage=new Map(),host=false,reverse=false,restore=false}={}) {
    const d=desktop(storage), actions=[], rows=new Map(), output=new Map();
    const jsFolder='D:/模拟/User/JsScript/ArtifactsJarRaiding';
    const uid='100000001';
    d.api.jarInbox=async()=>[...rows.values()].filter(r=>r.folder===jsFolder);
    d.api.consumeCommand=async(file,id)=>rows.get(file)?.id===id && rows.delete(file);
    d.api.readCommand=async file=>rows.get(file);
    d.api.writeFile=(file,value,callback)=>{output.set(file,JSON.parse(value));callback(null,true);};
    d.api.takePlaceholder=async task=>{actions.push('接管'+task.rideId);return true;};
    d.api.finishPlaceholder=async task=>{actions.push('复核'+task.rideId);return {};};
    d.api.closeProcess=async name=>{actions.push(name);return true;};
    d.api.startProcess=async(_exe,args)=>{actions.push(args[1]);return 1234;};
    d.api.listImageMetadata=async()=>({success:true,files:[]});
    d.api.checkRideSetup=async setup=>{
        assert.equal(setup.jsFolder.endsWith('ArtifactsJarRaiding'),setup.roomType==='jar');
        return '';
    };
    d.run(`
        let cycle;
        setTimeout=fn=>{if(fn.name==='cycle')cycle=fn;return 1;};
        socket.connected=isLoggedIn=fileWatcherState.isRunning=true;
        getBgiFolderPath=()=>'D:/模拟';
        const trigger=roomType=>({id:roomType,trigger:{type:'trigger-ride',config:{uid:'100000001',username:'甲',roomType}},
            action:{type:'start-online-dragon',config:{configName:roomType==='jar'?'盗罐':'联机',
            jsFolder:'D:/模拟/User/JsScript/'+(roomType==='jar'?'ArtifactsJarRaiding':'ArtifactsGroupPurchasing')}}});
        const auto={id:'自动',trigger:{type:'file-command',config:{filePath:'自动'}},action:{type:'file-command',config:{filePath:'自动'}}};
        schedules=[trigger('group'),trigger('jar'),auto];
        currentRideIdentifier='';
        jarClient.restore();
        const endProtection=()=>{dragonTimer=timerType=null;resetPreparedRide();};
        const stored=()=>JSON.parse(localStorage.getItem('mojang-jar-v1'));
        const pendingJarReports=()=>JSON.parse(localStorage.getItem('pendingJarReports:'+accountId)||'[]');
    `);
    if(reverse) d.run('schedules.reverse()');
    if(!restore) {
        const riders=['甲','乙','丙','丁'].map((username,i)=>({username,uid:'10000000'+(i+1),hostOnly:!i&&host}));
        if(!host) [riders[0],riders[1]]=[riders[1],riders[0]];
        const rideInfo={host:riders[0],members:riders.slice(1),room:'罐',roomType:'jar',route:'winter-1'};
        await d.run('handleRideMessage1')({rideInfo,rideId:'本车',seatUid:uid,placeholderProtocol:1});
        assert.equal(d.sent.at(-1).ready,true,JSON.stringify(d.logs.slice(-2)));
        await d.run('handleRideMessage2')({rideId:'本车',seatUid:uid,requireLaunchAck:true,cancelCleanup:true});
        assert.equal(d.sent.at(-1).success,true);
        assert.equal(actions.at(-1),'盗罐');
        assert.equal(output.size,1);
        const match=output.get(jsFolder+'/匹配信息.json');
        assert.equal(match.onlineInfo.hostOnly,host);
        assert.equal(match.onlineInfo.roomType,'jar');
        assert.equal(match.myPosition,host?'1':'2');
        assert.ok(match.placeholderChannel);
        actions.length=0;
        d.sent.length=0;
    }
    const cycle=()=>d.run('cycle()');
    function put(name,data,file=jsFolder+'/'+name) {
        const row={file,id:randomUUID(),name,modified:d.run('Date.now()'),folder:jsFolder,source:'jar',content:JSON.stringify(data)};
        rows.set(file,row);
        return row;
    }
    const fields=()=>({rideId:'本车',uid,channel:d.run('stored().task.channel')});
    const cmd=async(command,data={})=>{
        put('command.json',{'mojiang-command':true,command:'jar-'+command,params:{...fields(),...data}});
        await cycle();
    };
    const batch=async(batchId='同一批',params={})=>{
        const row=put('command.json',{'mojiang-command':true,command:'online',params:{
            username:'甲',uid,room:'罐',roomType:'jar',hostOnly:host,...params
        },batchId,'command*':'start-dragon','params*':{dragonName:'联机等待'}},'自动');
        return d.run('consumeFileCommand')('自动',row,()=>true,{schedule:d.run('auto')});
    };
    const reply=async(request,fields={})=>{
        assert.ok(request,JSON.stringify(d.logs.slice(-3)));
        await d.run('jarClient.reply')({type:'jar-result',ok:true,uid,requestId:request.requestId,rideId:request.rideId,...fields});
    };
    const poll=async phase=>{
        d.advance(3000);
        await cycle();
        await reply(d.sent.findLast(r=>r.action==='poll'),{jar:{phase,stages:[]}});
    };
    const release=()=>{d.advance(120001);d.run('endProtection()');};
    return {...d,cycle,put,fields,cmd,batch,reply,poll,actions,output,rows,release,jsFolder};
}

test('盗罐同名同 UID 双调度互换顺序，早到的上线批次等本车归还、保护到期和结算后排队一次',async()=>{
    for(const reverse of [true,false]) {
        const d=await jarDesktop({reverse});
        assert.equal(d.run("rideSetup('甲','100000001').configName"),'联机');
        assert.equal(await d.batch(),true);
        assert.equal(d.run("stored().plan.rideId"),'本车');
        await d.poll('reporting');
        await d.cycle();
        assert.equal(d.actions.length,0);
        if(reverse) d.release();
        await d.cmd('returned');
        if(!reverse) {
            assert.equal(d.actions.length,0);
            d.release();
        }
        await d.cycle();
        assert.deepEqual(d.actions,['BetterGI.exe','联机等待']);
        assert.ok(!d.sent.some(m=>m.type==='user-online'||m.action==='query'));
        await d.poll('ended');
        await d.cycle();
        await d.reply(d.sent.findLast(r=>r.action==='query'),{member:true});
        await d.batch();
        await d.cycle();
        const online=d.sent.filter(m=>m.type==='user-online');
        assert.equal(online.length,1);
        assert.equal(online[0].roomType,'jar');
        assert.equal(online[0].hostOnly,false);
        assert.equal(online[0].rideIdentifier,'本车');
        assert.ok(online[0].autoOnlineRequestId);
        assert.equal(d.actions.length,2);
    }
});

test('盗罐六次耗尽、取消自动上线和断网均不吞掉已归还后的日常，换号、调度删除与换车撤销整批',async()=>{
    for(const mode of ['上限','取消','断网','换号','删除','换车']) {
        const d=await jarDesktop();
        await d.cmd('returned');
        await d.poll('ended');
        await d.batch();
        if(mode==='断网') d.run('isLoggedIn=socket.connected=false');
        if(mode==='取消') d.run('jarClient.waiting((params,label,cancel)=>cancel())');
        if(mode==='换号') d.run("bindCommandAccount('乙')");
        if(mode==='删除') d.run("schedules=schedules.filter(s=>s.id!=='jar')");
        if(mode==='换车') d.run("currentRideIdentifier='下车'");
        d.release();
        await d.cycle();
        if(mode==='上限') await d.reply(d.sent.findLast(m=>m.action==='query'),{count:6,member:false,host:false,reason:'已满六次'});
        await d.cycle();
        assert.deepEqual(d.actions,['上限','取消','断网'].includes(mode)?['BetterGI.exe','联机等待']:[],mode);
        assert.equal(d.sent.some(r=>r.type==='user-online'),false);
    }
});

test('盗罐脚本收尾按最终有效次数决定重排，达标、停用、无资格仍只启动一次日常',async()=>{
    for(const [mode,target,count,expected] of [
        ['第4次从未当地主',4,4,0],['第4次补报',4,4,0],['空车仍3次',4,3,1],['入场取消',4,3,1],
        ['默认6次',6,5,1],['满6次',6,6,0],['停用',0,0,0],['无资格',4,3,0],['次数未知',4,undefined,0],
        ['仅地主可用',4,3,1],['主动取消',4,2,0],['不启日常',4,3,1],['只当地主',4,3,0]
    ]) {
        const d=await jarDesktop({host:mode==='只当地主'});
        const params={autoReonline:target,waitingOneDragon:mode==='不启日常'?'':'联机等待'};
        d.run("schedules=schedules.filter(s=>s.id!=='自动')");
        await d.cmd('returned',params);
        if(mode==='主动取消') d.run('jarClient.waiting((params,label,cancel)=>cancel())');
        if(mode==='第4次补报') {
            await d.poll('reporting');
            d.release();
            await d.cycle();
            assert.equal(d.sent.some(r=>r.action==='query'||r.type==='user-online'),false);
            assert.deepEqual(d.actions,['BetterGI.exe','联机等待']);
        }
        await d.poll(mode==='入场取消'?'cancelled':'ended');
        if(mode!=='第4次补报') d.release();
        await d.cycle();
        const query=d.sent.find(r=>r.action==='query');
        if(mode==='主动取消'||!target) assert.equal(query,undefined,mode);
        else {
            assert.equal(query?.hostOnly,mode==='只当地主',mode);
            const result={count,member:!['仅地主可用','无资格','只当地主'].includes(mode),host:mode==='仅地主可用',used:false};
            await d.reply(query,result);
            await d.reply(query,result);
        }
        await d.cmd('returned',params);
        await d.cycle();
        const online=d.sent.filter(r=>r.type==='user-online');
        assert.equal(online.length,expected,mode);
        if(expected) {
            assert.equal(online[0].room,'罐');
            assert.equal(online[0].username,'甲');
            assert.equal(online[0].roomType,'jar');
            assert.equal(online[0].uid,'100000001');
            assert.equal(online[0].rideIdentifier,'本车');
            assert.ok(online[0].autoOnlineRequestId);
        }
        assert.deepEqual(d.actions,mode==='不启日常'?[]:['BetterGI.exe','联机等待'],mode);
        assert.equal(d.run('stored().plan'),undefined,mode);
    }
});

test('盗罐旧尾步先到或晚到均不覆盖脚本目标，独立任务仍可首次上线',async()=>{
    for(const mode of ['先到','晚到','已完成后','已取消']) {
        const d=await jarDesktop();
        if(mode==='先到'||mode==='已取消') await d.batch();
        if(mode==='已取消') d.run('jarClient.waiting((params,label,cancel)=>cancel())');
        await d.cmd('returned',{autoReonline:4,waitingOneDragon:'目标日常'});
        if(mode==='晚到') await d.batch();
        await d.poll('ended');
        d.release();
        await d.cycle();
        if(mode!=='已取消') await d.reply(d.sent.findLast(r=>r.action==='query'),{member:true,count:4});
        await d.cycle();
        if(mode==='已完成后') await d.batch();
        await d.cycle();
        assert.equal(d.run('stored().plan'),undefined,mode);
        assert.equal(d.sent.filter(r=>r.action==='query').length,Number(mode!=='已取消'),mode);
        assert.equal(d.sent.some(r=>r.type==='user-online'),false,mode);
        assert.deepEqual(d.actions,['BetterGI.exe','目标日常'],mode);
        d.run("endProtection();jarClient.groupStarted()");
        await d.batch('下一批');
        await d.cycle();
        await d.reply(d.sent.findLast(r=>r.action==='query'),{member:true,count:4});
        const next=d.sent.filter(r=>r.type==='user-online');
        assert.equal(next.length,1);
        assert.equal(next[0].rideIdentifier,undefined);
    }
});

test('盗罐脚本收尾复用发车调度，冷却仅重排一次，撤销调度后不再补试',async()=>{
    for(const remove of [false,true]) {
        const d=await jarDesktop();
        await d.cmd('returned',{autoReonline:4,waitingOneDragon:''});
        await d.poll('ended');
        d.release();
        await d.cycle();
        await d.reply(d.sent.findLast(m=>m.action==='query'),{count:3,member:true});
        const data=d.sent.find(m=>m.type==='user-online');
        d.run('deferAutoOnline')({accountId:'甲',data,retryAfterMs:10000,autoOnlineRequestId:data.autoOnlineRequestId});
        if(remove) d.run("schedules=schedules.filter(s=>s.id!=='jar')");
        d.advance(10001);
        d.run('drainFileControls();drainFileControls()');
        assert.equal(d.sent.filter(r=>r.cooldownRetry).length,Number(!remove));
    }
});

test('盗罐仅不跟跑地主可交接，服务许可前不关，断线重启保留接管，散队或90分钟只恢复一次',async()=>{
    for(const timeout of [false,true]) {
        const storage=new Map();
        const d=await jarDesktop({host:true,storage});
        await d.cmd('declare',{dragonName:'地主收尾'});
        await d.cmd('ready',{startedAt:d.run('Date.now()')});
        await d.poll('entering');
        assert.deepEqual(d.actions,[]);
        const register=d.sent.findLast(m=>m.action==='handoff' && m.state==='registered');
        await d.reply(register,{canClose:true,jar:{phase:'running',handoff:'registered'}});
        await d.reply(register,{canClose:true,jar:{phase:'running'}});
        assert.deepEqual(d.actions,['接管本车']);
        assert.equal(d.run('stored().task.handoff'),'holding');
        await d.cmd('returned',{autoReonline:6,waitingOneDragon:'不应启动'});
        assert.equal(d.run('stored().plan'),undefined);
        const again=await jarDesktop({host:true,storage,restore:true});
        if(timeout) {
            again.run('isLoggedIn=socket.connected=false');
            again.advance(5405000);
        } else {
            await again.poll('leaving');
            assert.equal(again.actions.length,0);
            again.release();
            await again.poll('reporting');
        }
        await again.cycle();
        await again.cycle();
        assert.deepEqual(again.actions,['复核本车','BetterGI.exe','地主收尾']);
        assert.equal(again.run('stored().task.handoff'),'started');
    }
});

test('盗罐脚本回执精确对应原文件，旧车不出证，断网证据先存再签收，回执后不再重发',async()=>{
    const d=await jarDesktop();
    const req={...d.fields(),requestId:'请求一',action:'ready',stage:1};
    d.put('jar-request.json',req);
    await d.cycle();
    const frame=d.sent.find(r=>r.requestId==='请求一');
    assert.ok(frame.key);
    await d.reply(frame,{jar:{phase:'running'}});
    const output=d.output.get(d.jsFolder+'/jar-response.json');
    assert.equal(output.requestId,'请求一');
    assert.equal(output.key,undefined);
    d.run('isLoggedIn=socket.connected=false');
    const proof={...d.fields(),requestId:'证据一',action:'proof',source:'obtained',route:'winter-1',item:'游医的药壶',stage:1};
    d.put('jar-proof.json',{...proof,rideId:'旧车'});
    await d.cycle();
    assert.equal(d.run('pendingJarReports()?.length || 0'),0);
    d.put('jar-proof.json',proof);
    await d.cycle();
    assert.equal(d.rows.size,0);
    assert.equal(d.run('pendingJarReports().length'),1);
    d.run('isLoggedIn=socket.connected=true');
    await d.cycle();
    const sent=d.sent.find(r=>r.action==='proof');
    await d.reply(sent,{retry:true});
    await d.cycle();
    await d.reply(sent);
    d.advance(5000);
    await d.cycle();
    assert.equal(d.sent.filter(r=>r.action==='proof').length,2);
    assert.equal(d.run('pendingJarReports().length'),0);
});

test('盗罐主进程按清单隔离目录、同 UID 调度与团购更新，接管按内部名称校验并保留原车关停回执',async t=>{
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mojang-jar-test-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const base=path.join(root,'User','JsScript'), dragons=path.join(root,'User','OneDragon');
    const group=path.join(base,'ArtifactsGroupPurchasing'), jar=path.join(base,'ArtifactsJarRaiding');
    const main=fs.readFileSync(path.join(__dirname,'..','client','main.js'),'utf8');
    const src=main.slice(main.indexOf('const configPath ='),main.indexOf("ipcMain.on('get-app-path'"))+
        main.slice(main.indexOf('function commandPath('),main.indexOf('for (const [channel, type, allowed]'));
    const ipc=new Map(), calls=[];
    const ctx=vm.createContext({
        fs,path,crypto:require('node:crypto'),app:{getPath:()=>root},clientFolder:root,setTimeout,clearTimeout,
        ipcMain:{on(){},handle:(channel,fn)=>ipc.set(channel,fn)},root,jar,group,
        fake:{exitCode:null,signalCode:null,once(event,cb){assert.equal(event,'exit');this.done=cb;},
            kill(){calls.push('只关本车');this.done();return true;}}
    });
    const run=expr=>vm.runInContext(expr,ctx);
    const invoke=(name,data)=>ipc.get(name)(null,data);
    fs.mkdirSync(dragons,{recursive:true});
    fs.writeFileSync(path.join(root,'BetterGI.exe'),'');
    const put=(dir,file,data)=>fs.writeFileSync(path.join(dir,file),typeof data==='string'?data:JSON.stringify(data));
    for(const name of ['回到单人','世界权限','AutoMojang','AAA-Artifacts-Bulk-Supply','ArtifactsGroupPurchasing','ArtifactsJarRaiding']) {
        const dir=path.join(base,name);
        fs.mkdirSync(dir,{recursive:true});
        const original=path.join(__dirname,'..','js',name);
        const stub=['回到单人','世界权限'].includes(name);
        put(dir,'manifest.json',stub?{main:'main.js'}:fs.readFileSync(path.join(original,'manifest.json'),'utf8'));
        if(!stub) put(dir,'settings.json',fs.readFileSync(path.join(original,'settings.json'),'utf8'));
        put(dir,'main.js','');
    }
    const preset=roomType=>({trigger:{type:'trigger-ride',config:{roomType,uid:'100000001',username:'甲'}},
        action:{type:'start-online-dragon',config:{jsFolder:roomType==='jar'?jar:group,configName:roomType==='jar'?'盗罐':'团购'}}});
    put(root,'config.json',{bgiFolder:root,schedules:[preset('jar'),preset('group')]});
    run(src+'\nloadDesktopPermissions();validateDesktopConfig(desktopConfig)');
    assert.equal(run('canUpdateGroup(group)'),true);
    assert.equal(run('canUpdateGroup(jar)'),false);
    assert.throws(()=>run('validateDesktopConfig({...desktopConfig,schedules:[{...desktopConfig.schedules[1],action:desktopConfig.schedules[0].action}]})'),/混用/);
    put(dragons,'另存的名字.json',{Name:'盗罐'});
    put(dragons,'团购别名.json',{Name:'团购'});
    const info={uid:'100000001',username:'甲',jsFolder:jar,configName:'盗罐',roomType:'jar',folder:root};
    for(let i=0;i<2;i++) {
        assert.equal(await invoke('check-ride-setup',info),'');
        assert.equal(await invoke('check-ride-setup',{...info,jsFolder:group,roomType:'group',configName:'团购'}),'');
        assert.equal(await invoke('check-ride-setup',{...info,jsFolder:group}),'CONFIG_CHANGED');
        run('desktopConfig.schedules.reverse()');
    }
    put(dragons,'盗罐.json',{Name:'盗罐'});
    assert.equal(await invoke('check-ride-setup',info),'DRAGON_INVALID');
    put(dragons,'盗罐.json',{Name:'回到单人'});
    put(jar,'jar-request.json',{action:'poll'});
    put(group,'jar-request.json',{action:'poll'});
    put(path.join(base,'AAA-Artifacts-Bulk-Supply'),'jar-activation.json',{action:'activate'});
    assert.deepEqual(Array.from(invoke('jar-inbox'),row=>row.name),['jar-request.json','jar-activation.json']);
    const task={...info,channel:'本车',rideId:'盗罐-1',dragonName:'回到单人',startedAt:Date.now()};
    const match={myPosition:1,placeholderChannel:'本车',onlineInfo:{rideIdentifier:task.rideId,uid:task.uid,roomType:'jar',hostOnly:true}};
    run("activeBgi={child:fake,channel:'本车',folder:root}");
    put(jar,'匹配信息.json',{...match,myPosition:2});
    assert.throws(()=>invoke('take-placeholder',task),/不跟跑地主/);
    put(jar,'匹配信息.json',{...match,onlineInfo:{...match.onlineInfo,hostOnly:false}});
    assert.throws(()=>invoke('take-placeholder',task),/不跟跑地主/);
    assert.deepEqual(calls,[]);
    put(jar,'匹配信息.json',match);
    assert.equal(await invoke('take-placeholder',task),true);
    run("lastTake=null;activeBgi={child:fake,channel:'新车',folder:root}");
    assert.equal(await invoke('take-placeholder',task),true);
    assert.deepEqual(calls,['只关本车']);
    assert.equal(invoke('finish-placeholder',{...task,reason:'released'}).recordError,false);
    assert.equal(fs.existsSync(path.join(jar,'records')),false);
    put(group,'manifest.json',{jarProtocol:1,main:'main.js'});
    assert.equal(run('canUpdateGroup(group)'),false);
    assert.equal(await invoke('check-ride-setup',{...info,jsFolder:group,roomType:'group',configName:'团购'}),'SCRIPT_MISSING');
});

test('盗罐离场和完成请求先保存待报，换车不串报，重新连接按原事件发一次',async()=>{
    for(const [action,delay] of [['finish',10000],['finish',25000],['left',119999],['left',120000]]) {
        const storage=new Map();
        const d=await jarDesktop({storage});
        d.run('socket.connected=isLoggedIn=false');
        const proof={...d.fields(),action:'proof',requestId:'原证据',stage:7,source:'obtained',route:'winter-1',item:'游医的药壶'};
        const row=pendingProof=>d.put('jar-request.json',{...d.fields(),action,requestId:'收尾',pendingProof});
        for(const wrong of [{rideId:'上车'},{channel:'上车'},{uid:'100000009'}]) {
            row({...proof,...wrong});
            await d.cycle();
            assert.equal(d.run('pendingJarReports()?.length || 0'),0);
        }
        row(proof);
        await d.cycle();
        await d.cycle();
        assert.equal(d.run('pendingJarReports().length'),1);
        assert.equal(d.rows.size,1);
        assert.equal(d.sent.length,0);
        const again=await jarDesktop({storage,restore:true});
        again.advance(delay);
        again.put('jar-request.json',{...again.fields(),action,requestId:'收尾',pendingProof:proof});
        await again.cycle();
        const sent=again.sent.find(r=>r.action==='proof');
        assert.equal(sent.requestId,proof.requestId);
        assert.equal(sent.rideId,proof.rideId);
        assert.equal(sent.uid,proof.uid);
        assert.equal(sent.stage,7);
        assert.ok(sent.key);
        assert.ok(again.sent.find(r=>r.action===action));
        assert.equal(again.sent.find(r=>r.action===action).pendingProof,undefined);
        await again.reply(sent);
        again.advance(5000);
        await again.cycle();
        assert.equal(again.sent.filter(r=>r.action==='proof').length,1);
        assert.equal(again.run('pendingJarReports().length'),0);
    }
});

test('盗罐激活与证据在服务端要求重试后退出或切号，只在原号恢复，保留时间和事件号',async()=>{
    for(const mode of ['主动退出','切号','重新打开']) {
        const storage=new Map(), d=await jarDesktop({storage});
        const proof={...d.fields(),action:'proof',requestId:'证据一',stage:2,source:'obtained',route:'winter-1',item:'游医的药壶'};
        const active={action:'activate',requestId:'激活一',uid:proof.uid,source:'jar',route:'winter-1',success:true,start:1000,end:2000};
        d.put('jar-proof.json',proof);
        d.put('jar-activation.json',active);
        await d.cycle();
        assert.equal(d.rows.size,0);
        const getReports=view=>view.sent.filter(r=>['proof','activate'].includes(r.action));
        const original=getReports(d);
        assert.equal(original.length,2);
        for(const item of original) await d.reply(item,{retry:true});
        d.sent.length=0;
        if(mode==='主动退出'||mode==='重新打开') {
            d.run("const socketMock=socket;socket=null; document.getElementById('main-container').classList.add=()=>{}; document.getElementById('login-container').classList.remove=()=>{}; logout();socket=socketMock");
        } else {
            d.run("bindCommandAccount('乙');fileWatcherState.isRunning=true;jarClient.restore()");
            await d.cycle();
            assert.equal(getReports(d).length,0);
            assert.equal(d.run('pendingJarReports().length'),0);
        }
        assert.equal(storage.has('mojang-jar-v1'),false);
        const again=mode==='重新打开'?await jarDesktop({storage,restore:true}):d;
        if(again===d) d.run("bindCommandAccount('甲');isLoggedIn=socket.connected=fileWatcherState.isRunning=true;jarClient.restore()");
        await again.cycle();
        assert.deepEqual(JSON.parse(JSON.stringify(getReports(again))),JSON.parse(JSON.stringify(original)));
        assert.equal(again.run('jarClient.busy()||false'),false);
        assert.equal(again.sent.some(item=>item.action==='poll'),false);
        for(const report of getReports(again)) await again.reply(report);
        assert.equal(again.run('pendingJarReports().length'),0);
        const resumed=await jarDesktop({storage,restore:true});
        await resumed.cycle();
        assert.equal(getReports(resumed).length,0);
    }
});

test('盗罐接管登记超时或关闭失败后立即隐藏取消，脚本留守时不再受理撤销',async()=>{
    for(const mode of ['未设置','登记超时','关闭失败','已接管']) {
        const d=await jarDesktop({host:true});
        const button=d.run("document.getElementById('jar-cancel')");
        const status=d.run("document.getElementById('jar-status')");
        await d.cmd('declare',{dragonName:mode==='未设置'?'':'地主收尾'});
        assert.equal(button.hidden,mode==='未设置');
        if(mode==='未设置') continue;
        await d.cmd('ready',{startedAt:d.run('Date.now()')});
        await d.poll('entering');
        assert.equal(button.hidden,false);
        const register=d.sent.findLast(m=>m.action==='handoff'&&m.state==='registered');
        if(mode==='登记超时') {
            d.advance(45000);
            await d.cycle();
        } else {
            if(mode==='关闭失败') d.api.takePlaceholder=async()=>false;
            await d.reply(register,{canClose:true,jar:{phase:'running',handoff:'registered'}});
        }
        assert.equal(button.hidden,mode!=='已接管',mode);
        assert.match(status.textContent,mode==='已接管'?/已接管/:/未接管，由脚本留守/);
        d.run('jarClient.cancelHandoff()');
        assert.equal(button.hidden,true);
        assert.equal(d.run('stored().task.handoff'),mode==='已接管'?'cancelled':'fallback');
        assert.equal(d.actions.length,Number(mode==='已接管'));
    }
});

test('盗罐地主确认关闭并散队后，取消和恢复失败均解除占用，不自动补开也不影响下一车',async()=>{
    for(const mode of ['已取消','关闭中取消','配置不符','清理失败','尚未关闭','正常']) {
        const d=await jarDesktop({host:true});
        await d.cmd('declare',{dragonName:'地主收尾'});
        await d.cmd('ready',{startedAt:d.run('Date.now()')});
        await d.poll('entering');
        const register=d.sent.findLast(m=>m.action==='handoff'&&m.state==='registered');
        if(mode==='关闭中取消') d.api.takePlaceholder=async()=>{d.run('jarClient.cancelHandoff()');return true;};
        if(mode==='尚未关闭') d.api.takePlaceholder=async()=>false;
        await d.reply(register,{canClose:true,jar:{phase:'running',handoff:'registered'}});
        if(mode==='已取消'||mode==='尚未关闭') d.run('jarClient.cancelHandoff()');
        if(mode==='配置不符') d.api.finishPlaceholder=async()=>{throw Error('指定一条龙不存在');};
        if(mode==='清理失败') d.api.closeProcess=async()=>false;
        d.release();
        assert.equal(d.run('placeholderBusy()'),true,mode);
        assert.equal(d.run("addDragonTask('手动')"),false);
        await d.poll('ended');
        await d.cycle();
        await d.cycle();
        if(mode==='尚未关闭') {
            assert.equal(d.run('placeholderBusy()'),true);
            await d.cmd('returned');
        }
        assert.equal(d.run('placeholderBusy()'),false,mode);
        const expected=mode==='正常'?'started':mode==='尚未关闭'?'fallback':['清理失败','配置不符'].includes(mode)?'failed':'cancelled';
        assert.equal(d.run('stored().task.handoff'),expected);
        assert.equal(d.actions.filter(a=>a==='地主收尾').length,Number(mode==='正常'));
        d.api.closeProcess=async()=>true;
        d.run('dragonTimer=timerType=null');
        assert.equal(d.run("addDragonTask('手动')"),true);
        await d.run('activeDragonLaunch');
        const host={username:'甲',uid:'100000001',hostOnly:true};
        const rideInfo={host,members:['乙','丙','丁'].map((username,i)=>({username,uid:'10000000'+(i+2)})),room:'罐',roomType:'jar',route:'winter-1'};
        await d.run('handleRideMessage1')({rideInfo,rideId:'下一车',seatUid:host.uid,placeholderProtocol:1});
        assert.equal(d.sent.at(-1).ready,true,mode+' '+d.sent.at(-1).reasonCode);
    }
});

test('盗罐旧批晚读不触发下一车的关闭、启动和上线，保留新团购联机后来源',async()=>{
    for(const mode of ['团购','盗罐','取消','准备中','旧批先签收']) {
        const d=await jarDesktop();
        await d.cmd('returned');
        await d.poll('ended');
        d.release();
        d.advance(300000);
        const row=d.put('command.json',{'mojiang-command':true,command:'online',batchId:'旧批',
            params:{username:'甲',uid:'100000001',room:'罐',roomType:'jar',hostOnly:false},
            'command*':'start-dragon','params*':{dragonName:'旧批联机等待'}},'自动');
        const read=()=>d.run('consumeFileCommand')('自动',row,()=>true,{schedule:d.run('auto')});
        if(mode==='旧批先签收') assert.equal(await read(),true);
        d.advance(3000);
        const host={username:'甲',uid:'100000001'};
        const rideInfo={host,members:['乙','丙','丁'].map((username,i)=>({username,uid:'10000000'+(i+2)})),
            room:'新房',roomType:mode==='盗罐'?'jar':'group',route:'winter-1'};
        await d.run('handleRideMessage1')({rideInfo,rideId:'下一车',seatUid:host.uid,placeholderProtocol:1});
        assert.equal(d.sent.at(-1).ready,true);
        if(mode==='准备中') assert.equal(await read(),true);
        await d.run('handleRideMessage2')({rideId:'下一车',seatUid:host.uid,requireLaunchAck:true,cancelCleanup:true});
        assert.equal(d.sent.at(-1).success,true);
        if(mode==='取消') await d.run('handleRideCancel')({rideId:'下一车',seatUid:host.uid,cleanup:false});
        d.advance(2000);
        if(!['旧批先签收','准备中'].includes(mode)) assert.equal(await read(),true);
        d.actions.length=d.sent.length=0;
        d.release();
        if(mode==='盗罐') {
            const task=d.run('stored().task');
            d.put('command.json',{'mojiang-command':true,command:'jar-returned',
                params:{rideId:'下一车',uid:host.uid,channel:task.channel}});
        }
        await d.cycle();
        assert.equal(d.run('stored().plan'),undefined,mode);
        assert.deepEqual(d.actions,[]);
        assert.equal(d.sent.some(m=>m.action==='query'||m.type==='user-online'),false);
        if(!['盗罐','取消'].includes(mode)) {
            assert.equal(d.run('stored().group.rideId'),'下一车');
            d.run("jarClient.groupStarted('下一车')");
            d.advance(2000);
            await d.batch('新批');
            assert.equal(d.run('stored().plan.rideId'),'下一车');
        }
    }
});

test('盗罐独立新日常不借旧车重排，合法短车重试同时核对文件调度和发车调度',async()=>{
    for(const mode of ['独立新日常','正常重读','发车调度先删','发车调度后删','文件调度后删','改盗罐调度']) {
        const d=await jarDesktop();
        await d.cmd('returned');
        await d.poll('ended');
        d.release();
        if(mode==='独立新日常') {
            assert.equal(d.run("addDragonTask('另一日常')"),true);
            await d.run('activeDragonLaunch');
            await new Promise(setImmediate);
            d.advance(31000);
            d.run('endProtection()');
        }
        await d.batch();
        await d.cycle();
        await d.reply(d.sent.findLast(m=>m.action==='query'),{member:true});
        const request=d.sent.find(m=>m.type==='user-online');
        assert.ok(request,mode);
        if(mode==='独立新日常') {
            assert.equal(request.rideIdentifier,undefined);
            assert.equal(request.autoOnlineRequestId,undefined);
            continue;
        }
        assert.equal(request.rideIdentifier,'本车');
        assert.ok(request.autoOnlineRequestId);
        const drop=id=>d.run('schedules=schedules.filter(s=>s.id!=='+JSON.stringify(id)+')');
        if(mode==='发车调度先删') drop('jar');
        d.run('deferAutoOnline')({accountId:'甲',data:request,retryAfterMs:10000,autoOnlineRequestId:request.autoOnlineRequestId});
        if(mode==='发车调度后删') drop('jar');
        if(mode==='文件调度后删') drop('自动');
        if(mode==='正常重读') d.run('schedules=JSON.parse(JSON.stringify(schedules))');
        if(mode==='改盗罐调度') d.run("schedules=JSON.parse(JSON.stringify(schedules));schedules[1].action.config.configName='其他'");
        d.advance(10001);
        d.run('drainFileControls(); drainFileControls()');
        assert.equal(d.sent.filter(r=>r.cooldownRetry).length,Number(mode==='正常重读'),mode);
        assert.equal(d.run('pendingFileControls.size'),0);
    }
});

test('盗罐第六次后联机等待临时拒绝仅补试一次，回执不明、换车与主动撤销不补开',async()=>{
    for(const mode of ['临时拒绝','持续拒绝','无回执','切号','换车','撤销','删除','替代任务','手工关闭']) {
        const d=await jarDesktop();
        await d.cmd('returned');
        await d.poll('ended');
        await d.batch();
        let attempts=0,started=0;
        d.api.startProcess=async(_exe,args)=>{
            if(args[1]!=='联机等待') return 6789;
            attempts++;
            if(mode==='无回执') return undefined;
            if(attempts===1||mode==='持续拒绝') return {reasonCode:'CLOSE_PENDING'};
            started++;
            return 3456;
        };
        d.release();
        await d.cycle();
        await d.reply(d.sent.find(m=>m.action==='query'),{count:6,member:false,host:false});
        assert.equal(attempts,1);
        if(mode==='切号') d.run("bindCommandAccount('乙')");
        if(mode==='换车') d.run("currentRideIdentifier='下一车'");
        if(mode==='撤销') d.run("jarClient.cancel('本车')");
        if(mode==='删除') d.run("schedules=schedules.filter(s=>s.id!=='jar')");
        if(mode==='手工关闭') await d.run('closeBGI()');
        if(mode==='替代任务') {
            d.run("addDragonTask('新日常')");
            await d.run('activeDragonLaunch');
            await new Promise(setImmediate);
            d.run('endProtection()');
        }
        d.advance(29999);
        await d.cycle();
        assert.equal(attempts,1);
        for(let i=0;i<4;i++){d.advance(30000);await d.cycle();}
        assert.equal(attempts,['临时拒绝','持续拒绝'].includes(mode)?2:1,mode);
        assert.equal(started,Number(mode==='临时拒绝'));
        assert.equal(d.sent.some(m=>m.type==='user-online'),false);
    }
});

test('盗罐补试清理途中手动关闭或改开其他日常，普通与补查回执都撤销旧启动',async()=>{
    for(const cleanup of [true,{closed:true,queryRetried:true}]) {
        for(const mode of ['正常','手动关闭','替代任务']) {
            const d=await jarDesktop();
            await d.cmd('returned');
            await d.poll('ended');
            await d.batch();
            const starts=[];
            d.api.startProcess=async(_exe,args)=>{
                starts.push(args[1]);
                return starts.length===1?{reasonCode:'CLOSE_PENDING'}:3456;
            };
            d.release();
            await d.cycle();
            await d.reply(d.sent.find(m=>m.action==='query'),{count:6,member:false,host:false});
            assert.deepEqual(starts,['联机等待']);
            let complete;
            d.api.closeProcess=()=>new Promise(resolve=>{complete=resolve;});
            d.advance(30000);
            const retry=d.cycle();
            await new Promise(setImmediate);
            assert.equal(typeof complete,'function');
            const manual=mode==='手动关闭'?d.run('closeBGI()'):undefined;
            if(mode==='替代任务') assert.equal(d.run("addDragonTask('新日常')"),true);
            d.api.closeProcess=async()=>true;
            complete(cleanup);
            await Promise.all([retry,manual]);
            await new Promise(setImmediate);
            await d.cycle();
            assert.deepEqual(starts,mode==='手动关闭'?['联机等待']:['联机等待',mode==='正常'?'联机等待':'新日常'],mode);
        }
    }
});
