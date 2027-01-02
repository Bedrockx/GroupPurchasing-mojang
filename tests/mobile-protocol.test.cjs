const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

function mobile() {
    const html = fs.readFileSync(path.resolve(__dirname, '../mobile/mojang.html'), 'utf8');
    const sent = [], messages = [], images = [], revoked = [];
    const callbacks = new Map(), events = {};
    let now = 0, counter = 0, urlId = 0;
    function advance(ms) {
        const deadline = now + ms;
        for (;;) {
            const next = [...callbacks].filter(([, t]) => t.due <= deadline).sort((a, b) => a[1].due - b[1].due)[0];
            if (!next) break;
            now = next[1].due;
            callbacks.delete(next[0]);
            next[1].fn();
        }
        now = deadline;
    }
    const inputs = {
        'main-container': { classList: { contains: name => name === 'feature-remote', add() {}, remove() {} } },
        'remote-screenshot-auto': { checked: false },
        'remote-screenshot-width': { value: '480' }, 'remote-screenshot-refresh': {}, 'remote-screenshot-status': {},
        'remote-screenshot-result': { replaceChildren(...nodes) { this.nodes = nodes; } },
        'online-username': { value: '队员' }, 'online-uid': { value: '100000002' },
        'online-room': { value: '房间' }, 'online-not-host': { checked: true },
        'mobile-points': { classList: { contains: () => false } },
        'mobile-ride': { classList: { contains: () => true } }
    };
    const context = vm.createContext({
        window: { addEventListener(key, fn) { events[key] = fn; } },
        document: {
            getElementById: id => inputs[id], querySelectorAll: () => [],
            addEventListener(key, fn) { events[key] = fn; },
            createElement(tag) { const node = {}; if (tag === 'img') images.push(node); return node; }
        },
        URL: { createObjectURL: () => 'blob:' + (++urlId), revokeObjectURL: url => revoked.push(url) },
        Blob, localStorage: { getItem() {} }, messages, sent,
        setInterval(fn) { events.cleanup = fn; }, crypto: webcrypto,
        setTimeout(fn, delay) { callbacks.set(++counter, { fn, due: now + delay }); return counter; },
        clearTimeout(id) { callbacks.delete(id); }
    });
    const run = code => vm.runInContext(code, context);
    run(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
    run("loggedInAccountId = 'B'; selectedConnectionId = '桌面'; isLoggedIn = true;");
    run("socket = { connected: true, emit: (event, message) => sent.push(message) };");
    run("renderOnlineUsers = updateMobileRoomsDisplay = loadConnections = loadOnlineUsers = () => {};");
    run("showCmdMessage = message => messages.push(message);");
    events.load();
    const receive = value => context.handleMessage(value);
    const toggle = value => { inputs['remote-screenshot-auto'].checked = value; run('toggleScreenshotRefresh()'); };
    const data = (requestId, body) => receive({ type: 'mobile-command-data', requestId, ...body });
    const frame = (id, sequence = 0, totalChunks = 1) =>
        data(id, { dataType: 'image', sequence, totalChunks, chunk: new Uint8Array([1, 2]) });
    return { run, sent, messages, receive, inputs, advance, events, images, revoked, toggle, data, frame };
}

test('同名桌面不串账号，切换连接后不显示上一桌面的排队结果', () => {
    const view = mobile();
    view.receive({ type: 'rooms-status', data: {}, allOnlineItems: [
        { accountId: 'A', connectionId: '桌面', uid: '100000001' },
        { accountId: 'B', connectionId: '桌面', uid: '100000002', room: '房间', username: '队员' },
        { accountId: 'B', connectionId: '其他', uid: '100000003' }
    ] });
    assert.equal(view.run('onlineUsers.length'), 1);
    view.run('selectedUser = onlineUsers[0]; sendOfflineCommand()');
    const offline = view.sent[0].data;
    assert.equal(offline.params.uid, '100000002');
    assert.equal(offline.targetConnectionId, '桌面');
    assert.ok(offline.requestId);
    view.run("remoteRequests.clear(); selectedConnectionId = '其他'");
    view.receive({ type: 'mobile-command-result', data: { requestId: offline.requestId, success: true, message: '旧回执' } });
    assert.deepEqual(view.messages, []);
    view.run('sendOnlineCommand()');
    const request = view.sent[1].data;
    assert.equal(request.command, 'online');
    assert.equal(request.params.notHost, true);
    view.receive({ type: 'mobile-command-result', data: { requestId: request.requestId, success: false, message: '账号已被冻结' } });
    assert.deepEqual(view.messages, ['账号已被冻结']);
    assert.equal(view.run('remoteRequests.size'), 0);
});

test('仅当前账号积分变化时刷新活动榜单，可显示旧数字 UID 和未归责的收证状态', () => {
    const view = mobile();
    for (const account of ['A', 'B']) view.receive({ type: 'account-state', data: { account, points: 2 } });
    assert.deepEqual(view.sent.map(m => m.type), ['get-points-ranking']);
    assert.equal(view.run('maskUid(100000002)'), view.run("maskUid('100000002')"));
    assert.equal(view.run("rideDisplayStatus({status:'completed', pendingCrashReports:[{}]})"), 'collecting');
});

test('桌面预览等待图片真正显示后再计 1 秒，慢传输、重复分片与手动刷新不会叠加', () => {
    const v = mobile();
    assert.equal(v.inputs['remote-screenshot-auto'].checked, false);
    v.inputs['remote-screenshot-width'].value = 7800;
    v.toggle(true);
    const first = v.sent[0].data;
    assert.equal(first.command, 'get-screenshot');
    assert.equal(first.params.maxWidth, 3840);
    v.data(first.requestId, { dataType: 'screenshot-meta', payload: { width: 1280, height: 720 } });
    v.frame(first.requestId, 1, 2);
    v.frame(first.requestId, 1, 2);
    v.advance(4200);
    v.run('requestRemoteScreenshot()');
    assert.equal(v.sent.length, 1);
    assert.equal(v.images.length, 0);
    v.frame(first.requestId, 0, 2);
    v.frame(first.requestId);
    assert.equal(v.images.length, 1);
    v.advance(3400);
    assert.equal(v.sent.length, 1);
    v.images[0].onload();
    const panel = v.inputs['remote-screenshot-result'];
    assert.match(panel.nodes[1].textContent, /^1280 × 720 · 上次更新 \d{1,2}:\d\d:\d\d$/);
    assert.equal(v.run('remoteRequests.size + remoteTransfers.size'), 0);
    v.advance(999);
    assert.equal(v.sent.length, 1);
    v.advance(1);
    assert.equal(v.sent.length, 2);
    v.advance(2000);
    assert.equal(v.sent.length, 2);
    v.frame(v.sent[1].data.requestId);
    assert.equal(panel.nodes[0], v.images[0]);
    v.images[1].onload();
    assert.deepEqual(v.revoked, ['blob:1']);
    v.advance(700);
    v.run('requestRemoteScreenshot()');
    v.advance(300);
    assert.equal(v.sent.length, 3);
    v.frame(v.sent[2].data.requestId);
    v.images[2].onload();
    v.advance(800);
    v.toggle(false);
    v.advance(5000);
    assert.equal(v.sent.length, 3);
    assert.deepEqual(v.revoked, ['blob:1', 'blob:2']);
    assert.equal(v.inputs['remote-screenshot-refresh'].disabled, false);
    assert.match(v.inputs['remote-screenshot-status'].textContent, /已停止，当前为上次截图/);
});

test('关闭、切换桌面、离开远程页、转入后台后丢弃未完成图片和迟到回调', () => {
    for (const stop of [
        v => v.toggle(false),
        v => v.run("clearSchedules = () => {}; resetRemoteControlState(); selectedConnectionId = '另一台';"),
        v => v.run("switchTab = () => {}; switchMobileFeature('online', null)"),
        v => { v.run('document.hidden = true'); v.events.visibilitychange(); },
        v => v.events.pagehide()
    ]) {
        const v = mobile();
        v.toggle(true);
        const id = v.sent[0].data.requestId;
        v.frame(id);
        stop(v);
        v.images[0].onload();
        v.frame(id);
        v.advance(3500);
        assert.equal(v.sent.length, 1);
        assert.equal(v.inputs['remote-screenshot-result'].nodes, undefined);
        assert.equal(v.inputs['remote-screenshot-auto'].checked, false);
        assert.deepEqual(v.revoked, ['blob:1']);
        assert.equal(v.run('remoteRequests.size + remoteTransfers.size'), 0);
    }
});

test('图片解码失败、远程超时或拒绝均停止刷新，上一张保留并且可手动再试', () => {
    for (const fail of [
        (v, id) => { v.frame(id); v.images[1].onerror(); },
        (v, id) => v.data(id, { dataType: 'error', payload: { message: '模拟失败' } }),
        (v, id) => v.receive({ type: 'mobile-command-result', data: { requestId: id, success: false, message: '获取失败' } }),
        v => { v.run('remoteRequests.get(activeScreenshotId).createdAt = 1'); v.events.cleanup(); }
    ]) {
        const v = mobile();
        v.run('requestRemoteScreenshot()');
        v.frame(v.sent[0].data.requestId);
        v.images[0].onload();
        v.advance(2000);
        assert.equal(v.sent.length, 1);
        v.toggle(true);
        fail(v, v.sent[1].data.requestId);
        v.advance(18000);
        assert.equal(v.sent.length, 2);
        assert.equal(v.inputs['remote-screenshot-result'].nodes[0], v.images[0]);
        assert.equal(v.inputs['remote-screenshot-auto'].checked, false);
        assert.match(v.inputs['remote-screenshot-status'].textContent, /失败|超时/);
        assert.equal(v.run('remoteRequests.size + remoteTransfers.size'), 0);
        v.run('requestRemoteScreenshot()');
        assert.equal(v.sent.length, 3);
    }
});

test('手机上线失败显示具体原因，准备失败只提示选定电脑，保护结束恢复后清除原提示',()=>{
    const view = mobile();
    const box = view.inputs['ride-problem'] = {hidden:true};
    view.run('sendOnlineCommand()');
    const {requestId,params}=view.sent[0].data;
    view.receive({type:'mobile-command-result',data:{requestId,command:'online',targetConnectionId:'桌面',
        success:false,uid:params.uid,message:'未上线：请检查发车调度'}});
    assert.equal(box.hidden,false);
    assert.match(box.textContent,/100\*\*\*002.*检查发车调度/);
    view.receive({type:'ride-error',targetConnectionId:'其他',uid:params.uid,message:'旧电脑错误'});
    assert.ok(!box.textContent.includes('旧电脑'));
    view.receive({type:'ride-error',targetConnectionId:'桌面',room:'房间',uid:params.uid,message:'测试车启动失败'});
    assert.match(box.textContent,/测试车启动失败/);
    const seat={accountId:'B',uid:params.uid,room:'房间',connectionId:'桌面'};
    view.receive({type:'rooms-status',allOnlineItems:[{...seat,room:'待机'}],pendingRequeues:[{...seat,cancelledRideId:'测试车'}]});
    assert.equal(box.hidden,false);
    view.receive({type:'rooms-status',allOnlineItems:[seat]});
    assert.equal(box.hidden,true);
    assert.equal(box.textContent,'');
});

test('手机待重排只显示当前桌面的原房间，切入新车后清除旧选择', () => {
  const view = mobile();
  const seat = { accountId:'B', uid:'100000002', username:'队员', room:'原房', connectionId:'桌面' };
  const pending = { ...seat, cancelledRideId:'取消车' };
  view.receive({ type:'rooms-status', allOnlineItems:[], pendingRequeues:[pending,
    { ...pending, accountId:'其他' }, { ...pending, connectionId:'另一台' }] });
  assert.equal(view.run('onlineUsers.length'), 1);
  view.run('selectedUser = onlineUsers[0]; sendOfflineCommand()');
  assert.equal(view.sent.at(-1).data.params.cancelledRideId, '取消车');
  view.receive({ type:'rooms-status', allOnlineItems:[seat], pendingRequeues:[] });
  assert.equal(view.run('selectedUser'), null);
  view.run('sendOfflineCommand()');
  assert.equal(view.sent.length, 1);
});

test('截图传输中停止只取消本请求，重新打开不复用旧编号和迟到分片', () => {
  const view = mobile();
  view.toggle(true);
  const first = view.sent[0].data;
  view.frame(first.requestId, 0, 2);
  view.run("selectedConnectionId = '新桌面'");
  view.toggle(false);
  assert.equal(view.sent[1].data.command, 'cancel-screenshot');
  assert.equal(view.sent[1].data.targetConnectionId, '桌面');
  assert.equal(view.sent[1].data.requestId, first.requestId);
  view.toggle(true);
  const second = view.sent[2].data;
  assert.notEqual(second.requestId, first.requestId);
  view.frame(first.requestId, 1, 2);
  assert.equal(view.images.length, 0);
  view.frame(second.requestId);
  assert.equal(view.images.length, 1);
  view.images[0].onload();
  view.toggle(false);
  view.advance(1001);
  assert.equal(view.sent.length, 3);
});

test('未携带请求编号的执行回执也按来源桌面过滤', () => {
  const view = mobile();
  const data = { command:'execute-schedule', success:true, message:'处理完成', targetConnectionId:'其他' };
  view.receive({ type:'mobile-command-result', data });
  assert.deepEqual(view.messages, []);
  view.receive({ type:'mobile-command-result', data:{ ...data, targetConnectionId:'桌面' } });
  assert.deepEqual(view.messages, ['处理完成']);
});

test('手机调度等待回执时不重复发送，失败或旧版桌面回执后可以继续',()=>{
    const v=mobile();
    v.run("scheduleSourceId=selectedConnectionId;selectedScheduleId='任务';schedules=[{id:'任务'}];sendScheduleCommand();sendScheduleCommand()");
    assert.equal(v.sent.length,1);
    const {requestId,command}=v.sent[0].data;
    assert.ok(requestId);
    v.receive({type:'mobile-command-result',data:{command,requestId,success:false,message:'启动失败'}});
    v.run('sendScheduleCommand()');
    assert.equal(v.sent.length,2);
    v.receive({type:'mobile-command-result',data:{command,targetConnectionId:'桌面',success:true,message:'已启动'}});
    v.run('sendScheduleCommand()');
    assert.equal(v.sent.length,3);
});

test('切换桌面或退出清除命令草稿与输出，重选原桌面保留，不向任一桌面发送命令',()=>{
    const v=mobile();
    for (const key of ['remote-log-client-button','remote-log-bgi-button','remote-program-status','schedule-panel','offline-panel']) {
        v.inputs[key]={setAttribute(){},classList:{contains:()=>true}};
    }
    v.inputs['remote-output']={textContent:'上台电脑的输出'};
    v.inputs['remote-cmd-input']={value:'未发送的命令'};
    v.run("clearSchedules=renderRemoteLogBrowser=renderRemoteExecutableBrowser=updateCurrentConnectionDisplay=()=>{}");
    v.run("selectConnection('桌面',false)");
    assert.equal(v.inputs['remote-cmd-input'].value,'未发送的命令');
    v.run("selectConnection('第二台',false)");
    assert.equal(v.inputs['remote-output'].textContent,'');
    assert.equal(v.inputs['remote-cmd-input'].value,'');
    v.inputs['remote-cmd-input'].value='其他草稿';
    v.run('resetRemoteControlState(true)');
    assert.equal(v.inputs['remote-cmd-input'].value,'');
    assert.equal(v.sent.length,0);
});

test('手机连续选择两份日志，第一份的迟到分片或空文件不能覆盖第二份',async()=>{
    for(const empty of [false,true]){
        const v=mobile();
        for(const id of ['remote-log-kb','remote-log-preview-name','remote-log-preview-content','remote-log-save-button']) v.inputs[id]={};
        v.run("requestRemoteLogTail('client','first.log')");
        const a=v.sent.at(-1).data.requestId;
        const chunk=(id,sequence,totalChunks,value)=>v.data(id,{dataType:'log-tail',sequence,totalChunks,chunk:new TextEncoder().encode(value)});
        if(!empty)chunk(a,0,2,'初始');
        v.run("requestRemoteLogTail('client','second.log')");
        const b=v.sent.at(-1).data.requestId;
        chunk(b,0,1,'第二份内容');
        if(empty)v.data(a,{dataType:'log-tail-empty',payload:{}});
        else chunk(a,1,2,'迟到');
        await new Promise(setImmediate);
        assert.equal(v.inputs['remote-log-preview-name'].textContent,'second.log');
        assert.equal(v.inputs['remote-log-preview-content'].textContent,'第二份内容');
        assert.equal(v.run('remoteTransfers.size+remoteRequests.size'),0);
    }
});

test('手机盗罐只当地主与团购身份隔离，资格限定本机和本 UID，切换电脑废弃旧回执',()=>{
    const v=mobile(), field=v.inputs;
    field['mobile-role']={};
    field['online-not-host'].dataset={jar:'false'};
    field['mobile-jar-quota']={};
    const check=field['online-not-host'], hint=field['mobile-jar-quota'];
    const status={type:'rooms-status',data:{房间:{type:'jar'},大澡堂:{}}};
    v.receive(status);
    v.receive(status);
    assert.equal(v.sent.length,1);
    assert.match(field['mobile-role'].textContent,/不当队员/);
    assert.equal(check.checked,false);
    const reply=(query,count)=>v.receive({type:'jar-result',ok:true,uid:query.uid,requestId:query.requestId,count,activated:true,member:true,host:true});
    const initial=v.sent.at(-1);
    reply(initial,2);
    assert.match(hint.textContent,/2\/6.*已激活/);
    check.checked=true;
    v.run('mobileJarOption()');
    assert.match(hint.textContent,/仅当地主/);
    assert.doesNotMatch(hint.textContent,/可当队员/);
    check.checked=false;
    v.run('mobileJarOption()');
    assert.match(hint.textContent,/可当队员/);
    assert.equal(v.sent.length,1);
    field['online-uid'].value='100';
    v.run('mobileJarOption()');
    reply(initial,6);
    assert.equal(hint.textContent,'');
    field['online-uid'].value=initial.uid;
    v.run('mobileJarOption()');
    const previous=v.sent.at(-1);
    for(const key of ['remote-log-client-button','remote-log-bgi-button','remote-program-status','schedule-panel','offline-panel']) {
        field[key]={setAttribute(){},classList:{contains:()=>true}};
    }
    field['remote-output']={};
    field['remote-cmd-input']={};
    v.run("clearSchedules=renderRemoteLogBrowser=renderRemoteExecutableBrowser=updateCurrentConnectionDisplay=()=>{}; selectConnection('另一台',false)");
    const current=v.sent.at(-1);
    assert.notEqual(previous.requestId,current.requestId);
    reply(current,3);
    reply(previous,5);
    assert.match(hint.textContent,/3\/6/);
    check.checked=true;
    v.run('sendOnlineCommand()');
    const online=v.sent.at(-1).data;
    assert.equal(online.targetConnectionId,'另一台');
    assert.equal(online.params.roomType,'jar');
    assert.equal(online.params.hostOnly,true);
    assert.equal(online.params.notHost,undefined);
    field['online-room'].value='大澡堂';
    v.run('mobileJarOption()');
    assert.equal(check.checked,false);
    assert.equal(hint.hidden,true);
    reply(current,1);
    assert.equal(hint.textContent,'');
    assert.equal(field['mobile-role'].textContent,'不当房主');
});
