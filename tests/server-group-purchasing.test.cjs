const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const filename = path.join(__dirname, '..', 'server', 'server.js');
const source = fs.readFileSync(filename, 'utf8');
const seats = ['A', 'B', 'C', 'D'].map(uid => ({
  uid, username: uid, socketId: uid, accountId: uid === 'C' ? 'B' : uid, notHost: uid !== 'A'
}));

function temporaryData(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mojang-server-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 每次创建独立的服务端运行环境。账本使用临时目录，监听、网络和定时任务由测试接管。
async function boot(dir, { now = Date.parse('2024-03-01T04:30:00+08:00'), execFile, onTimeout, manualTimers = false } = {}) {
  const clock = { now };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }
  const messages = [];
  const logs = [];
  const sockets = new Map(seats.map(({ uid }) => [uid, {
    id: uid, connected: true,
    emit(_event, data) { messages.push({ uid, data }); }
  }]));
  let started, failed, onConnection;
  const ready = new Promise((resolve, reject) => { started = resolve; failed = reject; });
  const noop = () => {};
  const express = Object.assign(() => ({ get: noop, use: noop }), { static: noop });
  const disk = Object.create(fs);
  disk.appendFile = (_file, _data, callback) => callback(null);
  const modules = {
    util: require('node:util'), zlib: require('node:zlib'),
    express, fs: disk, path, crypto: require('node:crypto'),
    ...(execFile ? { child_process: { execFile } } : {}),
    http: { createServer: () => ({ listen: started }) },
    'socket.io': () => ({
      sockets: { sockets },
      on(event, handler) { if (event === 'connection') onConnection = handler; }
    })
  };
  const ctx = vm.createContext({
    __dirname: dir, Date: ClockDate, Buffer,
    require(name) { assert(Object.hasOwn(modules, name), name); return modules[name]; },
    console: { log: message => logs.push(message), error: noop, warn: noop },
    process: { pid: process.pid, on: noop, exit: code => failed(new Error('初始化退出 ' + code)) },
    setTimeout(callback, delay) {
      onTimeout?.(callback, delay);
      if (!manualTimers && delay === 2000) queueMicrotask(callback); // 图片传输后的发车延时
      return { unref: noop };
    },
    setInterval: () => ({ unref: noop }), clearTimeout: noop, clearInterval: noop
  });
  vm.runInContext(source, ctx, { filename });
  await ready;
  const get = name => vm.runInContext(name, ctx);
  for (const seat of seats) {
    const accounts = get('userAccounts');
    accounts[seat.accountId] ||= { points: 20, rooms: ['测试房间'] };
    const connections = get('userConnections');
    if (!connections.has(seat.accountId)) {
      connections.set(seat.accountId, { userInfo: { username: seat.accountId }, connections: [] });
    }
    connections.get(seat.accountId).connections.push({ ...seat });
  }
  return {
    clock, disk, get, messages, logs,
    connect(id) {
      const handlers = new Map();
      const socket = {
        id, connected: true,
        emit(_event, data) { messages.push({ uid: id, data }); },
        on(event, handler) { handlers.set(event, handler); },
        disconnect() {
          this.connected = false;
          sockets.delete(id);
          handlers.get('disconnect')?.();
        }
      };
      sockets.set(id, socket);
      onConnection(socket);
      return socket;
    },
    async send(uid, message) { await get('handleReceivedMessage')(sockets.get(uid), message); },
    async openRide() {
      // 此助手直接创建下一车的合格队列，模拟上一车保护期已经结束。
      const manager = get('RideManager');
      for (const seat of seats) manager.clearProtection(seat.socketId);
      const room = { name: '测试房间', mode: 'random', count: 4, users: [...seats] };
      if (!get('rooms').some(r => r.name === room.name)) get('rooms').push(room);
      get('roomUsers').set(room.name, room);
      await get('checkAndHandleRideInternal')(room.name);
      const ride = [...get('RideManager').activeRides.values()][0];
      assert(ride, '房间应已匹配');
      return ride.record.rideId;
    },
    report(uid, rideId, evidence = {}) {
      get('handleReportCrash')({
        rideIdentifier: rideId, reportId: rideId + '-' + uid,
        crashInfo: { reporter: { uid }, crashType: uid === 'A' ? 'waitForExpectedPlayers' : 'playerTimeoutEnterWorld', ...evidence }
      }, sockets.get(uid));
      assert.equal(messages.at(-1).data.type, 'report-ack');
      assert.equal(messages.at(-1).data.success, true);
    },
    async ranking(gainType, date) {
      await get('handleGetGainRecords')({ gainType, date }, sockets.get('A'));
      const response = messages.at(-1).data;
      assert.equal(response.type, 'gain-records');
      return new Map(response.data.map(row => [row.gameAccount, row.expGain + row.moraGain]));
    }
  };
}

async function prepare(app, id, ackUids) {
  for (const { uid } of seats) {
    await app.send(uid, { type: 'ride-ready', rideId: id, uid, ready: true,
      supportsLaunchAck: ackUids.includes(uid), imageMeta: { hasImage: false } });
  }
}

test('按北京四点划分日榜、最近七天和最近四十二天，保留单日二十六万边界', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const totals = { '2024-01-19': 1, '2024-01-20': 2, '2024-02-23': 4, '2024-02-24': 8,
    '2024-02-29': 16, '2024-03-01': 32 };
  for (const [date, points] of Object.entries(totals)) {
    const entries = [{ gameAccount: '周期', expGain: points }];
    if (date === '2024-03-01') entries.push(
      { gameAccount: '刚好达限', expGain: 130000, moraGain: 130000 },
      { gameAccount: '超限', expGain: 130000, moraGain: 130001 });
    fs.writeFileSync(path.join(dir, 'gainRecords', date + '.json'), JSON.stringify({ A: entries }));
  }
  for (const [time, date, day, week, version] of [
    ['03:59', '2024-02-29', 16, 28, 31],
    ['04:00', '2024-03-01', 32, 56, 62],
    ['07:59', '2024-03-01', 32, 56, 62]
  ]) {
    app.clock.now = Date.parse('2024-03-01T' + time + ':00+08:00');
    assert.equal(app.get('getTodayDateStr')(), date);
    for (const [type, expected] of [['day', day], ['week', week], ['version', version]]) {
      const result = await app.ranking(type, date);
      assert.equal(result.get('周期'), expected, type + ' ' + time);
      if (date === '2024-03-01') assert.equal(result.get('刚好达限'), 260000);
      assert(!result.has('超限'));
    }
  }
});

async function freezeForTest(app) {
  const rides = [];
  for (let i = 0; i < 2; i++) {
    const id = await app.openRide();
    await prepare(app, id, []);
    app.report('B', id);
    app.get('processCrashReports')(id);
    rides.push(id);
  }
  const account = app.get('userAccounts').B;
  assert.equal(account.isFrozen, true);
  assert.deepEqual(Array.from(account.autoFreeze.rides, ride => ride.rideId), rides);
  return account.autoFreeze.id;
}

test('桌面自助解冻以账号为单位，周一北京四点整恢复，重启和换桌面均不补次数', async t => {
  const dir = temporaryData(t);
  const reset = Date.parse('2026-12-28T04:00:00+08:00');
  const app = await boot(dir, { now: reset - 1 });
  const freezeId = await freezeForTest(app);
  const account = app.get('userAccounts').B;
  const balance = account.points;
  const state = app.get('selfUnfreezeInfo')(account);
  assert.equal(state.resetAt, reset);
  assert.ok(state.available);
  await app.send('B', { type: 'get-current-user-info' });
  assert.equal(app.messages.at(-1).data.data.selfUnfreeze.id, freezeId);
  const request = { action: 'apply', freezeId };
  const apply = app.get('handleSelfUnfreeze');
  const results = await Promise.all([apply(app.connect('B'), request), apply(app.connect('C'), request)]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(account.isFrozen, false);
  assert.equal(account.points, balance);
  assert.equal(account.autoFreeze, null);
  assert.equal(app.get('crashFreezeState').get(account).count, 0);
  assert.equal(app.get('collectUserOnlineItems')('B').length, 0);

  const secondId = await freezeForTest(app);
  const next = await boot(dir, { now: reset - 1 });
  const again = next.get('handleSelfUnfreeze');
  const c = next.connect('C');
  const row = next.get('userAccounts').B;
  assert.equal(row.autoFreeze.id, secondId);
  assert.equal(row.lastSelfUnfreeze.at, reset - 1);
  assert.equal(next.get('selfUnfreezeInfo')(row).available, false);
  assert.match((await again(c, { action: 'apply', freezeId: secondId })).error, /本周/);
  next.clock.now = reset;
  assert.equal(next.get('selfUnfreezeInfo')(row).available, true);
  assert.ok((await again(c, request)).error, '上一次申请不能用于新冻结');
  assert.ok((await again(c, { action: 'apply', freezeId: secondId })).ok);
  assert.equal(row.lastSelfUnfreeze.at, reset);
  assert.equal(row.isFrozen, false);
});

test('手动冻结、旧冻结、手机和其他账号不能申请，管理员解冻保留每周额度边界', async t => {
  const app = await boot(temporaryData(t));
  const b = app.connect('B'), mobile = app.connect('C'), admin = app.connect('control');
  app.get('getConnectionBySocketId')('C').connection.isMobile = true;
  app.get('adminConnections').set('admin', {
    adminInfo: { username: '管理员' }, connections: [{ socketId: 'control' }]
  });
  const account = app.get('userAccounts').B;
  const apply = app.get('handleSelfUnfreeze');
  account.isFrozen = true;
  assert.ok((await apply(b, { action: 'apply' })).error);
  const manual = isFrozen => app.send('control', { type: 'toggle-freeze-user', accountId: 'B', isFrozen });
  await manual(false);
  const freezeId = await freezeForTest(app);
  const request = { action: 'apply', freezeId };
  for (const socket of [mobile, admin, app.connect('A'), app.connect('unknown')]) {
    assert.ok((await apply(socket, request)).error);
  }
  assert.ok((await apply(b, { ...request, accountId: 'A' })).error);
  assert.equal(account.lastSelfUnfreeze, undefined);
  assert.ok(account.isFrozen);
  await manual(false);
  await manual(true);
  assert.equal(account.autoFreeze, null);
  assert.ok((await apply(b, request)).error);
  assert.ok(account.isFrozen);
  await manual(false);
  const fresh = await freezeForTest(app);
  assert.ok((await apply(b, { action: 'apply', freezeId: fresh })).ok);
  await freezeForTest(app);
  await app.send('control', { type: 'unfreeze-all-users' });
  assert.equal(account.autoFreeze, null);
  await freezeForTest(app);
  assert.equal(app.get('selfUnfreezeInfo')(account).available, false);
});

test('账号落盘失败保持冻结与额度，单独的日志写入失败仍立即解冻', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const b = app.connect('B'), account = app.get('userAccounts').B;
  const apply = app.get('handleSelfUnfreeze');
  const request = { action: 'apply', freezeId: await freezeForTest(app) };
  const rename = app.disk.renameSync;
  app.disk.renameSync = () => { throw Error('测试账户保存失败'); };
  await assert.rejects(apply(b, request), /测试账户保存失败/);
  assert.equal(account.isFrozen, true);
  assert.equal(account.lastSelfUnfreeze, undefined);
  app.disk.renameSync = rename;
  const mkdir = app.disk.mkdirSync;
  app.disk.mkdirSync = () => { throw Error('测试日志目录不可用'); };
  const result = await apply(b, request);
  app.disk.mkdirSync = mkdir;
  assert.ok(result.ok);
  assert.equal(result.upload, false);
  assert.equal(account.isFrozen, false);
  const next = await boot(dir);
  assert.equal(next.get('userAccounts').B.isFrozen, false);
  assert.equal(next.get('listUnfreezeRecords')().records[0].status, 'failed');
  next.disk.readdirSync = () => { throw Error('测试日志目录不可读'); };
  const history = next.get('listUnfreezeRecords')();
  assert.equal(history.records[0].id, account.lastSelfUnfreeze.id);
  assert.equal(history.records[0].status, 'failed');
});

test('同一运行中从历史文件读回的车仍计冻结，重启前的车只结算积分', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const pending = [];
  for (let n = 0; n < 3; n++) {
    const id = await app.openRide();
    await prepare(app, id, []);
    pending.push(id);
  }
  // 生产缓存仅保留最近1000车；释放内存记录，强制以下首次上报从日文件重新解析。
  app.get('rideRecords').length = 0;
  for (const id of pending.slice(0, 2)) {
    app.report('B', id);
    app.get('processCrashReports')(id);
  }
  assert.equal(app.get('userAccounts').B.isFrozen, true);
  const next = await boot(dir);
  next.get('userAccounts').B.isFrozen = false;
  next.report('B', pending[2]);
  const before = next.get('userAccounts').B.points;
  next.get('processCrashReports')(pending[2]);
  assert(next.get('userAccounts').B.points < before);
  assert.equal(next.get('crashFreezeState').get(next.get('userAccounts').B), undefined);
});

test('混合新旧桌面按席确认启动，账本已提交后断写历史可恢复', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const id = await app.openRide();
  await prepare(app, id, ['B']);
  const launches = app.messages.filter(({ data }) => data.type === 'ride-message-2');
  assert.deepEqual(launches.map(({ data }) => [data.seatUid, data.requireLaunchAck]),
    [['A', false], ['B', true], ['C', false], ['D', false]]);
  await app.send('C', { type: 'ride-started', rideId: id, uid: 'B', success: true });
  assert.equal(app.get('userAccounts').A.points, 20);
  const rename = app.disk.renameSync;
  app.disk.renameSync = (from, to) => {
    if (path.dirname(to) === path.join(dir, 'rideRecords')) throw new Error('模拟日记录写入失败');
    rename(from, to);
  };
  await app.send('B', { type: 'ride-started', rideId: id, uid: 'B', success: true });
  assert.equal(app.get('userAccounts').A.points, 17);
  const next = await boot(dir);
  assert.equal(next.get('rideRecords').find(ride => ride.rideId === id).charged, true);
  assert.equal(next.get('userAccounts').A.points, 17);
  assert.equal(next.get('userAccounts').B.points, 23); // 两席基础分和一次首程奖励
});

async function sendStep(app, uid, rideId, stage, player, extra = {}) {
  const reportId = 'step-' + app.messages.length;
  await app.send(uid,{type:'report-ride-progress', uid, rideId, stage, player, reportId, at:app.clock.now,...extra});
  const reply=app.messages.at(-1).data;
  assert.equal(reply.type,'report-ack');
  assert.equal(reply.reportId,reportId);
  return reply;
}

async function getProgress(app,id) {
  if (!app.get('adminConnections').has('管理')) {
    app.connect('进度管理');
    app.get('adminConnections').set('管理',{adminInfo:{username:'管理'},connections:[{socketId:'进度管理'}]});
  }
  await app.send('进度管理',{ type:'get-ride-progress', rideId:id, requestId:17 });
  const reply=app.messages.at(-1).data;
  assert.equal(reply.type,'ride-progress');
  assert.equal(reply.success,true);
  assert.equal(reply.rideId,id);
  assert.equal(reply.requestId,17);
  return JSON.parse(JSON.stringify(reply.steps));
}

test('单车进度按席位去重，正常结束不触发判责，明细仅限管理员展开且重启可查',async t=>{
  const dir=temporaryData(t);
  const app=await boot(dir);
  const id=await app.openRide();
  assert.ok(app.messages.filter(m=>m.data.type==='ride-message-1').every(m=>m.data.progressProtocol===1));
  await prepare(app,id,['B']);
  await app.send('B',{type:'ride-started',rideId:id,uid:'B',success:true});
  const accounts=app.get('userAccounts');
  const before=JSON.stringify(accounts);
  const history=JSON.stringify(app.get('rideRecords'));
  for (const entry of [['B','entered',3],['B','entered',2],['A','ready',3],['A','ready',2],['C','arrived',2],['B','finished']]) {
    assert.equal((await sendStep(app,entry[0],id,entry[1],entry[2],{label:'不可信原文'})).success,true);
  }
  assert.equal(JSON.stringify(accounts),before);
  assert.equal(JSON.stringify(app.get('rideRecords')),history);
  assert.equal(app.get('pendingCrashRides').size,0);
  assert.equal(app.get('crashFreezeState').get(accounts.B),undefined);
  const steps=await getProgress(app,id);
  assert.deepEqual(steps.map(s=>[s.seat,s.stage,s.player]),[[2,'launch',undefined],[2,'entered',3],[1,'ready',3],[1,'ready',2],[3,'arrived',2],[2,'finished',undefined]]);
  assert.equal(app.logs.filter(line=>line.includes('团购进度：')).length,steps.length);
  assert.ok(!JSON.stringify(steps).includes('不可信原文') && app.logs.every(l=>!l.includes('不可信原文')));
  await app.send('B',{type:'get-ride-progress',rideId:id,requestId:1});
  assert.equal(app.messages.at(-1).data.type,'error');
  await app.send('B',{type:'get-my-ride-records'});
  assert.equal(app.messages.at(-1).data.data[0].steps,undefined);
  await app.send('进度管理',{type:'get-ride-records',date:id.slice(0,10)});
  assert.equal(app.messages.at(-1).data.supportsRideProgress,true);
  assert.equal(app.messages.at(-1).data.data[0].steps,undefined);
  const restored=await boot(dir);
  restored.get('rideRecords').length=0;
  assert.deepEqual(await getProgress(restored,id),steps);
  const next=await restored.openRide();
  await prepare(restored,next,[]);
  assert.equal((await sendStep(restored,'D',id,'started')).success,true);
  assert.equal((await getProgress(restored,id)).length,steps.length+1);
  assert.deepEqual(await getProgress(restored,next),[]);
});

test('团购进度拒绝角色错配、跨账号、手机、错误位置与无效时间，落盘失败可重试',async t=>{
  const app=await boot(temporaryData(t)), id=await app.openRide();
  await prepare(app,id,[]);
  for (const args of [
    ['B',id,'ready',3],['A',id,'arrived',3],['B',id,'entered',0],['B',id,'entered',4,{uid:'D'}],
    ['D',id,'launch',undefined],['D',id,'toString'],['D','其他车','started'],['D',id,'started',undefined,{at:0}]
  ]) assert.equal((await sendStep(app,...args)).success,false);
  app.get('getConnectionBySocketId')('D').connection.isMobile=true;
  assert.equal((await sendStep(app,'D',id,'entered',4)).success,false);
  app.get('getConnectionBySocketId')('D').connection.isMobile=false;
  assert.deepEqual(await getProgress(app,id),[]);
  const rename=app.disk.renameSync;
  app.disk.renameSync=()=>{throw Error('模拟进度存储失败');};
  const failed=await sendStep(app,'D',id,'entered',4);
  assert.equal(failed.success,false);
  assert.equal(failed.retryable,true);
  app.disk.renameSync=rename;
  assert.equal((await sendStep(app,'D',id,'entered',4)).success,true);
  assert.equal((await getProgress(app,id)).length,1);
});

test('取消车单车进度保留启动与清理原因，迟到的脚本进度不重新发车、计分或收证',async t=>{
  const {app,rideId,manager}=await openCancellingLaunch(t);
  await app.send('D',{type:'ride-started',uid:'D',rideId,success:false,reasonCode:'BGI_QUERY_TIMEOUT',message:'私有清单'});
  await app.send('D',{type:'ride-cleaned',uid:'D',rideId,success:false,reasonCode:'BOTH_VERIFY_TIMEOUT'});
  await sendStep(app,'D',rideId,'started');
  const list=await getProgress(app,rideId);
  assert.deepEqual(list.map(s=>s.stage),['launch','cleanup','started']);
  assert.match(list[0].label,/BGI 进程查询超时/);
  assert.match(list[1].label,/BGI 和原神退出复核超时/);
  assert.equal(manager.launchRecoveries.has('D'),false);
  assert.equal(app.get('pendingCrashRides').size,0);
  assert.equal(app.get('rideRecords')[0].status,'cancelled');
  assert.equal(app.get('rideRecords')[0].charged,false);
});

test('四人车共同判责按 UID 确认两名队员，积分、责任和冻结按账号每车一次',async t=>{
  const app=await boot(temporaryData(t));
  const accounts=app.get('userAccounts');
  const counts=app.get('crashFreezeState');
  const ids=['A','B','D'];
  const rides=[];
  for (const round of [1,2]) {
    const id=await app.openRide();
    rides.push(id);
    await prepare(app,id,[]);
    app.report('C',id);
    app.report('C',id);
    app.report('B',id);
    const window=app.get('pendingCrashRides').get(id);
    assert.equal(window.reports.length,2);
    app.clock.now=window.ride.crashDeadline;
    app.get('processCrashReports')(id);
    const ride=window.ride;
    assert.equal(ride.crashVerdict.reason,'host-and-unreported-guest');
    assert.deepEqual([...ride.crashVerdict.atFaultUids],['A','D']);
    assert.deepEqual(ids.map(k=>accounts[k].points),round===1 ? [14,23,15] : [8,25,9]);
    assert.deepEqual(ids.map(k=>counts.get(accounts[k])?.count || 0),[round,0,round]);
    assert.deepEqual(ids.map(k=>!!accounts[k].isFrozen),[round===2,false,round===2]);
    assert.equal(ride.pointEntries.filter(item=>item.kind==='penalty').length,2);
    assert.equal(ride.pointEntries.filter(item=>item.kind==='compensation').length,1);
    const unchanged=JSON.stringify(accounts);
    app.report('D',id);
    app.get('processCrashReports')(id);
    assert.equal(JSON.stringify(accounts),unchanged);
    if(round===2) for(const k of ['A','D']) assert.deepEqual(Array.from(accounts[k].autoFreeze.rides,r=>r.rideId),rides);
  }
});

test('共同判责中已报告的同账号另一 UID 不替代缺报席位，也不多结算一次',async t=>{
  const app=await boot(temporaryData(t));
  const id=await app.openRide();
  await prepare(app,id,[]);
  app.report('B',id);
  app.report('D',id);
  assert.equal((await sendStep(app,'B',id,'entered',3)).success,true);
  const ride=app.get('pendingCrashRides').get(id).ride;
  app.get('processCrashReports')(id);
  assert.deepEqual([...ride.crashVerdict.atFaultUids],['A','C']);
  assert.deepEqual(['A','B','D'].map(k=>app.get('userAccounts')[k].points),[14,15,23]);
  assert.equal(app.get('crashFreezeState').get(app.get('userAccounts').B).count,1);
});

test('仅四人车两名不同队员失败且房主和另一席都未报才共同判责，重复、非四人和房主报告走旧规则',async t=>{
  const app=await boot(temporaryData(t));
  const id=await app.openRide();
  await prepare(app,id,[]);
  app.report('B',id);
  app.report('B',id);
  const window=app.get('pendingCrashRides').get(id);
  const faults=(riders,reports)=>[...app.get('determineFaultUids')({...window.ride,riders},reports)];
  assert.equal(window.reports.length,1);
  assert.deepEqual(faults(seats,[...window.reports,...window.reports]),['B']);
  app.report('C',id);
  assert.deepEqual(faults(seats.slice(0,3),window.reports),['A']);
  assert.deepEqual(faults([...seats,{uid:'E'}],window.reports),['B','C']);
  assert.deepEqual(faults(seats,[...window.reports,{uid:'D',crashType:'旧类型'}]),['B','C']);
  assert.deepEqual(faults(seats,window.reports),['A','D']);
  app.report('A',id);
  assert.deepEqual(faults(seats,window.reports),['B','C']);
  app.report('D',id);
  assert.deepEqual(faults(seats,window.reports),['A']);
});

test('已确认进场或占位免用共同判责，申请、其他车、其他席位和房主的 P 位不能代替本人', async t=>{
  for (const [stage,player,confirmed] of [
    ['entered',2,true],['lateEntered',3,true],['arrived',2,true],['handoff',3,true],
    ['started'],['joining'],['requested'],['joinTimeout'],['arrivalUnknown',3],['finished']
  ]) {
    const app=await boot(temporaryData(t));
    const old=await app.openRide();
    await prepare(app,old,[]);
    const id=await app.openRide();
    await prepare(app,id,[]);
    app.report('C',id);
    app.report('B',id);
    const ride=app.get('pendingCrashRides').get(id).ride;
    assert.equal((await sendStep(app,'D',old,'entered',2)).success,true);
    assert.equal((await sendStep(app,'A',id,'ready',4)).success,true);
    assert.equal((await sendStep(app,'C',id,'arrived',4)).success,true);
    app.clock.now=ride.crashDeadline-1;
    assert.equal((await sendStep(app,'D',id,stage,player)).success,true);
    app.clock.now++;
    app.get('processCrashReports')(id);
    assert.deepEqual([...ride.crashVerdict.atFaultUids],confirmed ? ['C','B'] : ['A','D'],stage);
    assert.equal(ride.crashVerdict.reason,confirmed ? 'reported-failures' : 'host-and-unreported-guest');
  }
});

test('未报告队员恰在收证截止或结案后补报，按服务端收到时刻标注，旧时间和迟报不能重新判责',async t=>{
  for(const settled of [true,false]){
    const app=await boot(temporaryData(t));
    const id=await app.openRide();
    await prepare(app,id,[]);
    app.report('B',id);
    app.report('C',id);
    const ride=app.get('pendingCrashRides').get(id).ride;
    const at=app.clock.now;
    app.clock.now=ride.crashDeadline;
    if(settled) app.get('processCrashReports')(id);
    const late=()=>sendStep(app,'D',id,'entered',3,{at,receivedAt:at,late:false});
    assert.equal((await late()).success,true);
    app.report('D',id);
    app.get('processCrashReports')(id);
    assert.deepEqual([...ride.crashVerdict.atFaultUids],['A','D']);
    const balance=JSON.stringify(app.get('userAccounts'));
    await late();
    app.get('processCrashReports')(id);
    const steps=(await getProgress(app,id)).filter(s=>s.stage==='entered');
    assert.equal(steps.length,1);
    assert.equal(steps[0].late,true);
    assert.equal(steps[0].receivedAt,at+120000);
    assert.equal(JSON.stringify(app.get('userAccounts')),balance);
  }
});

test('进度副本失败时保留旧版占位的登记时间，重启不丢证也不使用迟到登记',async t=>{
  for (const timely of [true,false]) {
    const app=await startPlaceholderRide(t);
    const id=app.rideId;
    await app.enter('A',1);
    app.report('B',id);
    app.report('C',id);
    const deadline=app.get('pendingCrashRides').get(id).ride.crashDeadline;
    app.clock.now=deadline-Number(timely);
    const move=app.disk.renameSync;
    app.disk.renameSync=(from,to)=>{
      if (path.dirname(to)===app.get('rideProgressDir')) throw Error('模拟进度副本写入失败');
      move(from,to);
    };
    await app.enter('D',2);
    app.disk.renameSync=move;
    assert.equal(app.get('placeholderRides').get(id).seats[3].registeredAt,app.clock.now);
    assert.equal((await getProgress(app,id)).filter(s=>s.stage==='registered').length,1);
    const next=await restartPlaceholderRide(app,1000);
    const ride=next.get('pendingCrashRides').get(id).ride;
    next.get('processCrashReports')(id);
    assert.deepEqual([...ride.crashVerdict.atFaultUids],timely ? ['B','C'] : ['A','D']);
  }
});

test('有效进场首次收件遇读写失败，判责保留原时间，重启和迟到重试均不误罚或重复入账', async t=>{
  for (const stage of ['entered','lateEntered','arrived','handoff']) for (const fail of ['读取','写入']) {
    for (const restart of [false,true]) {
      const dir=temporaryData(t);
      const app=await boot(dir);
      const id=await app.openRide();
      await prepare(app,id,[]);
      if(fail==='读取') await sendStep(app,'D',id,'joining');
      app.report('B',id);
      app.report('C',id);
      const deadline=app.get('pendingCrashRides').get(id).ride.crashDeadline;
      const received=deadline-1000;
      const at=received-100;
      app.clock.now=received;
      const {file}=app.get('readRideProgress')(id);
      const op=fail==='读取'?'readFileSync':'renameSync';
      const original=app.disk[op];
      app.disk[op]=(...args)=>{
        if(args[fail==='读取'?0:1]===file) throw Error('模拟进度文件暂时不可用');
        return original(...args);
      };
      const payload={type:'report-ride-progress',uid:'D',rideId:id,stage,player:2,reportId:'重复补交',at};
      await app.send('D',payload);
      assert.equal(app.messages.at(-1).data.retryable,true);
      app.disk[op]=original;
      const current=restart ? await boot(dir,{now:deadline}) : app;
      current.clock.now=deadline;
      const ride=current.get('pendingCrashRides').get(id).ride;
      current.get('processCrashReports')(id);
      assert.deepEqual([...ride.crashVerdict.atFaultUids],['B','C'],[stage,fail,restart].join('/'));
      const accounts=current.get('userAccounts');
      assert.deepEqual(['A','B','D'].map(k=>accounts[k].points),[22,15,23]);
      assert.deepEqual(['A','B','D'].map(k=>current.get('crashFreezeState').get(accounts[k])?.count || 0),[0,restart?0:1,0]);
      current.clock.now+=60000;
      await current.send('D',payload);
      assert.equal(current.messages.at(-1).data.success,true);
      await current.send('D',{...payload,reportId:'另一个重试号'});
      const entries=(await getProgress(current,id)).filter(s=>s.stage===stage);
      assert.deepEqual(entries.map(s=>[s.at,s.receivedAt,!!s.late]),[[at,received,false]]);
      current.get('processCrashReports')(id);
      assert.deepEqual(['A','B','D'].map(k=>accounts[k].points),[22,15,23]);
    }
  }
});

test('旧版本占位登记缺时间，升级只认恢复时刻，重连不得倒填截止后的未知时间',async t=>{
  for(const before of [true,false]) for(const timely of [true,false]) {
    const app=await startPlaceholderRide(t);
    const id=app.rideId;
    await app.enter('A',1);
    await app.enter('D',2);
    const file=app.get('PLACEHOLDER_FILE');
    const records=JSON.parse(fs.readFileSync(file));
    for (const row of records) for (const seat of row.seats) delete seat.registeredAt;
    fs.writeFileSync(file,JSON.stringify(records));
    const progress=app.get('readRideProgress')(id);
    fs.writeFileSync(progress.file,JSON.stringify({rideId:id,steps:progress.steps.filter(s=>s.stage!=='registered')}));
    if(before) {app.report('B',id);app.report('C',id);}
    const restored=await restartPlaceholderRide(app,timely?20000:120000);
    const received=restored.clock.now;
    await restored.enter('A',1);
    await restored.enter('D',2);
    assert.equal(restored.ack().accepted,true);
    if(!before){restored.report('B',id);restored.report('C',id);}
    const ride=restored.get('pendingCrashRides').get(id).ride;
    restored.clock.now=ride.crashDeadline;
    restored.get('processCrashReports')(id);
    const eligible=!before || timely;
    assert.deepEqual([...ride.crashVerdict.atFaultUids],eligible ? ['B','C'] : ['A','D']);
    const step=(await getProgress(restored,id)).filter(s=>s.stage==='registered');
    assert.deepEqual(step.map(s=>[s.uid,s.receivedAt,!!s.late]),[['D',received,!eligible]]);
  }
});

test('占位交接已过两小时清理期，主进度写入失败的及时登记仍独立保存',async t=>{
  for(const restart of [true,false]) for(const elapsed of [7199000,7201000]) {
    const expirations=[];
    const app=await startPlaceholderRide(t,false,{onTimeout(fn,ms){if(ms===7200000) expirations.push(fn);}});
    const id=app.rideId;
    await app.enter('A',1);
    const rename=app.disk.renameSync;
    app.disk.renameSync=(from,to)=>{
      if(path.dirname(to)===app.get('rideProgressDir')) throw Error('模拟登记副本失败');
      rename(from,to);
    };
    await app.enter('D',2);
    app.disk.renameSync=rename;
    app.clock.now+=elapsed;
    if(elapsed>7200000){for(const fn of expirations) fn();await new Promise(setImmediate);}
    app.report('B',id);
    app.report('C',id);
    app.clock.now+=120000;
    if(elapsed<7200000){for(const fn of expirations) fn();await new Promise(setImmediate);}
    assert.equal(app.get('placeholderRides').has(id),false);
    const current=restart?await restartPlaceholderRide(app):app;
    const ride=current.get('pendingCrashRides').get(id).ride;
    current.get('processCrashReports')(id);
    assert.deepEqual([...ride.crashVerdict.atFaultUids],['B','C']);
    assert.equal((await getProgress(current,id)).filter(s=>s.stage==='registered').length,1);
  }
});

test('入场进度与备用收件记录同时写失败时不按缺报扣分，恢复后只补写原始收件时间一次',async t=>{
  let restarts=0;
  const app=await boot(temporaryData(t),{execFile(_cmd,_args,done){restarts++;done(null,'','');}});
  const id=await app.openRide();
  await prepare(app,id,[]);
  app.report('B',id);
  app.report('C',id);
  const ride=app.get('pendingCrashRides').get(id).ride;
  const before=JSON.stringify(app.get('userAccounts'));
  const append=app.disk.appendFileSync,rename=app.disk.renameSync;
  app.disk.appendFileSync=()=>{throw Error('备用收件写入失败');};
  app.disk.renameSync=(from,to)=>{
    if(path.dirname(to)===app.get('rideProgressDir')) throw Error('主进度写入失败');
    rename(from,to);
  };
  const received=ride.crashDeadline-1000;
  app.clock.now=received;
  assert.equal((await sendStep(app,'D',id,'entered',2)).retryable,true);
  app.clock.now+=2000;
  assert.equal((await sendStep(app,'D',id,'entered',2)).retryable,true);
  app.get('processCrashReports')(id);
  assert.equal(ride.crashVerdict,undefined);
  assert.equal(JSON.stringify(app.get('userAccounts')),before);
  await app.get('executeServerRestart')();
  assert.equal(restarts,0);
  app.disk.appendFileSync=append;
  app.disk.renameSync=rename;
  await app.get('saveAllData')();
  assert.equal(app.get('pendingEntryReceipts').size,0);
  app.get('processCrashReports')(id);
  assert.deepEqual([...ride.crashVerdict.atFaultUids],['B','C']);
  const entries=await getProgress(app,id);
  assert.deepEqual(entries.map(s=>[s.uid,s.receivedAt,!!s.late]),[['D',received,false]]);
});

test('进度损坏时暂停判责，仅保留一次重试，恢复后按原截止时间核对且不重复扣分', async t=>{
  const app=await boot(temporaryData(t));
  const id=await app.openRide();
  await prepare(app,id,[]);
  app.report('B',id);
  app.report('C',id);
  await sendStep(app,'D',id,'arrived',2);
  const pending=app.get('pendingCrashRides').get(id);
  const deadline=pending.ride.crashDeadline;
  const {file}=app.get('readRideProgress')(id);
  const raw=fs.readFileSync(file);
  const before=JSON.stringify(app.get('userAccounts'));
  app.clock.now=deadline;
  for(const bad of ['{',JSON.stringify({rideId:'其他车',steps:[]})]){
    fs.writeFileSync(file,bad);
    const old=pending.timeoutId;
    app.get('processCrashReports')(id);
    assert.notEqual(pending.timeoutId,old);
    assert.equal(app.get('timerManager').timers.has(old),false);
    assert.equal(pending.ride.crashDeadline,deadline);
    assert.equal(pending.ride.crashVerdict,undefined);
    assert.equal(JSON.stringify(app.get('userAccounts')),before);
  }
  fs.writeFileSync(file,raw);
  app.clock.now+=120000;
  app.get('processCrashReports')(id);
  assert.deepEqual([...pending.ride.crashVerdict.atFaultUids],['B','C']);
  assert.equal(app.get('userAccounts').B.points,15);
  assert.equal(app.get('crashFreezeState').get(app.get('userAccounts').B).count,1);
  app.get('processCrashReports')(id);
  assert.equal(app.get('userAccounts').B.points,15);
});

test('房主已报但未确认名单时 BC 失败判 BC，全队 BCD 失败判 A，房主已确认的在场席位排除', async t => {
  const app = await boot(temporaryData(t));
  const cases = [
    { failed: ['B', 'C'], expected: ['B', 'C'], host: { evidenceVersion: 2, enteredUids: [] } },
    { failed: ['B', 'C', 'D'], expected: ['A'] },
    { failed: ['B', 'C'], expected: ['C'], host: { evidenceVersion: 2, enteredUids: ['B'] } }
  ];
  for (const { failed, expected, host } of cases) {
    const id = await app.openRide();
    await prepare(app, id, []);
    if (host) app.report('A', id, host);
    for (const uid of failed) app.report(uid, id);
    app.report(failed[0], id);
    const window = app.get('pendingCrashRides').get(id);
    assert.equal(window.reports.length, failed.length + (host ? 1 : 0));
    assert.deepEqual([...app.get('determineFaultUids')(window.ride, window.reports)], expected);
    const accounts = app.get('userAccounts');
    const oldPoints = accounts.B.points;
    app.get('processCrashReports')(id);
    assert.equal(accounts.B.points - oldPoints, expected.includes('A') ? 0 : -8);
    app.report('D', id);
    assert(!app.get('pendingCrashRides').has(id));
  }
});

test('实际双层报告的归责结论随车次持久化，重启后保留原结论', async t => {
  const cases = [
    { name: '房主确认 C 缺席', reports: [['A', {
      evidenceVersion: 2, enteredUids: ['B', 'D'], missingUids: ['C']
    }]], expected: ['C'], reason: 'verified-missing' },
    { name: 'B/C 自报失败，房主与 D 未报', reports: [['B'], ['C']], expected: ['A', 'D'], reason: 'host-and-unreported-guest' },
    { name: '全部队员自报失败', reports: [['B'], ['C'], ['D']], expected: ['A'], reason: 'all-guests-failed' },
    { name: '只有房主超时报告', reports: [['A']], expected: [], reason: 'insufficient-evidence' },
    { name: '已入场证据排除失败自报', reports: [
      ['A', { evidenceVersion: 2, enteredUids: ['B', 'C', 'D'], missingUids: [] }], ['B']
    ], expected: [], reason: 'insufficient-evidence' },
    { name: '旧昵称证据不足以归责', reports: [['A', {
      enteredPlayers: ['B', 'D'], notEnteredPlayers: ['C']
    }]], expected: [], reason: 'insufficient-evidence' }
  ];
  for (const { name, reports, expected, reason } of cases) {
    await t.test(name, async t => {
      const dir = temporaryData(t);
      const app = await boot(dir);
      const id = await app.openRide();
      await prepare(app, id, []);
      for (const [uid, evidence] of reports) {
        // 桌面客户端把文件 params 包到 crashInfo，内部仍有脚本生成的 crashInfo。
        await app.send(uid, {
          type: 'report-crash', reportId: id + '-' + uid, rideIdentifier: id,
          crashInfo: { rideIdentifier: id, crashInfo: {
            reporter: { uid }, crashType: uid === 'A' ? 'waitForExpectedPlayers' : 'playerTimeoutEnterWorld',
            ...evidence
          } }
        });
        assert.equal(app.messages.at(-1).data.success, true);
      }
      app.get('processCrashReports')(id);
      const verdict = {
        status: expected.length ? 'attributed' : 'unresolved', atFaultUids: expected,
        reason, decidedAt: app.clock.now
      };
      const dayPath = path.join(dir, 'rideRecords', id.slice(0, 10) + '.json');
      const saved = JSON.parse(fs.readFileSync(dayPath, 'utf8')).find(ride => ride.rideId === id);
      assert.equal(saved.status, 'crashed');
      assert.deepEqual(saved.crashVerdict, verdict);
      assert.equal(saved.crashReports.length, reports.length);
      const next = await boot(dir, { now: app.clock.now + 1000 });
      const restored = next.get('rideRecords').find(ride => ride.rideId === id);
      assert.deepEqual(JSON.parse(JSON.stringify(restored.crashVerdict)), verdict);
      next.report('D', id);
      assert(!next.get('pendingCrashRides').has(id));
      assert.deepEqual(JSON.parse(JSON.stringify(restored.crashVerdict)), verdict);
    });
  }
});

test('判责账户写盘失败不发布结论，重试仅提交一次积分与结论', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const id = await app.openRide();
  await prepare(app, id, []);
  app.report('A', id, { evidenceVersion: 2, enteredUids: ['B', 'D'], missingUids: ['C'] });
  const accounts = app.get('userAccounts');
  const before = accounts.B.points;
  const dayPath = path.join(dir, 'rideRecords', id.slice(0, 10) + '.json');
  const savedRide = () => JSON.parse(fs.readFileSync(dayPath, 'utf8')).find(ride => ride.rideId === id);
  const rename = app.disk.renameSync;
  app.disk.renameSync = (from, to) => {
    if (to === app.get('USER_ACCOUNTS_FILE')) throw new Error('模拟判责账户写入失败');
    rename(from, to);
  };
  app.get('processCrashReports')(id);
  assert.equal(accounts.B.points, before);
  assert.equal(savedRide().status, 'completed');
  assert.equal(savedRide().crashVerdict, undefined);
  assert.equal(app.get('pendingCrashRides').get(id).ride.crashVerdict, undefined);
  assert.equal(app.logs.filter(line => line.includes('炸车处理结果')).length, 0);
  assert.equal(app.get('crashFreezeState').get(accounts.B), undefined);

  app.disk.renameSync = rename;
  app.clock.now += 120000;
  app.get('processCrashReports')(id);
  const saved = savedRide();
  assert.equal(saved.status, 'crashed');
  assert.deepEqual(saved.crashVerdict, {
    status: 'attributed', atFaultUids: ['C'], reason: 'verified-missing', decidedAt: app.clock.now
  });
  assert.equal(accounts.B.points, before - 8);
  assert.equal(app.get('crashFreezeState').get(accounts.B).count, 1);
  app.get('processCrashReports')(id);
  assert.equal(accounts.B.points, before - 8);
  assert.deepEqual(savedRide().crashVerdict, saved.crashVerdict);
});

test('归责账户已提交但车次写盘失败，重启补写相同结论且不重复扣分', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const id = await app.openRide();
  await prepare(app, id, []);
  app.report('B', id);
  const before = app.get('userAccounts').B.points;
  const rename = app.disk.renameSync;
  app.disk.renameSync = (from, to) => {
    if (path.dirname(to) === path.join(dir, 'rideRecords')) throw new Error('模拟判责记录写入失败');
    rename(from, to);
  };
  app.get('processCrashReports')(id);
  const verdict = {
    status: 'attributed', atFaultUids: ['B'], reason: 'reported-failures', decidedAt: app.clock.now
  };
  assert.equal(app.get('userAccounts').B.points, before - 8);
  const journal = app.get('userAccounts').A.pendingRideWrites[id];
  assert.deepEqual(JSON.parse(JSON.stringify(journal.patch.crashVerdict)), verdict);
  const next = await boot(dir, { now: app.clock.now + 1000 });
  const restored = next.get('rideRecords').find(ride => ride.rideId === id);
  assert.equal(restored.status, 'crashed');
  assert.deepEqual(JSON.parse(JSON.stringify(restored.crashVerdict)), verdict);
  assert.equal(next.get('userAccounts').B.points, before - 8);
  next.report('B', id);
  assert.equal(next.get('userAccounts').B.points, before - 8);
});

test('收益回执丢失后跨重启、跨四点重试保留真零且只落盘一次', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const gain = { type: 'report-gain', reportId: 'g1', gameAccount: '角色', expGain: 0, moraGain: 150001 };
  app.clock.now = Date.parse('2024-03-01T03:59:00+08:00');
  await app.send('B', gain);
  assert.equal(app.messages.at(-1).data.success, true);
  const next = await boot(dir);
  await next.send('B', gain);
  assert.equal(next.messages.at(-1).data.success, true);
  const readDay = day => JSON.parse(fs.readFileSync(path.join(dir, 'gainRecords', day + '.json')));
  assert.equal(readDay('2024-02-29').B.length, 1);
  assert.equal(readDay('2024-02-29').B[0].expGain, 0);
  assert(!Object.hasOwn(readDay('2024-02-29').B[0], 'moraGain'));
  assert.equal(readDay('2024-03-01').B, undefined);
});

test('管理请求按连接鉴权，账户列表脱敏且房权落盘后回执', async t => {
  const app = await boot(temporaryData(t));
  const socketId = 'admin-socket';
  const accountId = 'B';
  const adminPassword = 'admin-fixture-only';
  app.get('adminAccounts')[accountId] = { username: '测试管理员', password: adminPassword };
  const admin = app.connect(socketId);
  const latest = () => app.messages.at(-1).data;

  const list = { type: 'get-all-accounts' };
  await app.send('A', list);
  assert.equal(latest().message, '权限不足');
  const login = { type: 'login', accountId, isAdminLogin: true };
  await app.send(socketId, login);
  const { type, key } = latest();
  assert.equal(type, 'login-key');
  const password = require('node:crypto').createHash('sha256').update(adminPassword + key).digest('hex');
  await app.send(socketId, { ...login, password, key });
  assert.equal(latest().type, 'login-success');
  assert.equal(latest().isAdmin, true);

  const users = app.get('userAccounts');
  Object.assign(users.B, { username: '测试用户', password: 'user-fixture-only', lastRide: app.clock.now });
  await app.send(socketId, list);
  assert.equal(latest().type, 'all-accounts');
  assert.deepEqual({ ...latest().data.B }, {
    username: '测试用户', isAdmin: false, isFrozen: false, lastRide: app.clock.now
  });

  const room = '测试房间';
  app.get('rooms').push({ name: room, mode: 'none', count: 4 });
  const revoke = { type: 'update-room-permission', accountId: 'B', room, isGranted: false };
  const accountsFile = app.get('USER_ACCOUNTS_FILE');
  await app.get('saveData')(accountsFile, users);
  const savedRooms = () => JSON.parse(fs.readFileSync(accountsFile, 'utf8')).B.rooms;
  const rename = app.disk.renameSync;
  const failAccountsRename = (from, to) => {
    if (to === accountsFile) throw new Error('模拟账户文件写入失败');
    rename(from, to);
  };
  app.disk.renameSync = failAccountsRename;
  const replyStart = app.messages.length;
  try {
    await app.send(socketId, revoke);
  } finally {
    app.disk.renameSync = rename;
  }
  assert.deepEqual(app.messages.slice(replyStart).map(reply => reply.data.type), ['error']);
  assert(users.B.rooms.includes(room));
  assert(savedRooms().includes(room));

  await app.send(socketId, revoke);
  assert.deepEqual({ ...latest() }, { ...revoke, type: 'permission-updated', message: '房间权限已移除' });
  assert(!users.B.rooms.includes(room));
  assert(!savedRooms().includes(room));

  const fromRoom = '测试源房间';
  app.get('rooms').push({ name: fromRoom, mode: 'none', count: 4 });
  users.B.rooms.push(fromRoom);
  const sourceRoom = app.get('getOrCreateRoom')(fromRoom);
  for (const seat of seats.slice(1, 3)) {
    sourceRoom.users.push({ ...seat });
    app.get('setConnectionUserInfo')(seat.socketId, { uid: seat.uid, roomName: fromRoom });
  }
  const move = { type: 'move-user', uid: 'B', fromRoom, toRoom: room };
  await app.send(socketId, { ...move, confirmGrantPermission: 'true' });
  assert.equal(latest().type, 'move-user-permission-required');
  const confirmedMove = { ...move, confirmGrantPermission: true };
  app.disk.renameSync = failAccountsRename;
  try {
    await app.send(socketId, confirmedMove);
  } finally {
    app.disk.renameSync = rename;
  }
  assert.equal(latest().type, 'error');
  assert(sourceRoom.users.some(user => user.uid === 'B'));
  assert(!users.B.rooms.includes(room));
  assert(!savedRooms().includes(room));
  await app.send(socketId, confirmedMove);
  assert(app.messages.some(reply => reply.uid === socketId && reply.data.type === 'user-moved'));
  assert(savedRooms().includes(room));
  await app.send(socketId, { type: 'get-online-users' });
  const connections = latest().data.find(user => user.accountId === 'B').sockets;
  assert.equal(connections.find(socket => socket.socketId === 'B').roomName, room);
  assert.equal(connections.find(socket => socket.socketId === 'C').roomName, fromRoom);
  await app.send(socketId, { type: 'toggle-user-status', uid: 'B', roomName: room });
  const offline = app.messages.findLast(reply => reply.uid === socketId && reply.data.type === 'user-offline-success');
  assert.deepEqual({ ...offline.data.data }, { uid: 'B', room });

  for (const requestType of ['upload-client-package', 'upload-group-purchasing-package']) {
    await app.send(socketId, { type: requestType, fileName: 'wrong-name' });
    assert.equal(latest().type, 'error');
    assert.equal(latest().requestType, requestType);
  }

  const counts = app.get('getTotalConnections');
  const connectionsBefore = counts();
  admin.disconnect();
  assert.equal(counts(), connectionsBefore - 1);
  assert.equal(app.get('getConnectionBySocketId')(socketId), null);
  assert.equal(app.get('getConnectionBySocketId')('B').isAdmin, false);
});

test('全局冻结拦住已安排的撮合，用户仍可上下线，解冻后排队自动恢复', async t => {
  const app = await boot(temporaryData(t));
  app.connect('control');
  app.connect('observer');
  app.get('adminConnections').set('admin', {
    adminInfo: { username: '管理员' },
    connections: [{ socketId: 'control' }, { socketId: 'observer' }]
  });
  const room = '测试房间';
  app.get('rooms').push({ name: room, mode: 'random', count: 2 });
  const timerManager = app.get('timerManager');
  const schedule = timerManager.setTimeout.bind(timerManager);
  const checks = new Map();
  timerManager.setTimeout = (callback, delay) => {
    const id = schedule(callback, delay);
    if (delay === 1000) checks.set(id, callback);
    return id;
  };
  const latest = uid => ({ ...app.messages.findLast(reply => reply.uid === uid).data });
  const online = uid => app.send(uid, { type: 'user-online', username: uid, uid, room });
  const setFrozen = frozen => ({ type: 'set-group-purchasing-frozen', frozen });
  const rideTimers = app.get('roomRideCheckTimers');
  const activeRides = app.get('RideManager.activeRides');

  await online('A');
  await online('B');
  const scheduledBeforeFreeze = checks.get(rideTimers.get(room));
  await app.send('A', setFrozen(true));
  assert.equal(latest('A').message, '权限不足');
  await app.send('control', { type: 'get-server-control' });
  assert.deepEqual(latest('control'), {
    type: 'server-control-status', requestType: 'get-server-control', groupPurchasingFrozen: false
  });
  await app.send('control', setFrozen('true'));
  assert.equal(latest('control').type, 'error');
  await app.send('control', setFrozen(true));
  assert.deepEqual(latest('control'), {
    type: 'server-control-status', requestType: 'set-group-purchasing-frozen', groupPurchasingFrozen: true
  });
  assert.deepEqual(latest('observer'), { type: 'server-control-status', groupPurchasingFrozen: true });
  await scheduledBeforeFreeze();
  assert.equal(activeRides.size, 0);

  await app.send('B', { type: 'user-offline', uid: 'B', room });
  assert(app.messages.some(reply => reply.uid === 'B' && reply.data.type === 'user-offline-success'));
  await online('C');
  await online('D');
  assert(!rideTimers.has(room));
  assert.deepEqual(Array.from(app.get('roomUsers').get(room).users, user => user.uid), ['A', 'C', 'D']);

  await app.send('control', setFrozen(false));
  assert.equal(latest('observer').groupPurchasingFrozen, false);
  await checks.get(rideTimers.get(room))();
  assert.equal(activeRides.size, 1);
  assert.equal(activeRides.values().next().value.riders.length, 2);
});

test('冻结团购保留已经触发的车次和席位启动回执', async t => {
  const app = await boot(temporaryData(t));
  const rideId = await app.openRide();
  app.connect('control');
  app.get('adminConnections').set('admin', {
    adminInfo: { username: '管理员' },
    connections: [{ socketId: 'control' }]
  });
  await app.send('control', { type: 'set-group-purchasing-frozen', frozen: true });
  await prepare(app, rideId, []);
  assert.equal(app.messages.filter(reply => reply.data.type === 'ride-message-2' && reply.data.rideId === rideId).length, seats.length);
  assert.equal(app.get('RideManager.activeRides').size, 0);
});

test('批量解冻先统一落盘，仅为本次解冻账户重置冻结统计', async t => {
  const app = await boot(temporaryData(t));
  app.connect('control');
  app.get('adminConnections').set('admin', {
    adminInfo: { username: '管理员' },
    connections: [{ socketId: 'control' }]
  });
  const request = { type: 'unfreeze-all-users' };
  const latest = () => ({ ...app.messages.at(-1).data });
  const accounts = app.get('userAccounts');
  const states = app.get('crashFreezeState');
  const oldState = { count: 17, ignoredThrough: 2 };
  for (const id of ['A', 'B', 'D']) states.set(accounts[id], oldState);
  for (const id of ['A', 'B']) accounts[id].isFrozen = true;
  app.get('crashReportSequence = 23');

  await app.send('A', request);
  assert.deepEqual(latest(), { type: 'error', message: '权限不足' });

  const accountsFile = app.get('USER_ACCOUNTS_FILE');
  await app.get('saveData')(accountsFile, accounts);
  const saved = () => JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
  const rename = app.disk.renameSync;
  let writes = 0;
  let failWrite = true;
  app.disk.renameSync = (from, to) => {
    if (to === accountsFile) {
      writes++;
      if (failWrite) throw new Error('模拟账户文件写入失败');
    }
    rename(from, to);
  };

  await app.send('control', request);
  assert.equal(latest().type, 'error');
  assert.equal(latest().requestType, request.type);
  for (const id of ['A', 'B']) {
    assert.equal(accounts[id].isFrozen, true);
    assert.equal(saved()[id].isFrozen, true);
    assert.equal(states.get(accounts[id]), oldState);
  }

  failWrite = false;
  await app.send('control', request);
  assert.deepEqual(latest(), { type: 'unfreeze-all-users-success', count: 2 });
  for (const id of ['A', 'B']) {
    assert.equal(accounts[id].isFrozen, false);
    assert.equal(saved()[id].isFrozen, false);
    assert.deepEqual({ ...states.get(accounts[id]) }, { count: 0, ignoredThrough: 23 });
  }
  assert.equal(states.get(accounts.D), oldState);
  assert([...app.get('roomUsers').values()].every(room => room.users.length === 0));

  app.get('crashReportSequence = 24');
  await app.send('control', request);
  assert.deepEqual(latest(), { type: 'unfreeze-all-users-success', count: 0 });
  assert.equal(states.get(accounts.A).ignoredThrough, 23);
  assert.equal(writes, 2);
});

test('北京时间 03:50 和手动重启合并等待，停服失败恢复撮合并允许重试', async t => {
  const dir = temporaryData(t);
  const timers = [];
  const scripts = [];
  const app = await boot(dir, {
    now: Date.parse('2024-03-01T03:49:53+08:00'),
    onTimeout(callback, delay) { timers.push({ callback, delay }); },
    execFile(command, args, callback) { scripts.push({ command, args: [...args], callback }); }
  });
  app.connect('control');
  app.get('adminConnections').set('admin', {
    adminInfo: { username: '管理员' },
    connections: [{ socketId: 'control' }]
  });
  const request = { type: 'restart-server' };
  const latest = () => ({ ...app.messages.at(-1).data });
  async function fire(timer) {
    assert(timer, '应已安排计时回调');
    timer.callback();
    await new Promise(setImmediate);
  }

  await app.send('A', request);
  assert.deepEqual(latest(), { type: 'error', message: '权限不足' });
  const rideId = await app.openRide();
  const activeRides = app.get('RideManager.activeRides');
  const room = '等待撮合';
  app.get('rooms').push({ name: room, mode: 'random', count: 2 });
  const waitingRoom = app.get('getOrCreateRoom')(room);
  for (const uid of ['E', 'F']) {
    app.connect(uid);
    app.get('userAccounts')[uid] = { points: 20, rooms: [room] };
    waitingRoom.users.push({ uid, username: uid, accountId: uid, socketId: uid, notHost: uid !== 'E' });
  }
  const checks = app.get('roomRideCheckTimers');
  app.get('scheduleRideCheck')(room);
  const queuedCheck = timers.at(-1);
  assert(checks.has(room));
  const timedRestart = timers.find(timer => timer.delay === 7000);
  app.clock.now += 7000;
  let start = timers.length;
  await fire(timedRestart);
  await app.send('control', request);
  assert.deepEqual(latest(), { type: 'restart-server-accepted' });
  const attempts = timers.slice(start).filter(timer => timer.delay === 1000);
  assert.equal(attempts.length, 1);
  start = timers.length;
  await fire(attempts[0]);
  assert.equal(scripts.length, 0);
  assert.equal(activeRides.size, 1);
  const retry = timers.slice(start).find(timer => timer.delay === 30000);
  await app.send('control', request);
  assert(!timers.slice(start).some(timer => timer.delay === 1000));

  await fire(queuedCheck);
  assert(!checks.has(room));
  app.get('scheduleRideCheck')(room);
  assert(!checks.has(room));
  assert.equal(activeRides.size, 1);

  await prepare(app, rideId, ['A']);
  await app.send('A', { type: 'ride-started', rideId, uid: 'A', success: true });
  assert.equal(activeRides.size, 0);
  await fire(retry);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].command, 'bash');
  assert.deepEqual(scripts[0].args, [path.join(dir, 'restart-server.sh')]);

  app.get('scheduleRideCheck')(room);
  await app.get('checkAndHandleRideInternal')(room);
  assert(!checks.has(room));
  assert.equal(activeRides.size, 0);

  scripts[0].callback(new Error('模拟重启脚本失败'), '', '');
  assert.equal(latest().requestType, request.type);
  assert.equal(app.messages.at(-1).uid, 'control');
  assert(checks.has(room));

  start = timers.length;
  await app.send('control', request);
  await fire(timers.slice(start).find(timer => timer.delay === 1000));
  assert.equal(scripts.length, 2);
  scripts[1].callback(null, '', '');
});

test('发车时每账户一条积分流水，炸车退分与补偿可逐笔对账，重复报告不重复写入', async t => {
  const app = await boot(temporaryData(t));
  const id = await app.openRide();
  await prepare(app, id, ['B']);
  const events = () => app.logs.filter(line => line.includes('积分变动') && line.includes('ride=' + id));
  assert.equal(events().length, 0);
  await app.send('B', { type: 'ride-started', rideId: id, uid: 'B', success: true });
  assert.equal(events().length, 3);
  assert.match(events().find(s => s.includes('account=A')), /房主.*基础=-3.*首程=0.*变动前=20.*变动=-3.*变动后=17/);
  assert.match(events().find(s => s.includes('account=B')), /队员.*基础=2.*首程=1.*变动前=20.*变动=3.*变动后=23/);
  app.report('B', id);
  app.get('processCrashReports')(id);
  app.report('C', id);
  const b = events().filter(s => s.includes('account=B'));
  assert.equal(b.length, 3);
  assert.match(b[1], /退还.*变动前=23.*变动=-2.*变动后=21/);
  assert.match(b[2], /过错方.*变动前=21.*变动=-6.*变动后=15/);
  assert.equal(app.get('crashFreezeState').get(app.get('userAccounts').B).count, 1);
  assert.equal(app.messages.filter(m => m.uid === 'C' && m.data.type === 'account-state' && m.data.data.points === 15).length, 1);
});

test('首次占位奖励同一轮只发一次，同日重启后可再次领取', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  await prepare(app, await app.openRide(), []);
  assert.equal(app.get('userAccounts').D.points, 22);
  await prepare(app, await app.openRide(), []);
  assert.equal(app.get('userAccounts').D.points, 23);
  const next = await boot(dir, { now: app.clock.now + 60000 });
  await prepare(next, await next.openRide(), []);
  assert.equal(next.get('userAccounts').D.points, 25);
});

test('历史车判责到账后日文件断写，补写前重新上报不能开启第二轮收证', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const id = await app.openRide();
  await prepare(app, id, []);
  app.get('rideRecords').length = 0;
  app.report('B', id);
  const rename = app.disk.renameSync;
  app.disk.renameSync = (from, to) => {
    if (path.dirname(to) === path.join(dir, 'rideRecords')) throw new Error('模拟日文件失败');
    rename(from, to);
  };
  app.get('processCrashReports')(id);
  app.disk.renameSync = rename;
  app.report('B', id);
  assert.equal(app.get('pendingCrashRides').has(id), false);
  app.get('processCrashReports')(id);
  assert.equal(app.get('userAccounts').B.points, 15);
  assert.equal(app.get('userAccounts').B.isFrozen, undefined);
});

test('等待最后一席启动回执时房主或队员已不存在，不得提交空账或单边扣分', async t => {
  for (const missing of ['A', 'D']) {
    const app = await boot(temporaryData(t));
    const id = await app.openRide();
    await prepare(app, id, ['B']);
    delete app.get('userAccounts')[missing];
    await app.send('B', { type: 'ride-started', rideId: id, uid: 'B', success: true });
    const record = app.get('rideRecords')[0];
    assert.equal(record.status, 'cancelled');
    assert.equal(record.charged, false);
    assert.equal(app.get('userAccounts').B.points, 20);
    assert.equal(app.logs.some(s => s.includes('发车积分已提交')), false);
  }
});

test('个人流水、单车明细与管理员调分使用同一余额顺序，重启和重试不重复', async t => {
  const dir = temporaryData(t);
  let app = await boot(dir);
  const id = await app.openRide();
  await prepare(app, id, []);
  app.get('adminConnections').set('管理', { adminInfo: { username: '管理' }, connections: [{ socketId: 'admin' }] });
  app.connect('admin');
  const op = { type: 'edit-user-points', accountId: 'B', operationId: 'adjust_123456789', pointsChange: 5 };
  await app.send('admin', op);
  await app.send('admin', op);
  assert.equal(app.get('userAccounts').B.points, 28);
  assert.equal(app.logs.filter(l => l.includes('管理调分')).length, 1);
  app.report('B', id);
  app.get('processCrashReports')(id);
  for (let i = 0; i < 2; i++) {
    const read = async (uid, type, options) => {
      await app.send(uid, { type, ...options });
      return JSON.parse(JSON.stringify(app.messages.at(-1).data));
    };
    const own = await read('C', 'get-my-point-history');
    assert.equal(own.type, 'my-point-history');
    assert.equal(own.accountId, 'B');
    assert.equal(own.points, 20);
    assert.deepEqual(own.data.map(row => [row.kind, row.before, row.after, row.serial]), [
      ['penalty', 26, 20, 4], ['refund', 28, 26, 3], ['admin', 23, 28, 2], ['ride', 20, 23, 1]
    ]);
    assert.equal(own.data.at(-1).bonus, 1);
    assert.equal(own.data.at(-1).base, 2);
    assert.equal(own.nextBefore, null);
    assert.doesNotMatch(JSON.stringify(own), /adjust_|管理/);
    const [record] = (await read('B', 'get-my-ride-records')).data;
    assert.equal(record.pointEntries, undefined);
    assert.deepEqual(record.myPointChanges.map(row => row.kind), ['ride', 'refund', 'penalty']);
    assert.equal(record.myPointChanges.reduce((sum, row) => sum + row.after - row.before, 0), -5);
    assert.equal((await read('D', 'get-my-point-history', { accountId: 'B' })).type, 'error');
    const [other] = (await read('D', 'get-my-ride-records')).data;
    assert.deepEqual(other.myPointChanges.map(row => row.kind), ['ride', 'refund', 'compensation']);
    if (i === 0) app = await boot(dir, { now: app.clock.now + 60000 });
  }
  app.get('userAccounts').B = { registeredAt: app.clock.now, points: 0 };
  for (const type of ['get-my-ride-records', 'get-my-point-history']) {
    await app.send('B', { type });
    assert.equal(app.messages.at(-1).data.data.length, 0);
  }
});

test('积分分页在同一毫秒内仍保持顺序，主动刷新不误用旧调分回执', async t => {
  const app = await boot(temporaryData(t));
  app.get('adminConnections').set('管理', { adminInfo: { username: '管理' }, connections: [{ socketId: 'admin' }] });
  app.connect('admin');
  app.get('userAccounts').D.pointAdjustments = { old_operation: 1 };
  const change = operationId => app.send('admin', { type: 'edit-user-points', accountId: 'D', pointsChange: 1, operationId });
  await change('old_operation');
  for (let i = 0; i < 31; i++) await change('point_update_' + i);
  const load = async before => {
    await app.send('D', { type: 'get-my-point-history', before });
    return app.messages.at(-1).data;
  };
  const first = await load();
  assert.equal(first.points, 51);
  assert.equal(first.data.length, 30);
  assert.equal(first.nextBefore, 2);
  await change('point_update_31');
  const next = await load(first.nextBefore);
  assert.equal(next.data.length, 1);
  assert.equal(next.data[0].serial, 1);
  assert.equal(next.nextBefore, null);
  assert.equal((await load(-1)).type, 'error');
  app.clock.now += 43 * 86400000;
  assert.equal((await load()).data.length, 0);
});

test('仅按持久化成功的变动生成个人流水，日文件补写后仍能查到历史车的退分', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const id = await app.openRide();
  await prepare(app, id, []);
  app.report('D', id);
  const rename = app.disk.renameSync;
  app.disk.renameSync = () => { throw new Error('模拟账户写入失败'); };
  app.get('processCrashReports')(id);
  await app.send('D', { type: 'get-my-point-history' });
  assert.equal(app.messages.at(-1).data.data.length, 1);
  app.disk.renameSync = (from, to) => {
    if (path.dirname(to) === path.join(dir, 'rideRecords')) throw new Error('模拟日文件失败');
    rename(from, to);
  };
  app.get('processCrashReports')(id);
  app.disk.renameSync = rename;
  const next = await boot(dir);
  next.get('rideRecords').length = 0;
  await next.send('D', { type: 'get-my-point-history' });
  const rows = next.messages.at(-1).data.data;
  assert.deepEqual(Array.from(rows, e => e.after), [15, 21, 22]);
});

test('同车自动上线能收到一次冷却重试通知，手工、手机、旧车、再次重试都拒绝', async t => {
  const app = await boot(temporaryData(t));
  const rideIdentifier = await app.openRide();
  await prepare(app, rideIdentifier, []);
  const online = { type: 'user-online', room: '测试房间', username: 'B', uid: 'B', notHost: true };
  const send = async params => {
    await app.send('B', { ...online, ...params });
    return app.messages.at(-1).data;
  };
  assert.equal((await send()).type, 'error');
  assert.equal((await send({ rideIdentifier: '旧车' })).type, 'error');
  const notice = await send({ rideIdentifier, autoOnlineRequestId: 42 });
  assert.equal(notice.type, 'online-cooldown');
  assert.equal(notice.retryAfterMs, 300000);
  assert.equal(notice.autoOnlineRequestId, 42);
  assert.equal(notice.accountId, 'B');
  assert.equal(notice.data.uid, 'B');
  assert.equal((await send({ rideIdentifier, cooldownRetry: true })).type, 'error');
  const conn = app.get('getConnectionBySocketId')('B').connection;
  conn.isMobile = true;
  assert.equal((await send({ rideIdentifier })).type, 'error');
  delete conn.isMobile;
  app.clock.now += notice.retryAfterMs;
  await send({ rideIdentifier, cooldownRetry: true });
  assert.equal(app.get('roomUsers').get(online.room).users.length, 1);
});

test('撤权落盘后只清目标房间，准备中撤权取消该车且不扣分', async t => {
  const app = await boot(temporaryData(t));
  app.connect('admin');
  app.get('adminConnections').set('管理', { adminInfo: { username: '管理' }, connections: [{ socketId: 'admin' }] });
  const permission = { type: 'update-room-permission', accountId: 'B', room: '测试房间', isGranted: false };
  const account = app.get('userAccounts').B;
  account.rooms.push('待机');
  const id = await app.openRide();
  await app.send('A', { type:'ride-ready', rideId:id, uid:'A', ready:true });
  await app.send('B', { type:'ride-ready', rideId:id, uid:'B', ready:true });
  await app.send('B', { type:'user-online', uid:'B', username:'B', room:'待机', notHost:true });
  await app.send('B', { type:'user-online', uid:'B', username:'B', room:'测试房间', notHost:true });
  await app.send('admin', permission);
  assert.equal(app.get('rideRecords')[0].status, 'cancelled');
  assert.equal(account.points, 20);
  assert.deepEqual(Array.from(app.get('roomUsers').get('测试房间').users, r => r.uid), ['A']);
  assert.deepEqual(Array.from(app.get('roomUsers').get('待机').users, r => r.uid), ['B']);
  await app.send('admin', { ...permission, isGranted: true });
  await app.send('B', { type:'user-online', uid:'B', username:'B', room:'测试房间', notHost:true });
  await app.send('admin', permission);
  assert.equal(app.get('roomUsers').get('测试房间').users.some(r => r.uid === 'B'), false);
  assert.equal(app.get('roomUsers').get('待机').users.length, 1);
});

test('VIP 选择能组满独立桌面的房主，积分房按积分选房主，候补变动不影响原排序', async t => {
  for (const mode of ['vip', 'points']) {
    const app = await boot(temporaryData(t));
    const [a,b,c,d] = seats;
    const spare = { ...a, uid:'A2', notHost:true };
    const fifth = { ...d, uid:'D2', notHost:true };
    const room = { name:'测试房间', mode, count:4, users: [a, spare, { ...b, notHost:false }, c, d, fifth] };
    app.get('rooms').push(room);
    app.get('roomUsers').set(room.name, room);
    app.get('userAccounts').B.points = 30;
    await app.get('checkAndHandleRideInternal')(room.name);
    const [ride] = app.get('RideManager').activeRides.values();
    assert.equal(ride.host.uid, 'B');
    assert.deepEqual(Array.from(ride.teamMembers, m => m.uid), [mode === 'vip' ? 'A2' : 'A', 'C', 'D']);
    room.users.shift();
    for (const r of ride.riders) ride.readyStatus.set(r.uid, r.uid !== 'D');
    app.get('RideManager').handleRideCancel(ride.record.rideId, '测试');
    assert.deepEqual(Array.from(room.users, m => m.uid), [mode === 'vip' ? 'A2' : 'A', 'B', 'C', 'D2']);
  }
});

test('启动后其他 UID 跨房也受桌面保护，到期自动为仍在排队的连接调度', async t => {
  const scheduled = [];
  const app = await boot(temporaryData(t), { onTimeout: (fn, delay) => scheduled.push({ fn, delay }) });
  const id = await app.openRide();
  await prepare(app, id, ['A']);
  await app.send('A', { type:'ride-started', uid:'A', rideId:id, success:true });
  const room = { name: '跨房', mode:'random', count:2, users: seats.slice(0, 2).map(s => ({ ...s, uid: s.uid + '2' })) };
  app.get('rooms').push(room);
  app.get('roomUsers').set(room.name, room);
  for (const user of room.users) app.get('userAccounts')[user.accountId].rooms.push(room.name);
  await app.get('checkAndHandleRideInternal')(room.name);
  assert.equal(app.get('RideManager').activeRides.size, 0);
  assert.equal(room.users.length, 2);
  for (const { fn } of scheduled.filter(e => e.delay === 120000)) fn();
  await Promise.resolve();
  assert.ok(app.get('roomRideCheckTimers').has(room.name));
  await app.get('checkAndHandleRideInternal')(room.name);
  assert.equal(app.get('RideManager').activeRides.size, 1);
});

test('同一笔收益异常重复查询不重复报警，数值改变重新告警，归零不受影响', async t => {
  const dir = temporaryData(t);
  const app = await boot(dir);
  const date = '2024-03-01';
  const write = amount => fs.writeFileSync(path.join(dir, 'gainRecords', date + '.json'),
    JSON.stringify({ A: [{ gameAccount: '测试', expGain: 130000, moraGain: amount }] }));
  const count = () => app.logs.filter(line => line.includes('超过26万')).length;
  write(130001);
  for (const type of ['day', 'week', 'version', 'day']) assert.equal((await app.ranking(type, date)).has('测试'), false);
  assert.equal(count(), 1);
  write(130002);
  await app.ranking('day', date);
  assert.equal(count(), 2);
  write(130000);
  assert.equal((await app.ranking('day', date)).get('测试'), 260000);
  write(130002);
  await app.ranking('day', date);
  assert.equal(count(), 3);
});

test('日志日期、时区、单行、清理异常和并发追加顺序，查询与原始报文默认不写入', async t => {
  const app = await boot(temporaryData(t));
  const batches = [];
  const log = app.get('log');
  const dir = app.get('logDir');
  const read = app.disk.readdirSync;
  let calls = 0;
  app.disk.readdirSync = target => {
    if (target !== dir) return read(target);
    calls++;
    throw new Error('模拟清理失败');
  };
  app.disk.appendFile = (file, text, done) => batches.push({ file, text, done });
  app.clock.now = Date.parse('2024-02-29T15:59:59.000Z');
  app.get('logCallCount = 100');
  log('第一条\r\n伪造\u2028内容', 'points', { accountId:'测试\n换行' });
  app.clock.now += 1000;
  log('第二条');
  log('第三条');
  assert.equal(calls, 1);
  assert.equal(batches.length, 1);
  for (let n = 0; n < batches.length; n++) batches[n].done(null);
  assert.deepEqual(batches.map(batch => path.basename(batch.file)), ['2024-02-29.log','2024-02-29.log','2024-03-01.log']);
  const lines = batches.map(b => b.text).join('').trim().split('\n');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^\[23:59:59\] \[POINTS\] 第一条 伪造 内容 \[account=测试 换行\]$/);
  assert.match(lines[1], /清理旧记录失败/);
  assert.match(lines[2], /^\[00:00:00\] \[INFO\] 第二条$/);
  assert.match(lines[3], /第三条/);
  const marker = '不应进入日志';
  const count = app.logs.length;
  for (const type of ['get-rooms-status', 'get-points-ranking', 'get-my-ride-records']) await app.send('A', { type, content:marker });
  assert.equal(app.logs.length, count);
  await app.send('A', { type:'login', accountId:'A', version:'2.2.1', password:marker });
  assert(!app.logs.some(l => l.includes(marker) || l.includes('未知用户')));
});

test('归责账本提交后日文件暂时无法写入，管理员也能读到已落地的最终状态，账户流水不外发', async t => {
  const app = await boot(temporaryData(t));
  app.connect('admin');
  app.get('adminConnections').set('管理', { adminInfo: { username: '管理' }, connections: [{ socketId:'admin' }] });
  const rideId = await app.openRide();
  await prepare(app, rideId, []);
  app.get('rideRecords').length = 0;
  app.report('B', rideId);
  const rename = app.disk.renameSync;
  app.disk.renameSync = (from, to) => {
    if (path.dirname(to) === app.get('rideRecordsDir')) throw new Error('模拟断写');
    rename(from, to);
  };
  app.get('processCrashReports')(rideId);
  await app.send('admin', { type:'get-ride-records', date:rideId.slice(0,10) });
  const latest = app.messages.at(-1).data;
  assert.equal(latest.type, 'ride-records');
  assert.equal(latest.data.length, 1);
  assert.equal(latest.data[0].status, 'crashed');
  assert.equal(latest.data[0].pointEntries, undefined);
  assert.equal(latest.data[0].crashVerdict.status, 'attributed');
});

test('服务端正常退出会等最后一批日志写完，重复退出信号不重复关服', async t => {
  const app = await boot(temporaryData(t));
  const batches = [], exits = [];
  app.disk.appendFile = (file, text, done) => batches.push({ text, done });
  app.get('process').exit = code => exits.push(code);
  let closes = 0;
  app.get('io').close = callback => { closes++; callback(); };
  app.get('log')('退出前的积分结算', 'points');
  app.get('cleanupAndExit')();
  app.get('cleanupAndExit')();
  assert.equal(closes, 1);
  assert.deepEqual(exits, []);
  assert.equal(batches.length, 1);
  batches[0].done(null);
  assert.deepEqual(exits, []);
  assert.match(batches.at(-1).text, /定时器清理完成[\s\S]*服务器已关闭/);
  batches.at(-1).done(null);
  assert.deepEqual(exits, [0]);
  assert.equal(app.get('writingLogs'), false);
});

async function openCancellingLaunch(t, legacy = []) {
  const scheduled = [];
  const app = await boot(temporaryData(t), { onTimeout: (fn, delay) => scheduled.push({ fn, delay }) });
  app.get('rooms').push({ name: '候补房', mode: 'none', count: 4 });
  const other = { users: seats.map(seat => ({ ...seat, joinedAt: 123, notHost: true, memberOnly: true })) };
  app.get('roomUsers').set('候补房', other);
  for (const account of Object.values(app.get('userAccounts'))) account.rooms.push('候补房');
  const rideId = await app.openRide();
  for (const { uid } of seats) {
    await app.send(uid, { type: 'ride-ready', rideId, uid, ready: true,
      supportsLaunchAck: true, supportsCancelCleanup: !legacy.includes(uid), imageMeta: { hasImage: false } });
  }
  const manager = app.get('RideManager');
  const until = app.clock.now + 120000;
  const ack = (who, success = true, uid = who, id = rideId) =>
    app.send(who, { type: 'ride-cleaned', uid, rideId: id, success });
  const cancel = async () => {
    await app.send('B', { type:'ride-started', uid:'B', rideId, success:true });
    app.clock.now += 3000;
    await app.send('D', { type:'ride-started', uid:'D', rideId, success:false });
    assert.equal(manager.activeRides.size, 0);
    assert.equal(manager.recentCompletedRides.size, 0);
    assert.equal(app.get('rideRecords')[0].charged, false);
    assert.equal(app.get('rideRecords')[0].status, 'cancelled');
  };
  const fire = async delay => {
    for (const event of scheduled.filter(e => e.delay === delay)) event.fn();
    await new Promise(setImmediate);
  };
  return { app, scheduled, rideId, manager, ack, cancel, until, fire, other };
}

test('进程首查、关闭和复核异常按固定原因记录，不采信桌面原始输出',async t=>{
  const { app, rideId, manager } = await openCancellingLaunch(t);
  await app.send('D', { type:'ride-started',uid:'D',rideId,success:false,reasonCode:'BGI_QUERY_TIMEOUT',message:'私有清单' });
  for (const [uid,reasonCode] of [['A','BGI_VERIFY_TIMEOUT'],['B','GAME_CLOSE_FAILED'],['C','GAME_QUERY_FAILED'],['D','GAME_VERIFY_FAILED']]) {
    await app.send(uid, {type:'ride-cleaned',uid,rideId,success:false,reasonCode,message:'私有清单'});
  }
  assert.equal(manager.launchRecoveries.size,0);
  for(const part of ['BGI 进程查询超时','BGI 退出复核超时','原神关闭后仍未确认退出','原神进程查询失败','原神退出复核失败']) {
    assert.ok(app.logs.some(line=>line.includes(part)),part);
  }
  assert.ok(app.logs.every(line=>!line.includes('私有清单')));
});

test('第 15 车混合版本回放，旧端不补排，已确认清理的席位仅在保护到期恢复原房', async t => {
  const { app, rideId, manager, ack, until, fire, other } = await openCancellingLaunch(t, ['B']);
  app.clock.now += 51;
  await app.send('D', { type:'ride-started',uid:'D',rideId,success:false,reasonCode:'DRAGON_START',message:'本机路径不应外传' });
  const cancel = who => app.messages.find(m=>m.uid===who && m.data.type==='ride-cancel').data;
  assert.equal(cancel('B').cleanup, undefined);
  assert.equal(cancel('C').remainingMs,119949);
  assert.ok(app.messages.some(m=>m.uid==='B'&&m.data.type==='error'&&m.data.message.includes('更新客户端')));
  await app.send('D',{type:'ride-cleaned',uid:'D',rideId,success:false,reasonCode:'CLOSE_BGI'});
  await ack('A');
  await ack('C');
  await ack('B');
  assert.equal(manager.launchRecoveries.size,2);
  assert.equal(app.get('roomUsers').get('测试房间').users.length,0);
  assert.equal(app.get('rideRecords')[0].charged,false);
  assert.ok(app.logs.some(s=>s.includes('席位 4 启动失败')&&s.includes('联机一条龙启动失败')));
  assert.ok(app.logs.some(s=>s.includes('本机清理失败')&&s.includes('未能确认 BGI 已关闭')));
  assert.ok(app.logs.every(s=>!s.includes('本机路径不应外传')));
  app.clock.now = until;
  await fire(119949);
  await fire(119949);
  assert.deepEqual(Array.from(other.users,u=>u.uid),['A','C']);
  assert.deepEqual(Array.from(app.get('roomUsers').get('测试房间').users,u=>u.uid),['A','C']);
  assert.equal(manager.launchRecoveries.size,0);
  assert.equal(manager.recentCompletedRides.size,0);
});

test('准备拒绝只记录固定原因，原连接的同账号手机可见，其他席位不收到个人配置细节',async t=>{
  const app=await boot(temporaryData(t));
  const id=await app.openRide();
  const addMobile = (account,id) => {
    app.connect(id);
    app.get('userConnections').get(account).connections.push({socketId:id,isMobile:true,connectionId:id});
  };
  addMobile('B','同账号手机');
  addMobile('A','其他手机');
  for(const uid of ['B','A','C','D']) {
    await app.send(uid,{type:'ride-ready',uid,rideId:id,ready:uid==='C'||uid==='D',
      reasonCode:uid==='B'?'UID_MISMATCH':'含路径和换行的无效原因\n模拟',message:'本机路径不应外传'});
  }
  const notices=app.messages.filter(m=>m.data.type==='ride-error');
  const own=notices.find(m=>m.uid==='同账号手机').data;
  assert.equal(own.uid,'B');
  assert.match(own.message,/UID 与发车调度不一致/);
  assert.ok(notices.filter(m=>m.uid!=='同账号手机').every(m=>!m.data.message.includes('UID 与发车调度不一致')));
  assert.ok(app.logs.some(line=>line.includes('未就绪，原因：UID')||line.includes('未就绪，原因：游戏名')));
  assert.ok(app.logs.some(line=>line.includes('未就绪，原因：客户端未提供具体原因')));
  assert.ok(app.logs.every(line=>!line.includes('含路径和换行')&&!line.includes('本机路径不应外传')));
  assert.equal(app.get('rideRecords')[0].charged,false);
  assert.deepEqual(Array.from(app.get('roomUsers').get('测试房间').users,u=>u.uid),['C','D']);
});

test('启动失败后四席含失败席原时刻恢复多房，原位置及选项不变，迟到和错连接回执无效', async t => {
  const { app, rideId, manager, ack, cancel, until, fire, other } = await openCancellingLaunch(t);
  await app.send('B', { type:'user-online', uid:'B', username:'B', room:'测试房间', notHost:true });
  assert.equal(manager.pendingOnlineRequests.size, 1);
  app.clock.now += 14000;
  await cancel();
  assert.equal(manager.pendingOnlineRequests.size, 0);
  const messages = app.messages.filter(m => m.data.type === 'ride-cancel');
  assert.equal(messages.length, 4);
  assert.ok(messages.every(m => m.data.cleanup && m.data.remainingMs === 103000 && m.data.originalRooms.length === 2));
  await ack('C', true, 'B');
  await ack('B', true, 'B', '别车');
  await ack('B', 'yes');
  assert.equal(manager.launchRecoveries.get('B').cleaned, false);
  await app.send('B', { type:'user-online', uid:'B', username:'B', room:'测试房间', notHost:true });
  assert.equal(app.messages.at(-1).data.type, 'error');
  for (const who of ['D', 'A', 'C', 'B']) {
    await ack(who);
    await ack(who, false);
    await app.send(who, { type:'ride-started', uid:who, rideId, success:true });
  }
  other.users.push({ uid:'新来者' });
  app.clock.now = until - 1;
  await fire(103000);
  assert.equal(other.users.length, 1);
  assert.equal(manager.launchRecoveries.size, 4);
  app.clock.now++;
  await fire(1);
  assert.equal(manager.launchRecoveries.size, 0);
  assert.deepEqual(Array.from(other.users, u => u.uid), ['A','B','C','D','新来者']);
  assert.ok(other.users.slice(0,4).every(u => u.joinedAt === 123 && u.memberOnly && u.notHost));
  const original = app.get('roomUsers').get('测试房间').users;
  assert.deepEqual(Array.from(original, u => u.uid), ['A','B','C','D']);
  assert.ok(!original[0].notHost);
  await ack('A');
  await fire(103000);
  await fire(120000);
  assert.equal(app.messages.filter(m => m.data.type === 'ride-requeue').length, 4);
  assert.ok(Object.values(app.get('userAccounts')).every(user => user.points === 20 && !user.isFrozen));
  await app.send('B', { type:'user-offline', uid:'B', room:'测试房间', cancelledRideId:rideId });
  assert.equal(original.length, 4);
});

test('原车手工退出仍清理本机，待重排可撤掉单房；清理失败、无回执、旧版都不会被自动上线', async t => {
  const { app, rideId, manager, ack, until, fire, other } = await openCancellingLaunch(t, ['A']);
  app.clock.now += 2500;
  await app.send('C', { type:'user-offline', uid:'C', room:'测试房间' });
  const notice = who => app.messages.find(m => m.uid === who && m.data.type === 'ride-cancel').data;
  assert.equal(notice('A').cleanup, undefined);
  assert.equal(notice('C').cleanup, true);
  assert.equal(notice('C').originalRooms.length, 0);
  assert.equal(manager.launchRecoveries.size, 2);
  await app.send('C', { type:'user-offline', uid:'B', room:'测试房间', cancelledRideId:rideId });
  assert.equal(manager.launchRecoveries.get('B').removedUsersCache.length, 2);
  await app.send('B', { type:'user-offline', uid:'B', room:'测试房间', cancelledRideId:rideId });
  assert.equal(manager.launchRecoveries.get('B').removedUsersCache.length, 1);
  for (const uid of ['A','B','C']) await ack(uid);
  await ack('D', false);
  await ack('D');
  app.clock.now = until;
  await fire(117500);
  assert.deepEqual(Array.from(other.users, u => u.uid), ['B']);
  assert.equal(app.get('roomUsers').get('测试房间').users.length, 0);
  assert.equal(manager.launchRecoveries.size, 0);
});

test('启动超时也清理；撤权、冻结或原桌面断开永久撤销相应资格，只有清理成功才允许恢复', async t => {
  const { app, manager, ack, until, fire, other } = await openCancellingLaunch(t);
  app.clock.now += 90000;
  await fire(90000);
  assert.equal(manager.launchRecoveries.size, 4);
  assert.ok(app.messages.filter(m => m.data.type === 'ride-cancel').every(m => m.data.remainingMs === 30000));
  app.connect('admin');
  app.get('adminConnections').set('管理', { adminInfo: { username: '管理' }, connections: [{ socketId: 'admin' }] });
  const perm = { type:'update-room-permission', accountId:'A', room:'候补房', isGranted:false };
  await app.send('admin', perm);
  await app.send('admin', { ...perm, isGranted:true });
  const account = app.get('userAccounts').B;
  account.isFrozen = true;
  app.get('offlineFrozenAccount')('B');
  account.isFrozen = false;
  app.connect('D').disconnect();
  assert.equal(manager.launchRecoveries.size, 1);
  app.clock.now = until;
  await fire(30000);
  assert.equal(app.get('roomUsers').get('测试房间').users.length, 0);
  await ack('A');
  assert.deepEqual(Array.from(app.get('roomUsers').get('测试房间').users, u => u.uid), ['A']);
  assert.equal(other.users.length, 0);
  assert.equal(manager.launchRecoveries.size, 0);
});

test('启动取消未收到清理回执将释放资格，不接受过期清理', async t => {
  const { app, manager, ack, cancel, fire, other } = await openCancellingLaunch(t);
  await cancel();
  app.clock.now += 120000;
  await fire(120000);
  assert.equal(manager.launchRecoveries.size, 0);
  for (const { uid } of seats) await ack(uid);
  assert.equal(other.users.length, 0);
  assert.equal(app.get('roomUsers').get('测试房间').users.length, 0);
});

test('等待重排期间推迟重启，原房间被删除时不再结算或复活同名房间', async t => {
  const first = await openCancellingLaunch(t);
  await first.cancel();
  first.app.get('requestServerRestart')();
  await first.app.get('executeServerRestart')();
  assert.equal(first.app.get('restartPending'), true);
  assert.equal(first.scheduled.at(-1).delay, 30000);
  assert.ok(first.app.logs.some(line => line.includes('4 个取消车席位')));

  const { app, manager, ack, until, fire, rideId, other } = await openCancellingLaunch(t);
  app.connect('admin');
  app.get('adminConnections').set('管理', { adminInfo:{ username:'管理' }, connections:[{socketId:'admin'}] });
  await app.send('admin', { type:'delete-room', roomName:'测试房间' });
  assert.equal(manager.activeRides.size, 0);
  assert.equal(manager.launchRecoveries.size, 4);
  app.get('rooms').push({ name:'测试房间', mode:'none', count:4 });
  for (const account of Object.values(app.get('userAccounts'))) account.rooms.push('测试房间');
  for (const { uid } of seats) {
    await app.send(uid, { type:'ride-started', uid, rideId, success:true });
    await ack(uid);
  }
  app.clock.now = until;
  await fire(120000);
  assert.ok(!app.get('roomUsers').get('测试房间')?.users.length);
  assert.equal(other.users.length, 4);
  assert.equal(app.get('rideRecords')[0].charged, false);
});

test('凌晨四点下线覆盖已抽走的多房排队和暂存申请，清场后取消仍发清理指令但不再重排', async t => {
  const { app, manager, rideId, fire, other } = await openCancellingLaunch(t);
  app.clock.now = Date.parse('2024-03-02T03:59:59+08:00');
  app.get('setupDailyOfflineTask')();
  await app.send('B', { type:'user-online', uid:'B', username:'B', room:'候补房', notHost:true });
  assert.equal(manager.pendingOnlineRequests.size, 1);
  app.clock.now += 1000;
  await fire(1000);
  assert.equal(manager.pendingOnlineRequests.size, 0);
  assert.equal(manager.activeRides.size, 1);
  await app.send('A', { type:'ride-started', uid:'A', rideId, success:false });
  assert.equal(manager.launchRecoveries.size, 0);
  assert.equal(other.users.length, 0);
  const messages = app.messages.filter(m => m.data.type === 'ride-cancel');
  assert.equal(messages.length, 4);
  assert.ok(messages.every(m => m.data.cleanup && !m.data.originalRooms.length));
  assert.ok(app.messages.some(m => m.data.type === 'rooms-status' && !m.data.allOnlineItems.length));
});

test('候补房中不同车先后抽走同毫秒排队的两席，按任意次序恢复都保留原顺序', async t => {
  for (const reverse of [false, true]) {
    const app = await boot(temporaryData(t));
    const manager = app.get('RideManager');
    const waiting = { name:'测试房间', mode:'none', count:4, users:seats.map(user => ({ ...user, joinedAt:123 })) };
    app.get('rooms').push(waiting);
    app.get('roomUsers').set(waiting.name, waiting);
    const rides = [seats[0],seats[1]].map(seat => ({
      record:{rideId:'模拟' + seat.uid}, removedUsersCache:manager.removeRidersFromAllRooms([seat])
    }));
    waiting.users.push({ uid:'E', joinedAt:123 });
    for (const ride of reverse ? rides.reverse() : rides) manager.restoreRiders(ride);
    assert.deepEqual(Array.from(waiting.users, seat => seat.uid), ['A','B','C','D','E']);
  }
});

for (const recreated of [false, true]) {
    test('旧车房主' + (recreated ? '同名重建' : '已删除') + '，仍按原席位撤回队员基础分且保留首程', async t => {
        const app = await boot(temporaryData(t));
        const id = await app.openRide();
        await prepare(app, id, []);
        const ride = app.get('rideRecords').find(item => item.rideId === id);
        delete ride.charged;
        delete ride.basePoints;
        delete ride.pointEntries;
        const accounts = app.get('userAccounts');
        delete accounts.A;
        if (recreated) accounts.A = { points: 50, registeredAt: app.clock.now + 1 };
        app.report('B', id);
        app.get('processCrashReports')(id);
        assert.equal(accounts.B.points, 15); // 两个席位撤回 2 分，保留首程，账户只扣 6 分一次
        assert.equal(accounts.D.points, 23); // 另一个账户撤回 1 分，保留首程并补偿 2 分
        assert.equal(accounts.A?.points, recreated ? 50 : undefined);
        assert.equal(ride.pointEntries.filter(entry => entry.kind === 'refund').length, 2);
        assert.equal(ride.pointEntries.some(entry => entry.accountId === 'A'), false);
    });
}

async function startPlaceholderRide(t, oldHost = false, options = {}) {
  return launchPlaceholderRide(await boot(temporaryData(t), options), oldHost);
}

async function launchPlaceholderRide(app, oldHost = false) {
  const rideId = await app.openRide();
  const keys = new Map(seats.map(({uid}) => [uid, require('node:crypto').randomUUID()]));
  for (const {uid} of seats) await app.send(uid, {
    type:'ride-ready', uid, rideId, ready:true, supportsLaunchAck:true, imageMeta:{hasImage:false},
    placeholderKey: oldHost && uid === 'A' ? undefined : keys.get(uid)
  });
  for (const {uid} of seats) await app.send(uid, { type:'ride-started', uid, rideId, success:true });
  assert.equal(app.get('RideManager.activeRides.size'), 0);
  return placeholderSession(app, rideId, keys);
}

async function restartPlaceholderRide(previous, elapsed = 1000, options = {}) {
  const app = await boot(previous.get('__dirname'), { now: previous.clock.now + elapsed, ...options });
  return placeholderSession(app, previous.rideId, previous.keys);
}

function placeholderSession(app, rideId, keys) {
  const points = () => JSON.stringify(app.get('userAccounts'));
  const charged = points();
  const enter = (uid, player, changes = {}, id = uid) => app.send(id, {
    type:'placeholder-ready', rideId, uid, player, placeholderKey:keys.get(uid), remainingMs:5400000, ...changes
  });
  const release = (released, all = false, changes = {}) => enter('A', 1, { type:'placeholder-release', released, all, ...changes });
  const resumed = () => app.messages.filter(m => m.data.type === 'placeholder-resume').map(m => [m.uid,m.data.player]);
  return { ...app, rideId, keys, enter, release, points, charged, resumed, ack:()=>app.messages.at(-1).data };
}

test('服务端重启后先保护原车 UID，另台电脑不能重复撮合，收尾完成才可重新发车', async t => {
  let restarts = 0;
  const old = await startPlaceholderRide(t, false, {
    now: Date.parse('2024-03-01T03:45:00+08:00'),
    execFile(_command, _args, done) { restarts++; done(null, '', ''); }
  });
  await old.enter('A', 1);
  await old.enter('B', 3);
  const deadline = old.clock.now + 5400000;
  old.clock.now += 300000;
  await old.get('executeServerRestart')();
  assert.equal(restarts, 1);
  const app = await restartPlaceholderRide(old, 1000);
  const protectedUids = new Set();
  app.get('activePlaceholders')(protectedUids);
  assert.deepEqual([...protectedUids].sort(), ['A', 'B']);
  const room = { name: '重启后的双人房', mode: 'random', count: 2, users: [] };
  app.get('rooms').push(room);
  app.get('roomUsers').set(room.name, room);
  for (const id of ['B', 'D']) app.get('userAccounts')[id].rooms.push(room.name);
  const online = uid => ({ type: 'user-online', uid, username: uid, room: room.name, notHost: uid === 'B' });
  await app.send('D', online('D'));
  await app.send('C', online('B'));
  assert.match(app.ack().message, /正在占位/);
  const check = app.get('checkAndHandleRideInternal');
  await check(room.name);
  assert.equal(app.get('RideManager.activeRides.size'), 0);
  assert.deepEqual(room.users.map(s => s.uid), ['D']);
  await app.enter('A', 1);
  assert.equal(app.ack().accepted, true);
  const guard = app.messages.find(m => m.data.type === 'placeholder-guard');
  assert.equal(guard.data.remainingMs, deadline - app.clock.now);
  await app.enter('B', 3);
  assert.equal(app.ack().accepted, true);
  assert.equal(app.get('placeholderRides').get(app.rideId).seats[1].until, deadline);
  await app.release([3]);
  assert.deepEqual(app.resumed(), [['B', 3]]);
  await app.send('C', online('B'));
  assert.match(app.ack().message, /正在占位/);
  await app.enter('B', 3, { type: 'placeholder-finished', success: true });
  await app.send('C', online('B'));
  await check(room.name);
  assert.equal(app.get('RideManager.activeRides.size'), 1);
});

test('占位离场进度跨多次重启保留，异常通知只补给原席位，已结束的席位不复活', async t => {
  const first = await startPlaceholderRide(t);
  await first.enter('A', 1);
  await first.enter('B', 4);
  await first.enter('D', 2);
  first.get('io.sockets.sockets').delete('B');
  await first.release([4], false, { abnormal: true });
  assert.deepEqual(first.resumed(), []);
  const app = await restartPlaceholderRide(first);
  await app.enter('B', 4, { placeholderKey: app.keys.get('C') });
  assert.equal(app.ack().accepted, false);
  await app.enter('B', 4, {}, 'D');
  assert.equal(app.ack().accepted, false);
  await app.enter('B', 2);
  assert.equal(app.ack().accepted, false);
  assert.deepEqual(app.resumed(), []);
  await app.enter('B', 4, {}, 'C');
  assert.deepEqual(app.resumed(), [['C', 4]]);
  assert.equal(app.ack().abnormal, true);
  await app.enter('B', 4, { type: 'placeholder-finished', success: true }, 'C');
  await app.enter('A', 1, { type: 'placeholder-finished', released: [2], all: false });
  assert.equal(app.ack().accepted, true);
  assert.deepEqual(app.resumed(), [['C', 4]]); // 重启前的连接标识不能当作新连接。
  const last = await restartPlaceholderRide(app);
  for (const [uid, player] of [['A', 1], ['B', 4], ['C', 3]]) {
    await last.enter(uid, player);
    assert.equal(last.ack().accepted, false);
  }
  await last.enter('D', 2);
  assert.deepEqual(last.resumed(), [['D', 2]]);
  assert.equal(last.ack().abnormal, false);
  for (const id of ['A', 'B', 'D']) assert.equal(last.get('userAccounts')[id].points, first.get('userAccounts')[id].points);
  assert.equal(last.get('rideRecords.length'), 1);
  assert.equal(last.get('pendingCrashRides.size'), 0);
  const saved = fs.readFileSync(last.get('PLACEHOLDER_FILE'), 'utf8');
  assert.doesNotMatch(saved, /"socketId"|"timer"/);
  for (const key of first.keys.values()) assert.ok(!saved.includes(key));
});

test('晚到位占位跨重启仍按原截止时间解锁，唤醒候补并清理过期车次', async t => {
  const first = await startPlaceholderRide(t);
  await first.enter('A', 1);
  const minute = 60000;
  first.clock.now += 35 * minute;
  await first.enter('B', 2);
  const timers = [];
  const app = await restartPlaceholderRide(first, 86 * minute, { onTimeout: (fn, ms) => timers.push({ fn, ms }) });
  const room = { name: '超时后候补', mode: 'random', count: 1, users: [{ ...seats[1], socketId: 'C', notHost: false }] };
  app.get('rooms').push(room);
  app.get('roomUsers').set(room.name, room);
  const check = app.get('checkAndHandleRideInternal');
  await check(room.name);
  assert.equal(app.get('RideManager.activeRides.size'), 0);
  await app.enter('A', 1);
  await app.enter('B', 2);
  assert.equal(app.ack().accepted, true);
  app.clock.now += 4 * minute;
  for (const timer of timers.filter(item => item.ms === 4 * minute)) timer.fn();
  await new Promise(setImmediate);
  assert.ok(app.get('roomRideCheckTimers').has(room.name));
  assert.equal(app.get('placeholderRides.size'), 0);
  await check(room.name);
  assert.equal(app.get('RideManager.activeRides.size'), 1);
  const later = await restartPlaceholderRide(app);
  assert.equal(later.get('placeholderRides.size'), 0);
  await later.enter('B', 2);
  assert.equal(later.ack().accepted, false);
});

for (const failure of ['占位', '车次', '账户']) {
  test('占位重启按后车是否结算决定旧 UID 和原桌面是否失效，模拟写入失败的文件为' + failure, async t => {
    const first = await startPlaceholderRide(t);
    await first.enter('A', 1);
    const room = enqueueAfterCooldown(first, { ...seats[1], socketId: 'C' });
    await first.get('checkAndHandleRideInternal')(room.name);
    const [rideId] = first.get('RideManager.activeRides').keys();
    const charged = failure !== '账户';
    const sequence = first.get('userAccounts').B.pointSequence;
    const target = { 占位: first.get('PLACEHOLDER_FILE'), 车次: first.get('rideRecordsDir'), 账户: first.get('USER_ACCOUNTS_FILE') };
    first.disk.renameSync = (from, to) => {
      if (to === target[failure] || path.dirname(to) === target[failure]) throw new Error('模拟写入失败');
      fs.renameSync(from, to);
    };
    await first.send('C', { type: 'ride-ready', rideId, uid: 'B', ready: true });
    assert.equal(first.get('rideRecords').find(r => r.rideId === rideId).charged, charged);
    const oldSeats = first.get('placeholderRides').get(first.rideId).seats;
    for (const seat of oldSeats.slice(1, 3)) assert.equal(Boolean(seat.superseded), charged);
    const app = await restartPlaceholderRide(first);
    assert.equal(app.get('userAccounts').B.pointSequence, sequence + Number(charged));
    assert.equal(app.get('rideRecords').find(r => r.rideId === rideId).charged, charged);
    await app.enter('A', 1);
    assert.equal(app.ack().accepted, true);
    await app.enter('B', 2);
    assert.equal(app.ack().accepted, !charged);
    await app.enter('C', 3);
    assert.equal(app.ack().accepted, !charged); // 旧 C 与后车使用同一台桌面。
    await app.enter('D', 4);
    assert.equal(app.ack().accepted, true);
  });
}

test('占位重启后按实际换车顺序处理，校时回拨不能让旧车替代新车', async t => {
  const first = await startPlaceholderRide(t);
  await first.enter('A', 1);
  const second = await launchPlaceholderRide(await boot(first.get('__dirname'), { now: first.clock.now - 1000 }));
  await second.enter('A', 1);
  await second.enter('B', 2);
  assert.equal(second.ack().accepted, true);
  const current = await restartPlaceholderRide(second);
  await current.enter('A', 1);
  assert.equal(current.ack().accepted, true);
  await current.enter('B', 2);
  assert.equal(current.ack().accepted, true);
  const old = placeholderSession(current, first.rideId, first.keys);
  await old.enter('A', 1);
  assert.equal(old.ack().accepted, false);
});

test('占位重启后已超时的队员不会因时钟回拨重新占住 UID', async t => {
  const timers = [];
  const first = await startPlaceholderRide(t, false, { onTimeout: (fn, ms) => timers.push({ fn, ms }) });
  await first.enter('A', 1);
  await first.enter('B', 2);
  first.clock.now += 5400000;
  timers.find(item => item.ms === 5400000).fn();
  await new Promise(setImmediate);
  const app = await restartPlaceholderRide(first, -60000);
  await app.enter('A', 1);
  await app.enter('B', 2);
  assert.equal(app.ack().accepted, false);
  assert.equal(app.get('activePlaceholders().size'), 0);
});

test('占位重启遇系统校时不会阻止启动，两个期限均不因重启延长', async t => {
  const first = await startPlaceholderRide(t);
  await first.enter('A', 1);
  await first.enter('B', 2);
  const restored = await restartPlaceholderRide(first, -1000);
  const state = restored.get('placeholderRides').get(first.rideId);
  assert.equal(state.expiresAt - restored.clock.now, 7200000);
  assert.equal(state.seats[1].until - restored.clock.now, 5400000);
  const app = await restartPlaceholderRide(restored, 5401001);
  await app.enter('A', 1);
  await app.enter('B', 2);
  assert.equal(app.ack().accepted, false);
  assert.equal(app.get('activePlaceholders().size'), 0);
});

test('占位重启后晚到队员提前完成，原两小时到期即清理，不能再次接受迟到登记', async t => {
  const first = await startPlaceholderRide(t);
  await first.enter('A', 1);
  const minute = 60000;
  first.clock.now += 35 * minute;
  await first.enter('B', 2);
  const timers = [];
  const app = await restartPlaceholderRide(first, 84 * minute, { onTimeout: (fn, ms) => timers.push({ fn, ms }) });
  await app.enter('B', 2, { type: 'placeholder-finished', success: true });
  app.clock.now += minute;
  for (const timer of timers.filter(item => item.ms === minute)) timer.fn();
  await new Promise(setImmediate);
  assert.equal(app.get('placeholderRides.size'), 0);
});

test('占位快照损坏时保留原件，不能当作空表继续撮合', async t => {
  const app = await startPlaceholderRide(t);
  await app.enter('A', 1);
  await app.enter('B', 2);
  const file = app.get('PLACEHOLDER_FILE');
  const records = JSON.parse(fs.readFileSync(file, 'utf8'));
  records[0].seats[2].player = 2;
  for (const invalid of ['{', '{}', JSON.stringify(records)]) {
    fs.writeFileSync(file, invalid);
    await assert.rejects(restartPlaceholderRide(app), /初始化退出/);
    assert.ok(fs.readFileSync(file, 'utf8') === invalid);
  }
});

test('占位快照写入失败时不确认交接、不发送离场、不提前解锁，恢复写盘后可重试', async t => {
  let restarts = 0;
  const app = await startPlaceholderRide(t, false, { execFile() { restarts++; } });
  await app.enter('A', 1);
  const rename = app.disk.renameSync;
  let fail = true;
  app.disk.renameSync = (from, to) => {
    if (fail && to === app.get('PLACEHOLDER_FILE')) throw new Error('模拟占位写盘失败');
    rename(from, to);
  };
  function rejected() {
    assert.equal(app.ack().accepted, false);
    assert.equal(app.ack().retry, true);
  }
  await app.enter('B', 2);
  rejected();
  assert.equal(app.get('activePlaceholders().size'), 0);
  fail = false;
  await app.enter('B', 2);
  assert.equal(app.ack().accepted, true);
  fail = true;
  await app.release([2]);
  rejected();
  await app.enter('A', 1, { type: 'placeholder-finished', released: [2] });
  rejected();
  await app.enter('B', 2, { type: 'placeholder-finished', success: true });
  rejected();
  assert.equal(app.get('activePlaceholders().size'), 2);
  assert.deepEqual(app.resumed(), []);
  app.get('restartPending = true');
  await app.get('executeServerRestart')();
  assert.equal(restarts, 0);
  assert.equal(app.get('restartPending'), false);
  const recovered = await restartPlaceholderRide(app);
  await recovered.enter('A', 1);
  await recovered.enter('B', 2);
  assert.deepEqual(recovered.resumed(), []);
  await recovered.release([2]);
  assert.deepEqual(recovered.resumed(), [['B', 2]]);
  await recovered.enter('B', 2, { type: 'placeholder-finished', success: true });
  assert.equal(recovered.get('activePlaceholders().size'), 0);
});

test('占位按入场顺序匹配原 P 位，同账号分席、提前通知、最终清场和回执重发均不影响积分', async t => {
  const a = await startPlaceholderRide(t);
  await a.enter('A',1);
  await a.enter('D',2);
  await a.enter('B',4);
  await a.release([2]);
  await a.release([2]);
  assert.deepEqual(a.resumed(),[['D',2]]);
  await a.release([2,3]);
  await a.enter('C',3);
  assert.deepEqual(a.resumed(),[['D',2],['C',3]]);
  await a.release([2,3],true);
  assert.deepEqual(a.resumed(),[['D',2],['C',3],['B',4]]);
  await a.enter('C',3,{type:'placeholder-finished',success:true});
  await a.enter('C',3);
  assert.equal(a.ack().accepted,false);
  assert.equal(a.resumed().length,3);
  assert.equal(a.points(),a.charged);
  assert.equal(a.get('pendingCrashRides.size'),0);
  for (const key of a.keys.values()) assert(!a.logs.join('').includes(key));
});

test('未收到房主脚本声明、旧版房主或冲突 P 位均不允许关 BGI', async t => {
  const old = await startPlaceholderRide(t,true);
  await old.enter('B',2);
  assert.equal(old.ack().accepted,false);
  const a = await startPlaceholderRide(t);
  await a.enter('B',2);
  assert.equal(a.ack().retry,true);
  await a.enter('A',1);
  await a.enter('B',2);
  assert.equal(a.ack().accepted,true);
  for (const player of [1,2,5,'3',-1,2.3]) {
    await a.enter('C',player);
    assert.equal(a.ack().accepted,false);
  }
  await a.enter('B',3);
  assert.equal(a.ack().accepted,false);
  await a.enter('C',3,{remainingMs:5400001});
  assert.equal(a.ack().accepted,false);
  assert.deepEqual(a.resumed(),[]);
});

test('只接受原房主发出的有效离场信号，其他桌面、错误车次和移动端都不能触发', async t => {
  const a = await startPlaceholderRide(t);
  await a.enter('A',1);
  await a.enter('B',2);
  await a.enter('B',2,{type:'placeholder-release',all:true,released:[]});
  await a.enter('C',3,{},'B');
  assert.equal(a.ack().accepted,false);
  for (const changes of [{rideId:'旧车'},{placeholderKey:'无效'},{uid:'C'},{released:[1,5]},{player:2}]) {
    await a.release([2],false,changes);
    assert.equal(a.ack().accepted,false);
  }
  a.get('userConnections').get('A').connections[0].isMobile=true;
  await a.release([],true);
  assert.deepEqual(a.resumed(),[]);
  assert.equal(a.points(),a.charged);
});

test('占位期间仅保护本车连接与 UID，服务端重登记不能延长占位，结束后恢复排队', async t => {
  const a = await startPlaceholderRide(t);
  await a.enter('A',1);
  await a.enter('B',3);
  const state = a.get('placeholderRides').get(a.rideId);
  const deadline = state.seats[1].until;
  assert.deepEqual([...a.get('activePlaceholders()')].sort(),['A','B']);
  a.clock.now+=300001;
  await a.enter('B',3);
  assert.equal(state.seats[1].until,deadline);
  const online = {type:'user-online',uid:'B',username:'B',room:'测试房间',notHost:true};
  await a.send('B',online);
  assert.equal(a.ack().type,'error');
  await a.release([3]);
  assert.deepEqual([...a.get('activePlaceholders()')],['B']);
  await a.enter('B',3,{type:'placeholder-finished',success:true});
  await a.send('B',online);
  assert.ok(a.messages.some(m => m.uid === 'B' && m.data.type === 'user-online-success' && m.data.data.room === online.room));
  assert.ok(a.get('roomUsers').get(online.room).users.some(user => user.uid === 'B'));
  assert.equal(a.get('activePlaceholders().size'),0);
});

for(const mode of ['random','points','vip']) {
  test('单人房有多名候补时只选一位房主，其他人保留顺序：'+mode,async t=>{
    const app=await boot(temporaryData(t));
    const room={name:'测试房间',count:1,mode,users:seats.map(s=>({...s,notHost:!['A','D'].includes(s.uid)}))};
    app.get('userAccounts').D.points=50;
    app.get('rooms').push(room);
    app.get('roomUsers').set(room.name,room);
    await app.get('checkAndHandleRideInternal')(room.name);
    const expected=mode==='points'?'D':'A';
    const ride=[...app.get('RideManager.activeRides').values()][0];
    assert.ok(ride);
    assert.deepEqual(Array.from(ride.riders,s=>s.uid),[expected]);
    assert.deepEqual(Array.from(room.users,s=>s.uid),seats.filter(s=>s.uid!==expected).map(s=>s.uid));
    await app.send(expected,{type:'ride-ready',uid:expected,rideId:ride.record.rideId,ready:true});
    assert.equal(ride.record.charged,true);
  });
}

for(const mode of ['其他人超时','其他人退车','全部回执']) {
  test('准备期明确未就绪的席位不回放多房暂存申请：'+mode,async t=>{
    let expire;
    const app=await boot(temporaryData(t),{onTimeout(fn,ms){ if(ms===30000) expire=fn; }});
    const rideId=await app.openRide();
    const manager=app.get('RideManager');
    app.get('userAccounts').B.rooms.push('待机');
    const ready=(uid,value)=>app.send(uid,{type:'ride-ready',rideId,uid,ready:value});
    await ready('A',true);
    await ready('B',false);
    for(const room of ['测试房间','待机']) await app.send('B',{type:'user-online',uid:'B',username:'B',room,notHost:true});
    assert.equal(manager.pendingOnlineRequests.get('B').byRoom.size,2);
    if(mode==='其他人超时') await expire();
    if(mode==='其他人退车') await app.send('D',{type:'user-offline',uid:'D',room:'测试房间'});
    if(mode==='全部回执') {await ready('C',true);await ready('D',true);}
    assert.equal(manager.activeRides.size,0);
    assert.equal(manager.pendingOnlineRequests.size,0);
    for(const room of app.get('roomUsers').values()) assert.ok(!room.users.some(s=>s.uid==='B'));
    assert.ok(app.get('roomUsers').get('测试房间').users.some(s=>s.uid==='A'));
    assert.equal(app.get('userAccounts').B.points,20);
  });
}

test('收益查询只回本连接最后选择的榜单，旧版榜不覆盖日榜且其他桌面不受影响',async t=>{
  const dir=temporaryData(t), app=await boot(dir);
  for(const date of ['2024-02-29','2024-03-01']){
    fs.writeFileSync(path.join(dir,'gainRecords',date+'.json'),JSON.stringify({A:[{gameAccount:'示例',expGain:10,moraGain:0}]}));
  }
  const original=fs.promises.readFile;
  let unblock, first=true;
  const gate=new Promise(resolve=>{unblock=resolve;});
  Object.defineProperty(app.disk,'promises',{value:{...fs.promises,async readFile(...args){
    if(first){first=false;await gate;}
    return original(...args);
  }}});
  const request=(uid,gainType)=>app.send(uid,{type:'get-gain-records',gainType,date:'2024-03-01'});
  const old=request('A','version');
  assert.equal(first,false);
  await request('B','week');
  await request('A','day');
  unblock();
  await old;
  const values=uid=>app.messages.filter(m=>m.uid===uid&&m.data.type==='gain-records').map(m=>m.data.data.find(x=>x.gameAccount==='示例').expGain);
  assert.deepEqual(values('A'),[10]);
  assert.deepEqual(values('B'),[20]);
});

test('持续上传超过十分钟仍可续传，只有真正空闲超时才释放分片与下载锁',async t=>{
  const app=await boot(temporaryData(t));
  const data=app.get('uploadStorage'),locks=app.get('downloadLocks');
  const validate=app.get('validateUploadChunk'),cleanup=app.get('cleanupData');
  for(const [kind,fileName] of [['client','mojang.zip'],['groupPurchasing','ArtifactsGroupPurchasing.zip']]){
    const storage=data[kind+'Package'],socket={id:'管理端'};
    const send=offset=>validate({fileName,offset,totalSize:6,isFirstChunk:offset===0,isLastChunk:offset===5,
      fileData:Buffer.from([offset]).toString('base64')},storage,fileName,socket);
    for(let i=0;i<4;i++){
      if(i)app.clock.now+=210000;
      assert.equal(send(i),true);
      locks[kind]=true;
    }
    cleanup();
    assert.equal(storage.ownerSocketId,socket.id);
    assert.equal(locks[kind],true);
    assert.equal(send(4),true);
    app.clock.now+=600000;
    cleanup();
    assert.equal(locks[kind],true);
    app.clock.now++;
    cleanup();
    assert.equal(storage.chunks.length,0);
    assert.equal(storage.ownerSocketId,null);
    assert.equal(locks[kind],false);
    assert.equal(send(5),false);
  }
});

test('一千车淘汰和服务重启后，本人仍能用42天内的流水按需查单车归责，不能跨账号取数',async t=>{
  const dir=temporaryData(t);
  let app=await boot(dir);
  const rideId=await app.openRide();
  await prepare(app,rideId,[]);
  app.report('B',rideId);
  app.get('processCrashReports')(rideId);
  const day=path.join(app.get('rideRecordsDir'),rideId.slice(0,10)+'.json');
  const old=JSON.parse(fs.readFileSync(day,'utf8'))[0];
  const rest=Array.from({length:1000},(_,i)=>({rideId:rideId+'-'+i,createdAt:old.createdAt+i+1,riders:[],status:'completed'}));
  fs.writeFileSync(day,JSON.stringify([old,...rest]));
  app=await boot(dir,{now:app.clock.now+10000});
  assert.equal(app.get('rideRecords').some(r=>r.rideId===rideId),false);
  await app.send('C',{type:'get-my-point-history'});
  const history=app.messages.at(-1).data;
  assert.equal(history.supportsRideDetails,true);
  assert.equal(history.data.length,3);
  assert.ok(history.data.every(e=>e.rideId===rideId&&!e.riders&&!e.crashReports&&!e.myPointChanges));
  const detail=async (uid,serial,extra={})=>{
    await app.send(uid,{type:'get-my-point-ride',serial,requestId:11,...extra});
    return JSON.parse(JSON.stringify(app.messages.at(-1).data));
  };
  for(const entry of history.data) {
    const r=await detail('C',entry.serial);
    assert.equal(r.type,'my-point-ride');
    assert.equal(r.accountId,'B');
    assert.equal(r.requestId,11);
    assert.equal(r.serial,entry.serial);
    assert.equal(r.data.rideId,rideId);
    assert.equal(r.data.status,'crashed');
    assert.deepEqual(r.data.crashVerdict.atFaultUids,['B']);
    assert.deepEqual(r.data.myPointChanges.map(row=>row.kind),['ride','refund','penalty']);
    assert.equal(r.data.pointEntries,undefined);
    assert.equal(r.data.rideInfo,undefined);
    assert.equal(r.data.myPointChanges.some(row=>row.accountId),false);
  }
  for(const extra of [{accountId:'D'},{rideId:'其他车'},{serial:99},{serial:-1},{serial:1.2}]){
    const rejected=await detail('B',1,extra);
    assert.equal(rejected.success,false);
    assert.equal(rejected.data,undefined);
  }
  assert.deepEqual((await detail('D',1)).data.myPointChanges.map(row=>row.kind),['ride','refund','compensation']);
  app.clock.now=history.data[0].at+42*86400000;
  assert.equal((await detail('B',history.data[0].serial)).success,true);
  app.clock.now++;
  assert.equal((await detail('B',history.data[0].serial)).success,false);
  app.clock.now-=60000;
  app.get('userAccounts').B={registeredAt:app.clock.now,points:0};
  assert.equal((await detail('B',1)).success,false);
});

test('单车详情以待补写账本为准，损坏或缺失的历史文件不返回其他人的记录',async t=>{
  const app=await boot(temporaryData(t));
  const rideId=await app.openRide();
  await prepare(app,rideId,[]);
  app.report('B',rideId);
  const rename=app.disk.renameSync;
  app.disk.renameSync=(from,to)=>{
    if(path.dirname(to)===app.get('rideRecordsDir')) throw Error('模拟断写');
    return rename(from,to);
  };
  app.get('processCrashReports')(rideId);
  app.get('rideRecords').length=0;
  const detail=async()=>{
    await app.send('B',{type:'get-my-point-ride',serial:1,requestId:1});
    return app.messages.at(-1).data;
  };
  assert.equal((await detail()).data.status,'crashed');
  app.disk.renameSync=rename;
  for(const account of Object.values(app.get('userAccounts'))) if(account.pendingRideWrites) app.get('flushAccountRideWrites')(account);
  const day=path.join(app.get('rideRecordsDir'),rideId.slice(0,10)+'.json');
  for(const contents of ['{','[]',JSON.stringify([{rideId,createdAt:app.clock.now,riders:[{accountId:'A'}]}])]){
    fs.writeFileSync(day,contents);
    const result=await detail();
    assert.equal(result.success,false);
    assert.equal(result.data,undefined);
  }
});

function enqueueAfterCooldown(app, seat, name = '候补') {
  app.clock.now += 300001;
  const manager = app.get('RideManager');
  for (const { socketId } of seats) manager.clearProtection(socketId);
  manager.cleanExpiredCooldowns();
  const room = { name, count: 1, mode: 'random', users: [{ ...seat, notHost: false }] };
  app.get('rooms').push(room);
  app.get('userAccounts')[seat.accountId].rooms.push(name);
  app.get('roomUsers').set(name, room);
  app.get('roomRideCheckTimers').delete(name);
  return room;
}

test('占位后同一 UID 在其他桌面的已有候补不能重复发车，结束后保留原排队位置', async t => {
  const app = await startPlaceholderRide(t);
  await app.enter('A', 1);
  const room = enqueueAfterCooldown(app, { ...seats[1], socketId: 'C' });
  await app.enter('B', 2);
  assert.equal(app.ack().accepted, true);
  const check = app.get('checkAndHandleRideInternal');
  await check(room.name);
  assert.equal(room.users.length, 1);
  assert.equal(app.get('RideManager.activeRides.size'), 0);
  await app.release([2], true);
  await check(room.name);
  assert.equal(room.users.length, 1);
  await app.enter('B', 2, { type: 'placeholder-finished', success: true });
  assert.ok(app.get('roomRideCheckTimers').has(room.name));
  await check(room.name);
  assert.equal(app.get('RideManager.activeRides.size'), 1);
  assert.equal(room.users.length, 0);
});

test('队员断线后房主最后一次释放即唤醒自己的候补队列，无需等待队员回执', async t => {
  const app = await startPlaceholderRide(t);
  await app.enter('A', 1);
  await app.enter('B', 2);
  await app.enter('D', 3);
  const room = enqueueAfterCooldown(app, { ...seats[0], uid: '另一UID' });
  const timers = app.get('roomRideCheckTimers');
  await app.get('checkAndHandleRideInternal')(room.name);
  assert.equal(room.users.length, 1);
  app.get('io.sockets.sockets').delete('D');
  await app.release([2]);
  assert.equal(timers.has(room.name), false);
  await app.release([2], true);
  assert.ok(timers.has(room.name));
  const timer = timers.get(room.name);
  await app.release([2], true);
  assert.equal(timers.get(room.name), timer);
  await app.get('checkAndHandleRideInternal')(room.name);
  assert.equal(app.get('RideManager.activeRides.size'), 1);
});

for (const newer of ['同 UID 异桌面', '原桌面新 UID', '房主已换车']) {
  test('后车准备中及成功后不接受旧车迟到的交接登记：' + newer, async t => {
    const app = await startPlaceholderRide(t);
    await app.enter('A', 1);
    const candidate = newer === '房主已换车' ? { ...seats[0], uid: '另一UID' } :
      newer === '原桌面新 UID' ? { ...seats[1], uid: '另一UID' } : { ...seats[1], socketId: 'C' };
    const room = enqueueAfterCooldown(app, candidate);
    await app.get('checkAndHandleRideInternal')(room.name);
    const manager = app.get('RideManager');
    const [nextId] = manager.activeRides.keys();
    assert.ok(nextId);
    await app.enter('B', 2);
    assert.equal(app.ack().accepted, false);
    await app.send(candidate.socketId, { type: 'ride-ready', uid: candidate.uid, rideId: nextId, ready: true });
    assert.equal(manager.activeRides.size, 0);
    await app.enter('B', 2);
    assert.equal(app.ack().accepted, false);
    assert.equal(app.get('activePlaceholders().size'), 0);
  });
}

test('冻结期间限制新占位和上线，已登记的房主及队员仍能清场注销，解冻后没有旧锁', async t => {
  for (const frozen of ['A', 'B']) {
    const app = await startPlaceholderRide(t);
    await app.enter('A', 1);
    await app.enter('B', 2);
    app.clock.now += 400000;
    const account = app.get('userAccounts')[frozen];
    account.isFrozen = true;
    app.get('offlineFrozenAccount')(frozen);
    const online = { type: 'user-online', uid: frozen, username: frozen, room: '测试房间', notHost: false };
    await app.send(frozen, online);
    assert.equal(app.ack().type, 'error');
    await app.enter('C', 3);
    assert.equal(app.ack().accepted, false);
    await app.enter('B', 2, { placeholderKey: '无效' });
    assert.equal(app.ack().accepted, false);
    await app.enter('B', 2);
    assert.equal(app.ack().accepted, true);
    await app.release([2], true);
    assert.equal(app.ack().accepted, true);
    assert.deepEqual(app.resumed(), [['B',2]]);
    await app.enter('B', 2, { type: 'placeholder-finished', success: true });
    assert.equal(app.ack().accepted, true);
    assert.equal(app.get('activePlaceholders().size'), 0);
    await app.send(frozen, online);
    assert.equal(app.ack().type, 'error');
    app.get('unfreezeAccount')(account);
    await app.send(frozen, online);
    assert.ok(app.messages.some(m=>m.uid===frozen && m.data.type==='user-online-success'));
  }
});

test('结算后35分钟才到位，服务端清理不会提前结束最后5分钟的占位', async t => {
  const timers = [];
  const app = await startPlaceholderRide(t, false, { onTimeout: (fn, ms) => timers.push({ fn, ms }) });
  const minute = 60000;
  await app.enter('A', 1);
  app.clock.now += 35 * minute;
  await app.enter('B', 2);
  const state = app.get('placeholderRides').get(app.rideId);
  assert.equal(state.seats[1].until, app.clock.now + 90 * minute);
  app.clock.now += 85 * minute;
  const expire = timers.find(item=>item.ms===120*minute);
  expire.fn();
  await new Promise(setImmediate);
  assert.equal(app.get('placeholderRides').get(app.rideId), state);
  assert.equal(app.get('activePlaceholders().size'), 2);
  const remaining = timers.at(-1);
  assert.equal(remaining.ms, 5 * minute);
  app.clock.now += remaining.ms;
  remaining.fn();
  await new Promise(setImmediate);
  assert.equal(app.get('placeholderRides').has(app.rideId), false);
  assert.equal(app.get('activePlaceholders().size'), 0);
});

test('占位断线后不换绑到已准备其他车的桌面，冲突解除才可补收离场通知', async t => {
  const app = await startPlaceholderRide(t);
  await app.enter('A', 1);
  await app.enter('B', 2);
  const room = enqueueAfterCooldown(app, { ...seats[2], uid:'B2' });
  app.get('io.sockets.sockets').delete('B');
  await app.get('checkAndHandleRideInternal')(room.name);
  const manager=app.get('RideManager');
  assert.equal(manager.activeRides.size, 1);
  await app.enter('B', 2, {}, 'C');
  assert.equal(app.ack().accepted, false);
  assert.equal(app.ack().retry, true);
  assert.equal(app.get('placeholderRides').get(app.rideId).seats[1].socketId,'B');
  await app.release([2], true);
  assert.deepEqual(app.resumed(),[]);
  manager.handleRideCancel([...manager.activeRides.keys()][0]);
  await app.enter('B', 2, {}, 'C');
  assert.deepEqual(app.resumed(),[['C',2]]);
});

test('房主脚本已停止时拒绝后到队员，不冒充实际清场，不影响已确认的离场', async t => {
  const app = await startPlaceholderRide(t);
  await app.enter('A',1);
  await app.enter('B',2);
  await app.enter('C',3);
  await app.release([2]);
  const stop = { type:'placeholder-finished', success:false };
  await app.enter('A',1,{ ...stop, placeholderKey:'无效' });
  assert.equal(app.ack().accepted,false);
  await app.enter('A',1,stop);
  await app.enter('A',1,stop);
  assert.equal(app.ack().accepted,true);
  await app.enter('D',4);
  assert.equal(app.ack().accepted,false);
  assert.equal(app.ack().retry,undefined);
  await app.enter('A',1);
  assert.equal(app.ack().accepted,false);
  await app.release([2],true);
  assert.equal(app.ack().accepted,false);
  assert.deepEqual(app.resumed(),[['B',2]]);
  await app.enter('B',2);
  assert.deepEqual(app.resumed(),[['B',2],['B',2]]);
  assert.deepEqual([...app.get('activePlaceholders()')].sort(),['B','C']);
  assert.equal(app.points(),app.charged);
});

test('房主在第一名队员到位前被普通任务替换，后到者不得再接管', async t => {
  const app=await startPlaceholderRide(t);
  await app.enter('A',1);
  app.clock.now+=125000;
  await app.enter('A',1,{type:'placeholder-finished',success:false});
  app.clock.now+=5000;
  await app.enter('B',2);
  assert.equal(app.ack().accepted,false);
  assert.equal(app.get('activePlaceholders().size'),0);
});

test('房主停止通知时只补发本车已确认的离场进度，拒绝伪造及重复释放', async t => {
  for (const all of [false, true]) {
    const app=await startPlaceholderRide(t);
    await app.enter('A',1);
    await app.enter('B',2);
    await app.enter('C',3);
    const end={type:'placeholder-finished',released:[2],all,abnormal:true};
    await app.enter('C',3,end);
    assert.equal(app.ack().accepted,false);
    await app.enter('A',1,{...end,released:[1,2]});
    assert.equal(app.ack().accepted,false);
    assert.deepEqual(app.resumed(),[]);
    await app.enter('A',1,end);
    assert.equal(app.ack().accepted,true);
    await app.enter('A',1,end);
    assert.equal(app.ack().accepted,true);
    assert.deepEqual(app.resumed(),all ? [['B',2],['C',3]] : [['B',2]]);
    assert.ok(app.messages.filter(m=>m.data.type==='placeholder-resume').every(m=>m.data.abnormal));
    assert.equal(app.points(),app.charged);
  }
});

for (const mode of ['写入恢复','持续失败','重试前下线','重试前冻结']) {
  test('首次创建车次记录失败保留排队，按上限退避重试：'+mode, async t=>{
    const dir = temporaryData(t), timers = [];
    const app = await boot(dir, { manualTimers:true, onTimeout(callback,delay) {
      if ([1000,2000,4000,8000].includes(delay)) timers.push({callback,delay});
    }});
    const room = {name:'测试房间',mode:'random',count:4,users:[...seats]};
    app.get('rooms').push(room);
    app.get('roomUsers').set(room.name,room);
    const rename = app.disk.renameSync;
    let attempts = 0;
    app.disk.renameSync = (from,to)=>{
      if (path.dirname(to)===path.join(dir,'rideRecords') && (++attempts === 1 || mode==='持续失败')) {
        throw new Error('测试首次记录写入失败');
      }
      return rename(from,to);
    };
    const manager = app.get('RideManager');
    const pending = app.get('roomRideCheckTimers');
    const fire = async delay=>{
      const entry = timers.shift();
      assert.equal(entry?.delay,delay);
      entry.callback();
      await new Promise(setImmediate);
    };
    timers.length=0;
    app.get('scheduleRideCheck')(room.name);
    await fire(1000);
    assert.equal(manager.activeRides.size,0);
    assert.deepEqual(room.users,seats);
    assert.equal(manager.roomLocks.size,0);
    assert.equal(app.messages.some(m=>m.data.type==='ride-message-1'), false);
    if (mode==='重试前下线') room.users.pop();
    if (mode==='重试前冻结') app.get('groupPurchasingFrozen = true');
    // 夹具会自动执行 2000 ms 的发车延时，重试仍需由本测试单独推进。
    await fire(2000);
    if (mode==='持续失败') {
      await fire(4000);
      await fire(8000);
      assert.equal(attempts,4);
      assert.equal(pending.has(room.name),false);
      assert.deepEqual(room.users,seats);
      assert.equal(manager.activeRides.size,0);
      app.disk.renameSync = rename;
      await app.send('B',{type:'user-online',username:'B',uid:'B',room:room.name,notHost:true});
      assert.equal(pending.has(room.name),true);
      await fire(1000);
    }
    const success = ['写入恢复','持续失败'].includes(mode);
    assert.equal(manager.activeRides.size,success?1:0);
    assert.equal(app.messages.filter(m=>m.data.type==='ride-message-1').length,success?4:0);
    assert.equal(app.get('rideRecords').length, success?1:0);
    if (success) assert.match(app.get('rideRecords')[0].rideId,/-1$/);
    for (const account of ['A','B','D']) assert.equal(app.get('userAccounts')[account].points,20);
  });
}

// 使用真实的消息处理、四个桌面连接和隔离账本，时钟由测试推进。
async function jarApp(t, { cancel = false, shared = false, hostOnly = true, now, forceSeats } = {}) {
  const dir = temporaryData(t);
  let app = await boot(dir, { now });
  const ids = ['A','B','C','D'].slice(0,forceSeats ?? 4);
  const uids = ids.map((_, i) => '10000000' + i);
  const keys = ids.map(() => require('node:crypto').randomUUID());
  let rideId;
  const owner = i => shared && i === 2 ? 'B' : ids[i];
  const room = { name: '盗罐测试', type: 'jar', count: 4, mode: 'random' };
  function configure() {
    const get = app.get;
    get('userConnections').clear();
    ids.forEach((id, i) => {
      const account = owner(i);
      const users = get('userConnections');
      if (!users.has(account)) users.set(account, { userInfo: { username: account }, connections: [] });
      users.get(account).connections.push({ socketId: id, jarProtocol: true, supportsRidePrecheck: true });
      const accounts = get('userAccounts');
      if (!accounts[account]?.rooms.includes(room.name)) accounts[account] = { points: 0, rooms: [room.name] };
    });
    get('rooms').push(room);
  }
  configure();
  async function send(i, action, fields = {}) {
    await app.send(ids[i], { type: 'jar', uid: uids[i], key: keys[i], rideId, action, ...fields });
    const response = app.messages.at(-1).data;
    assert.equal(response.type, 'jar-result');
    return response;
  }
  const active = { source: 'bulk', route: 'winter-1', success: true, start: app.clock.now - 1000, end: app.clock.now };
  assert.equal((await send(0, 'activate', active)).host, true);
  const users = ids.map((id,i) => ({ username: id, accountId: owner(i), socketId: id, uid: uids[i],
    roomType: 'jar', hostOnly: !i && hostOnly }));
  app.get('roomUsers').set(room.name, { ...room, users });
  if (forceSeats) {
    if(forceSeats<4) await app.get('checkAndHandleRideInternal')(room.name);
    assert.equal(app.get('RideManager').activeRides.size,0);
    app.connect('管理');
    app.get('adminConnections').set('管理',{adminInfo:{username:'管理'},connections:[{socketId:'管理'}]});
    const force={type:'force-jar-ride',roomName:room.name,confirmed:true};
    await app.send('管理',force);
    const receipt=app.messages.at(-1).data;
    assert.equal(receipt.type,'jar-ride-forced',receipt.message);
    assert.equal(receipt.count,forceSeats);
    assert.equal(app.messages.filter(m=>m.data.type==='ride-message-1').length,forceSeats);
    assert.equal(room.count,4);
    await app.send('管理',force);
    assert.equal(app.messages.at(-1).data.type,'error');
    assert.equal(app.get('RideManager').activeRides.size,1);
  } else await app.get('checkAndHandleRideInternal')(room.name);
  const ride = [...app.get('RideManager').activeRides.values()][0];
  assert.ok(ride);
  rideId = ride.record.rideId;
  for (const [i, uid] of uids.entries()) await app.send(ids[i], { type: 'ride-ready', uid, rideId, ready: true,
    placeholderKey: keys[i], supportsLaunchAck: true, supportsCancelCleanup: true, imageMeta: { hasImage: false } });
  if (cancel) {
    for (const [i, uid] of uids.entries()) await app.send(ids[i], { type: 'ride-started', uid, rideId, success: i !== 3 });
    for (const [i, uid] of uids.entries()) await app.send(ids[i], {type:'ride-cleaned',rideId,uid,success:true});
    return app;
  }
  for (const [i, uid] of uids.entries()) await app.send(ids[i], { type: 'ride-started', uid, rideId, success: true });
  assert.equal(ride.record.jar?.phase, 'entering');
  const record = () => app.get('rideRecords').find(r => r.rideId === rideId);
  const balance = () => ids.map((_,i) => app.get('userAccounts')[owner(i)].points);
  assert.deepEqual(balance(), ids.map(()=>0));
  return { send, uids, record, balance, active, get app() { return app; },
    tick(ms) { app.clock.now += ms; app.get('Jar').tick(); },
    async restart() { app = await boot(dir, { now: app.clock.now }); configure(); },
    async enter() {
      await send(0, 'host');
      for (let i=1; i<ids.length; i++) await send(i, 'entered', { player:i+1 });
      assert.equal(record().jar.phase, ids.length===1 && hostOnly ? 'ended' : 'running');
    },
    decide() { app.get('processCrashReports')(rideId); }
  };
}

const jarProof = { stage: 1, source: 'obtained', item: '游医的药壶', route: 'winter-1' };

test('盗罐强制发车限管理员确认，保留暂停、重启、身份和连接检查，按队列取实际席位',async t=>{
  const app=await boot(temporaryData(t));
  const get=app.get, manager=get('RideManager');
  const config={name:'北方',type:'jar',count:4,mode:'random'};
  get('rooms').push(config,{name:'团购房',count:4,mode:'random'});
  app.connect('管理');
  get('adminConnections').set('管理',{adminInfo:{username:'管理'},connections:[{socketId:'管理'}]});
  const users=[];
  for (const [i,id] of Array.from('ABCDE').entries()) {
    app.connect(id);
    get('userConnections').set(id,{userInfo:{username:id},connections:[{socketId:id,jarProtocol:1,supportsRidePrecheck:true}]});
    get('userAccounts')[id]={points:id==='D'?-1:0,rooms:[config.name]};
    users.push({uid:String(100000001+i),username:id,accountId:id,socketId:id,roomType:'jar',hostOnly:id==='C'});
  }
  get('roomUsers').set(config.name,{...config,users});
  const force=async (id='管理',fields={})=>{
    await app.send(id,{type:'force-jar-ride',roomName:config.name,confirmed:true,...fields});
    return app.messages.at(-1).data;
  };
  assert.equal((await force('A')).message,'权限不足');
  assert.equal((await force('管理',{confirmed:false})).type,'error');
  assert.equal((await force('管理',{roomName:'团购房'})).type,'error');
  assert.match((await force()).message,/地主/);
  for(const i of [1,2]) await app.send(users[i].socketId,{type:'jar',uid:users[i].uid,action:'activate',
      source:'jar',route:'winter-1',success:true,start:app.clock.now-2000,end:app.clock.now});
  for (const flag of ['groupPurchasingFrozen','restartPending']) {
    get(flag+'=true');
    assert.equal((await force()).type,'error');
    get(flag+'=false');
  }
  manager.protectSocket('B');
  get('userAccounts').C.isFrozen=true;
  assert.equal((await force()).type,'error');
  assert.equal(manager.activeRides.size,0);
  manager.clearProtection('B');
  get('userAccounts').C.isFrozen=false;
  await get('checkAndHandleRideInternal')(config.name);
  assert.equal(manager.activeRides.size,0);
  const {rideId,count}=await force();
  assert.equal(count,3);
  assert.equal(Array.from(manager.activeRides.get(rideId).riders,r=>r.accountId).join(''),'BAE');
  assert.equal(Array.from(get('roomUsers').get(config.name).users,r=>r.accountId).join(''),'CD');
});

test('盗罐强制单人车开跑消耗地主资格，跟跑七段或直接收尾，不等队员、不计分计次',async t=>{
  for(const hostOnly of [true,false]) {
    const a=await jarApp(t,{forceSeats:1,hostOnly});
    await a.enter();
    assert.equal((await a.send(0,'query')).used,true);
    if (!hostOnly) {
      for(let stage=1;stage<=7;stage++) {
        assert.equal((await a.send(0,'ready',{stage})).jar.stages[stage-1].release.length,1);
        if(stage===1) assert.equal((await a.send(0,'proof',jarProof)).ok,false);
        await a.send(0,'done',{stage});
      }
      await a.send(0,'finish');
    }
    const j=a.record().jar;
    assert.equal(j.stages.length,hostOnly?0:7);
    assert.equal(j.forcedSeats,1);
    assert.equal(j.phase,'ended');
    assert.equal(j.settlement,'solo');
    assert.equal(j.reportUntil,undefined);
    assert.equal(a.app.get('Jar').occupied(a.uids[0],'A'),false);
    await a.restart();
    const q=await a.send(0,'query');
    assert.equal(q.host,false);
    assert.equal(q.used,true);
    assert.equal(q.count,0);
    assert.deepEqual(a.balance(),[0]);
  }
});

test('盗罐强制发车只按实际名单集合和离场，有效车按实际队员人数加分，重启与补报不重复',async t=>{
  for(const n of [2,3,4]) {
    const hostOnly=n===2;
    const a=await jarApp(t,{forceSeats:n,hostOnly});
    await a.enter();
    if(hostOnly) assert.equal((await a.send(0,'handoff',{state:'registered'})).canClose,true);
    for(let i=Number(hostOnly);i<n;i++) await a.send(i,'ready',{stage:1});
    assert.equal(a.record().jar.stages[0].release.length,n-Number(hostOnly));
    assert.equal((await a.send(1,'proof',jarProof)).ok,true);
    for(let i=Number(hostOnly);i<n;i++) await a.send(i,'finish');
    for(let i=1;i<n;i++) await a.send(i,'left',{player:0});
    assert.equal(a.record().jar.phase,'ended');
    assert.equal(a.record().jar.settlement,'paid');
    const deltas=[n-1,...Array(n-1).fill(-1)];
    assert.deepEqual(a.balance(),deltas);
    assert.deepEqual(Array.from(a.record().jar.deltas),deltas);
    assert.equal(a.record().pointEntries.length,n);
    await a.restart();
    await a.send(1,'proof',jarProof);
    assert.deepEqual(a.balance(),deltas);
    for(let i=0;i<n;i++) assert.equal((await a.send(i,'query')).count,1);
  }
});

test('盗罐强制车入场未齐沿用实际队员归责，空位不算缺席且不消耗地主资格',async t=>{
  for(const n of [2,3]) {
    const a=await jarApp(t,{forceSeats:n});
    if(n===2) await a.send(1,'failed');
    else {
      await a.send(1,'entered',{player:2});
      await a.send(0,'host',{present:[a.uids[1]],confirmed:true});
    }
    a.tick(600000);
    a.tick(120001);
    a.decide();
    assert.deepEqual(a.balance(),n===2?[-6,2]:[2,2,-6]);
    assert.equal(a.record().jar.settlement,'crashed');
    assert.equal((await a.send(0,'query')).used,false);
    for(let i=0;i<n;i++) assert.equal((await a.send(i,'query')).count,0);
  }
});

test('盗罐全席实际入场后才接管，同账号多个零分 UID 不预留，四 UID 和余额重启去重', async t => {
  const a = await jarApp(t, { shared: true });
  assert.equal((await a.send(0,'handoff',{ state:'registered' })).canClose, false);
  await a.enter();
  assert.equal((await a.send(0,'handoff',{ state:'registered' })).canClose, true);
  assert.equal((await a.send(1,'proof',jarProof)).ok, false);
  for (let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
  assert.equal((await a.send(0,'proof',jarProof)).ok, false);
  assert.equal((await a.send(1,'proof',{...jarProof, source:'interact'})).ok, false);
  assert.equal((await a.send(1,'proof',{...jarProof, item:'冒险家的经验'})).ok, false);
  assert.equal((await a.send(1,'proof',{...jarProof, key:'x'})).ok, false);
  assert.equal((await a.send(1,'proof',jarProof)).count,1);
  assert.deepEqual(a.balance(),[3,-2,-2,-1]);
  assert.equal((await a.send(0,'query')).used,true);
  assert.equal((await a.send(1,'query')).member,false);
  await a.restart();
  await a.send(2,'proof',jarProof);
  assert.deepEqual(a.balance(),[3,-2,-2,-1]);
  assert.equal(a.record().pointEntries.length,4);
  for (let i=0;i<=3;i++) assert.equal((await a.send(i,'query')).count,1);
  assert.equal(a.app.get('Jar').occupied(a.uids[0],'other'), true);
});

for (const [name, result] of [['地主复核缺席',[2,2,2,-6]],['两人报告',[-6,2,2,-6]],['第三人在场',[2,-6,-6,2]],['三人报告',[-6,2,2,2]],['无人报告',[0,0,0,0]]]) {
  test('盗罐入场炸车不退款、不消耗地主资格，'+name, async t => {
    const a = await jarApp(t);
    if (name === '地主复核缺席') {
      await a.send(1,'entered',{player:2});
      await a.send(2,'entered',{player:3});
      await a.send(0,'host',{present:a.uids.slice(1,3),confirmed:true});
    } else if (name !== '无人报告') {
      for (const i of [1,1,2]) await a.send(i,'failed');
      if (name === '第三人在场') await a.send(3,'entered',{player:3});
      if (name === '三人报告') await a.send(3,'failed');
    }
    a.tick(600000);
    assert.equal(a.record().jar.phase,'cancelled');
    assert.equal((await a.send(1,'proof',jarProof)).ok,false);
    await a.restart();
    a.tick(120001);
    a.decide();
    a.decide();
    assert.deepEqual(a.balance(),result);
    assert.equal(a.record().status,'crashed');
    assert.equal((await a.send(0,'query')).used,false);
    assert.equal((await a.send(1,'query')).count,0);
  });
}

test('盗罐逐段放行，未到者可追上，提前完成的地主等待离场，空车逾期不追扣', async t => {
  const a = await jarApp(t, {hostOnly:false});
  await a.enter();
  await a.send(1,'ready',{stage:1});
  a.tick(59999);
  assert.equal(a.record().jar.stages.length,1);
  a.tick(1);
  assert.equal(a.record().jar.stages.length,2);
  await a.send(3,'ready',{stage:1});
  assert.deepEqual([...a.record().jar.stages[0].release],[a.uids[1]]);
  for (let stage=2; stage<=7; stage++) {
    await a.send(1,'done',{stage:stage-1});
    for (const i of [0,3,2,1]) {
      if (i !== 1 && stage > 2) await a.send(i,'done',{stage:stage-1});
      await a.send(i,'ready',{stage});
    }
    assert.equal(a.record().jar.stages[stage-1].release.length,4);
  }
  await a.send(0,'finish');
  assert.equal(a.record().jar.phase,'running');
  for (let i=1;i<=3;i++) await a.send(i,'finish');
  assert.equal(a.record().jar.phase,'leaving');
  for (let i=1;i<=3;i++) await a.send(i,'left',{player:0});
  assert.equal(a.record().jar.phase,'reporting');
  a.tick(120000);
  await a.send(1,'proof',jarProof);
  assert.equal(a.record().jar.settlement,'empty');
  assert.ok(a.record().jar.lateProof);
  assert.equal((await a.send(0,'activate',a.active)).host,false);
  assert.deepEqual(a.balance(),[0,0,0,0]);
});

test('盗罐跨四点沿发车日结算，离场后120秒内可补证', async t => {
  const a = await jarApp(t, {now:Date.parse('2024-03-01T03:59:59+08:00')});
  a.tick(2000);
  await a.enter();
  for (let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
  for (let i=1;i<=3;i++) await a.send(i,'left',{player:0});
  a.tick(119999);
  assert.equal((await a.send(1,'proof',jarProof)).count,0);
  assert.equal(a.record().jar.day,'2024-02-29');
  assert.deepEqual(a.balance(),[3,-1,-1,-1]);
});

test('盗罐直接按有效车结算，重启后旧的未计分记录和新车均不补扣',async t => {
  const a = await jarApp(t);
  const ride = a.record();
  assert.equal(Object.hasOwn(ride.jar,'scoring'),false);
  // 模拟既有版本已结束的两种历史记录，不应在恢复时重判、扣分或补记次数。
  const history = [['ended','preview'],['cancelled','previewCrash']].map(([phase,settlement],i)=>({
    ...ride,rideId:ride.rideId+'-旧'+i,createdAt:ride.createdAt-20000+i,
    status:i?'crashed':'completed',jar:{...ride.jar,phase,settlement,scoring:false}
  }));
  for(const old of history) a.app.get('saveRideRecord')(old);
  await a.enter();
  for(let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
  await a.send(1,'proof',jarProof);
  assert.equal(a.record().jar.settlement,'paid');
  assert.deepEqual(a.balance(),[3,-1,-1,-1]);
  await a.restart();
  await a.send(2,'proof',jarProof);
  for(const old of history) {
    const restored=a.app.get('rideRecords').find(r=>r.rideId===old.rideId);
    assert.equal(restored.jar.settlement,old.jar.settlement);
    assert.equal(restored.pointEntries?.length||0,0);
    assert.equal(a.app.get('pendingCrashRides').has(old.rideId),false);
  }
  for(let i=0;i<4;i++) assert.equal((await a.send(i,'query')).count,1);
  assert.deepEqual(a.balance(),[3,-1,-1,-1]);
});

test('盗罐同账号两席仅罚一次，团购再有责时按共享记录自动冻结',async t=>{
  const a=await jarApp(t,{shared:true});
  await a.send(1,'failed');
  await a.send(1,'failed');
  a.tick(600001);
  a.decide();
  a.decide();
  assert.equal(a.record().jar.settlement,'crashed');
  assert.deepEqual(a.balance(),[2,-6,-6,2]);
  const app=a.app, accounts=app.get('userAccounts');
  assert.equal(!!accounts.B.isFrozen,false);
  assert.equal(app.get('crashFreezeState.get(userAccounts.B).count'),1);
  for(const id of ['A','B','D']) accounts[id].rooms.push('测试房间');
  const id=await app.openRide();
  await prepare(app,id,[]);
  app.report('B',id);
  app.get('processCrashReports')(id);
  assert.equal(accounts.B.isFrozen,true);
  assert.deepEqual(Array.from(accounts.B.autoFreeze.rides,r=>r.rideId),[a.record().rideId,id]);
  assert.ok(!accounts.A.isFrozen&&!accounts.D.isFrozen);
});

test('盗罐只当地主第六车、零分无预留，等待补写的日账重启后仍只提交一次', async t => {
  const a = await jarApp(t);
  const jar = a.app.get('Jar');
  for (let i = 0; i < 5; i++) jar.index({ ...a.record(), rideId: 'prior-' + i,
    jar: { day: a.record().jar.day, phase: 'ended', settlement: 'paid' } });
  await a.enter();
  for (let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
  const rename = a.app.disk.renameSync;
  a.app.disk.renameSync = (file, to) => {
    if (to.includes('rideRecords')) throw new Error('模拟日文件暂不可写');
    return rename(file,to);
  };
  const response = await a.send(1,'proof',jarProof);
  assert.equal(response.count,6);
  assert.match(response.reason,/满六次/);
  assert.equal(response.host,false);
  assert.equal(response.member,false);
  assert.ok(a.app.get('userAccounts').A.pendingRideWrites);
  await a.restart();
  await a.send(2,'proof',jarProof);
  assert.deepEqual(a.balance(),[3,-1,-1,-1]);
  assert.deepEqual([...a.record().jar.counts],[6,6,6,6]);
});

test('盗罐房间缺位按实际撮合资格和独立连接计算，主动查询与推送一致',async t=>{
    const app=await boot(temporaryData(t));
    const name='盗罐测试',config={name,type:'jar',mode:'random',count:4};
    const accounts=app.get('userAccounts'),connections=app.get('userConnections');
    const ids=['A','B','C','D'];
    connections.clear();
    const users=ids.map((id,i)=>{
        accounts[id]={points:0,rooms:[name]};
        connections.set(id,{userInfo:{username:id},connections:[{socketId:id,jarProtocol:true,supportsRidePrecheck:true}]});
        return {username:id,uid:String(100000001+i),roomType:'jar',socketId:id,accountId:id,hostOnly:false};
    });
    const room={...config,users};
    app.get('rooms').push(config);
    app.get('roomUsers').set(name,room);
    const lastRoom=()=>app.messages.findLast(m=>m.uid==='A'&&m.data.type==='rooms-status').data.data[name];
    const verify=async missingRole=>{
        await app.send('A',{type:'get-rooms-status'});
        const current=lastRoom();
        assert.equal(current.missingRole,missingRole);
        assert.doesNotMatch(JSON.stringify(current),/"(points|activated|used|socketId|lastStart|counts)"/);
        app.get('sendRoomsStatusToAll')();
        assert.deepEqual(lastRoom(),current);
        if(missingRole) {
            await app.get('checkAndHandleRideInternal')(name);
            assert.equal(app.get('RideManager').activeRides.size,0);
        }
    };
    const activate=async i=>app.send(ids[i],{type:'jar',action:'activate',uid:users[i].uid,source:'jar',
        route:'winter-1',success:true,start:app.clock.now-1000,end:app.clock.now});
    await verify('host');
    await activate(0);
    assert.equal(lastRoom().missingRole,undefined);
    await verify(undefined);
    accounts.D.points=-1;
    await verify('member');
    accounts.D.points=0;
    room.users=users.slice(0,3);
    await verify('member');
    room.users=[...room.users,{...users[3],socketId:'B',accountId:'B'}];
    await verify('member');
    room.users=users;
    for(const i of [1,2,3]) await activate(i);
    for(const user of users) user.hostOnly=true;
    await verify('member');
    for(const i of [0,2,3]) users[i].hostOnly=false;
    // A 最早且能当地主，不得改用仅地主的 B 让 A 去补队员。
    await verify('member');
    users[1].hostOnly=false;
    await verify(undefined);
    const before=app.get('Jar').eligibility(users[1].uid,'B');
    assert.equal(before.used,false);
    assert.equal(before.count,0);
    await app.get('checkAndHandleRideInternal')(name);
    const ride=[...app.get('RideManager').activeRides.values()][0];
    assert.equal(ride.host.uid,users[0].uid);
    assert.equal(new Set(ride.riders.map(s=>s.socketId)).size,4);
});

test('盗罐最早的地主不因人数不足被跳过，跨玩法与缺少跟跑声明拒绝',async t=>{
  const a = await jarApp(t);
  const jar = a.app.get('Jar');
  const config = { name:'盗罐测试',type:'jar',count:4,mode:'random' };
  const users = a.uids.map((uid,i)=>({uid,accountId:'ABCD'[i],socketId:'ABCD'[i],roomType:'jar',hostOnly:i===1}));
  await a.send(1,'activate',a.active);
  const select = () => jar.select(config, users, (host,seats)=>seats.filter(r=>r!==host).slice(0,3));
  assert.equal(select().missingRole,'member');
  users.push(users.shift());
  assert.equal(select().host,users[0]);
  assert.deepEqual([...select().teamMembers],users.slice(1));
  assert.ok(jar.validate(users[0],{mode:'random'}));
  assert.ok(jar.validate({...users[1],hostOnly:undefined},config));
});

test('盗罐先选最早的地主，再选最早的三名合格队员，重进排尾且高分和仅地主不插队',async t=>{
  const app=await boot(temporaryData(t));
  const name='北方';
  app.connect('管理');
  app.get('adminConnections').set('管理',{adminInfo:{username:'管理'},connections:[{socketId:'管理'}]});
  await app.send('管理',{type:'create-room',roomName:name,roomType:'jar',roomMode:'points',roomCount:4});
  const config=()=>app.get('rooms').find(r=>r.name===name);
  assert.equal(config().mode,'random');
  await app.send('管理',{type:'edit-room-properties',roomName:name,newRoomName:name,roomMode:'vip',roomCount:4});
  assert.equal(config().mode,'random');
  const entries = new Map();
  const join=async id=>app.send(id,entries.get(id));
  // A 不具地主资格。B 第一位激活者重进排尾，C 承接地主，D 仅地主，E 入队后变负分，H 高分。
  for (const [i,id] of Array.from('ABCDEFGH').entries()) {
    const uid=String(100000001+i);
    const socket=app.connect(id);
    socket.timeout=()=>({emit:(event,request,done)=>done(null,{ok:true})});
    app.get('userAccounts')[id]={points:id==='H'?999:0,rooms:[name]};
    app.get('userConnections').set(id,{userInfo:{username:id},connections:[{socketId:id,jarProtocol:1,supportsRidePrecheck:true}]});
    if('BCDH'.includes(id)) await app.send(id,{type:'jar',uid,action:'activate',source:'jar',route:'winter-1',
      success:true,start:app.clock.now-1000,end:app.clock.now});
    entries.set(id,{type:'user-online',room:name,username:id,uid,roomType:'jar',hostOnly:id==='D'});
    await join(id);
  }
  const order=()=>Array.from(app.get('roomUsers').get(name).users,r=>r.accountId).join('');
  assert.equal(order(),'ABCDEFGH');
  await join('C');
  assert.equal(order(),'ABCDEFGH');
  await app.send('B',{type:'user-offline',room:name,uid:entries.get('B').uid});
  await join('B');
  assert.equal(order(),'ACDEFGHB');
  app.get('userAccounts').E.points=-1;
  await app.get('checkAndHandleRideInternal')(name);
  const ride=[...app.get('RideManager').activeRides.values()][0];
  assert.equal(ride.host.accountId,'C');
  assert.equal(Array.from(ride.riders,r=>r.accountId).join(''),'CAFG');
  assert.equal(order(),'DEHB');
});

test('盗罐空名单不能取代三名队员的失败证据', async t => {
  const a = await jarApp(t);
  a.tick(570000);
  for (const i of [1,2,3]) await a.send(i,'failed');
  assert.equal((await a.send(0,'host',{present:[],confirmed:true})).ok,false);
  a.tick(30000);
  await a.restart();
  a.tick(91000);
  assert.equal((await a.send(0,'host',{present:a.uids.slice(1),confirmed:true})).ok,false);
  a.decide();
  assert.deepEqual(a.balance(),[-6,2,2,2]);
});

test('盗罐取消后在首报两分钟内复核全齐，不再开跑也不误扣', async t => {
  const a = await jarApp(t);
  a.tick(570000);
  await a.send(1,'failed');
  a.tick(30000);
  await a.restart();
  await a.send(0,'host',{present:a.uids.slice(1),confirmed:true});
  a.tick(90000);
  a.decide();
  assert.equal(a.record().jar.phase,'cancelled');
  assert.deepEqual(a.balance(),[0,0,0,0]);
});

test('盗罐首证后继续放行，接管和散队不被账户内的旧补写记录回滚',async t=>{
  const a = await jarApp(t);
  await a.enter();
  for (let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
  await a.send(1,'proof',jarProof);
  await a.send(0,'handoff',{state:'closed'});
  for (let i=1;i<=3;i++) {
    await a.send(i,'done',{stage:1});
    await a.send(i,'ready',{stage:2});
  }
  for (let i=1;i<=3;i++) await a.send(i,'left',{player:0});
  await a.restart();
  const {jar} = a.record();
  assert.equal(jar.phase,'ended');
  assert.equal(jar.handoff,'closed');
  assert.equal(jar.left.length,3);
  assert.equal(jar.stages.length,3);
  assert.equal(a.app.get('Jar').occupied(a.uids[1],'B'),false);
});

test('盗罐取消启动同日排到候补之后并保留身份，跨日不重排',async t=>{
  for (const cross of [false,true]) {
    const app = await jarApp(t, {cancel:true});
    const manager = app.get('RideManager');
    assert.equal(manager.launchRecoveries.size,4);
    const waiting={uid:'100000010',roomType:'jar',accountId:'候补'};
    app.get('roomUsers').get('盗罐测试').users.push(waiting);
    app.clock.now += cross ? 86400000 : 120001;
    for (const item of [...manager.launchRecoveries.values()]) manager.finishLaunchRecovery(item);
    const seats = app.get('roomUsers').get('盗罐测试').users;
    assert.equal(seats.length,cross?1:5);
    assert.equal(seats[0],waiting);
    if (!cross) {
      assert.equal(seats.find(s=>s.accountId==='A').hostOnly,true);
      assert.ok(seats.slice(1).every(s=>s.joinedAt===app.clock.now));
    }
    assert.equal(app.messages.filter(m=>m.data.type==='ride-requeue').length,4);
  }
});

test('同一 UID 混排时团购先发取消，盗罐原席同日回到队尾，跨日不恢复',async t=>{
  for(const launch of [false,true]) for(const cross of [false,true]) {
    const app=await boot(temporaryData(t));
    const get=app.get, manager=get('RideManager');
    const names=['混排盗罐','混排团购'];
    get('rooms').push({name:names[0],mode:'random',type:'jar',count:4},{name:names[1],mode:'random',count:4});
    const uid=id=>String(100000000+id.charCodeAt(0));
    for(const id of 'ABCDEF') {
      const socket=app.connect(id);
      socket.timeout=()=>({emit:(_event,_request,done)=>done(null,{ok:true})});
      get('userConnections').set(id,{userInfo:{username:id},connections:[{socketId:id,jarProtocol:1,supportsRidePrecheck:true}]});
      get('userAccounts')[id]={points:0,rooms:names};
    }
    const join=(id,jar)=>app.send(id,{type:'user-online',uid:uid(id),username:id,room:names[jar?0:1],
      ...(jar?{roomType:'jar',hostOnly:false}:{notHost:id!=='B'})});
    for(const id of 'AEF') await join(id,true);
    for(const id of 'BACD') await join(id,false);
    const order=i=>Array.from(get('roomUsers').get(names[i]).users,u=>u.accountId).join('');
    assert.equal(order(0),'AEF');
    await get('checkAndHandleRideInternal')(names[1]);
    const rideId=[...manager.activeRides.keys()][0];
    assert.ok(rideId);
    assert.equal(order(0),'EF');
    if(cross) app.clock.now+=86400000;
    for(const id of 'BACD') await app.send(id,{type:'ride-ready',uid:uid(id),rideId,ready:launch||id!=='D',
      supportsLaunchAck:true,supportsCancelCleanup:true,imageMeta:{hasImage:false}});
    if(launch) {
      for(const id of 'BACD') await app.send(id,{type:'ride-started',uid:uid(id),rideId,success:id!=='D'});
      for(const id of 'BACD') await app.send(id,{type:'ride-cleaned',uid:uid(id),rideId,success:true});
      app.clock.now+=120001;
      for(const entry of [...manager.launchRecoveries.values()]) manager.finishLaunchRecovery(entry);
      const msg=app.messages.find(m=>m.uid==='A'&&m.data.type==='ride-requeue');
      assert.equal(msg.data.restored.includes(names[0]),!cross);
    }
    assert.equal(order(1),launch?'BACD':'BAC');
    assert.equal(order(0),cross?'EF':'EFA');
  }
});

test('盗罐重复入场不覆盖地主复核，上一段结束后再启动无人到达计时',async t=>{
  const a=await jarApp(t);
  for(let i=1;i<=3;i++) await a.send(i,'entered',{player:i+1});
  a.tick(3000);
  await a.send(0,'host',{present:a.uids.slice(1,3),confirmed:true});
  await a.send(3,'entered',{player:4});
  assert.equal(a.record().jar.phase,'entering');
  await a.send(0,'host',{present:a.uids.slice(1),confirmed:true});
  for(let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
  a.tick(590000);
  for(let i=1;i<=3;i++) await a.send(i,'done',{stage:1});
  a.tick(10001);
  assert.equal(a.record().jar.phase,'running');
  a.tick(590000);
  assert.equal(a.record().jar.phase,'leaving');
});

test('盗罐模拟账本区分旧行、退到单人后的获得和本车新增，离队前确认才允许补报',async t=>{
  const body=fs.readFileSync(path.join(__dirname,'../js/ArtifactsJarRaiding/main.js'),'utf8');
  for (const mode of ['旧行下移','单人世界','中断观察','本车获得']) {
    const a=await jarApp(t);
    await a.enter();
    for(let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
    let player=3, lines=[], sending=false;
    const script=vm.createContext({
      log:{warn(){},info(){}},file:{ReadImageMatSync:v=>v},
      RecognitionObject:{TemplateMatch:v=>v,ocr(){}},
      captureGameRegion:()=>({dispose(){},findMulti:()=>lines.map(text=>({text}))})
    });
    vm.runInContext(body.slice(0,body.lastIndexOf('(async () =>')),script);
    script.playerSignOnFrame=()=>player;
    script.post=async(name,data)=>{
      assert.equal(name,'jar-proof.json');
      assert.equal(mode,'本车获得');
      if(!sending) throw Error('暂时离线');
      assert.equal((await a.send(2,'proof',data)).ok,true);
    };
    const state={member:true,detector:true,scan:script.detector()};
    const read=async(rows,stage=1)=>{
      lines=rows;
      await script.observeLoot({},state,stage);
    };
    await read([],0);
    if(mode==='旧行下移') await read(['游医的药壶']);
    if(mode==='单人世界') player=0;
    if(mode==='中断观察') {
      await read(['获得','游医的药壶']);
      player=-1;
      await read([]);
      assert.equal(state.left,undefined);
      player=3;
    }
    for(let i=0;i<(mode==='中断观察'?1:2);i++) await read(['获得','摩拉 ×600','游医的药壶']);
    assert.equal(!!state.pending,mode==='本车获得');
    assert.equal(state.proof,undefined);
    player=0;
    await a.send(2,'left',{player:0});
    sending=true;
    await script.submitProof(state);
    const paid=mode==='本车获得';
    assert.deepEqual(a.balance(),paid?[3,-1,-1,-1]:[0,0,0,0]);
    for(let i=0;i<4;i++) assert.equal((await a.send(i,'query')).count,Number(paid));
  }
});

test('盗罐收尾补送按服务端首次收件时刻结算，十秒、二十五秒和两分钟截止均不重复记次',async t=>{
    for(const ms of [10000,25000,119999,120000]) {
        const a=await jarApp(t);
        await a.enter();
        for(let i=1;i<=3;i++) await a.send(i,'ready',{stage:1});
        for(let i=1;i<=3;i++) await a.send(i,'left',{player:0});
        assert.equal(a.record().jar.phase,'reporting');
        a.tick(ms);
        const proof={...jarProof,requestId:'原车已确认'};
        for(let n=0;n<2;n++) assert.equal((await a.send(1,'proof',proof)).ok,true);
        const valid=ms<120000;
        assert.equal(a.record().jar.settlement,valid?'paid':'empty');
        assert.deepEqual(a.balance(),valid?[3,-1,-1,-1]:[0,0,0,0]);
        for(let i=0;i<4;i++) assert.equal((await a.send(i,'query')).count,Number(valid));
    }
});
