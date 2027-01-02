const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const group = 'ArtifactsGroupPurchasing';
const solo = 'AAA-Artifacts-Bulk-Supply';
const noop = () => {};

// 只延迟脚本入口，测试直接调用发布脚本的主流程和函数。文件读写均在内存中。
function loadScript(name, settings = {}) {
    const writes = new Map();
    const filename = path.join(__dirname, '..', 'js', name, 'main.js');
    const source = fs.readFileSync(filename, 'utf8');
    const script = source.replace('(async function () {', 'const runMain = (async function () {')
        .replace(/\n\}\)\(\);/, '\n});');
    const ctx = vm.createContext({
        settings: { groupMode: '手动进入后运行', runExtra: true, autoOnline: '测试-100000001-房间', accountName: '测试', ...settings },
        file: {
            ReadImageMatSync: name => name,
            ReadTextSync: () => JSON.stringify({ onlineInfo: { gameName: '测试' } }),
            IsFile: name => writes.has(name),
            readText: name => writes.get(name) ?? '',
            writeText: (name, value) => writes.set(name, value)
        },
        RecognitionObject: { TemplateMatch: name => name, ocr: (_x, y) => y },
        log: { info: noop, warn: noop, error: noop },
        notification: { send: noop, Send: noop },
        genshin: { returnMainUi: noop, tpToStatueOfTheSeven: noop, clearPartyCache: noop },
        setGameMetrics: noop, dispatcher: { AddTrigger: noop }, RealtimeTimer: class {},
        sleep: noop, moveMouseTo: noop, keyPress: noop
    });
    vm.runInContext(script, ctx, { filename });
    ctx.findAndClick = () => true;
    return { ctx, run: expression => vm.runInContext(expression, ctx), writes };
}

function supplyOcr(ctx, stored, total) {
    ctx.numberTemplateMatch = templates => {
        if (templates === 'assets/已储存经验数字') return stored.shift();
        if (templates === 'assets/分解可获得经验数字') return total.shift();
        return 1000; // 批发脚本另读一次分解数量
    };
}

for (const name of [group, solo]) {
    test(name + ' 分解经验只计算选中圣遗物的增量', async () => {
        const { ctx } = loadScript(name);
        for (const [stored, total, expected] of [
            [1200, 1200, 0], [1200, 1800, 600], [0, 0, 0], [1200, 900, null],
            [-1, 1800, null], [1200, -1, null]
        ]) {
            supplyOcr(ctx, [stored], [total]);
            assert.equal(await ctx.processArtifacts(), expected);
        }
    });

    test(name + ' 收益命令保留另一项有效读数', async () => {
        for (const [stored, totals, balances, expected] of [
            [[1200, 1200], [1200, 900], [500, 550], { moraGain: 50 }],
            [[1200, 1200], [1200, 1500], [null, 550], { expGain: 300 }],
            [[1200, 1200], [1200, 1200], [500, 500], { expGain: 0, moraGain: 0 }],
            [[1200, 1200], [-1, 1500], [null, 550], null]
        ]) {
            const { ctx, run, writes } = loadScript(name);
            supplyOcr(ctx, stored, totals);
            ctx.mora = () => balances.shift();
            ctx.loadTargetItems = noop;
            if (name === group) {
                ctx.readOnlineRecord = ctx.switchPartyIfNeeded = ctx.runGroupPurchasing = ctx.handleOnlineRecordAndReonline = noop;
            } else {
                ctx.readRecord = () => run('record.records = []');
                ctx.readCDInfo = ctx.writeCDInfo = ctx.writeRecord = noop;
                ctx.runNormalPath = ctx.runActivatePath = ctx.runEndingAndExtraPath = noop;
            }
            await run('runMain()');
            if (expected === null) {
                assert.equal(writes.has('command.json'), false);
            } else {
                const { command, params } = JSON.parse(writes.get('command.json'));
                assert.equal(command, 'report-gain');
                const { reportId, gameAccount, ...gains } = params;
                assert.ok(reportId);
                assert.equal(gameAccount, '测试');
                assert.deepEqual(gains, expected);
            }
        }
    });
}

test('F2 实际进场顺序可不同于发车席位，重名、未识别或名单变化不能确定缺席者', async () => {
    const { ctx } = loadScript(group);
    const names = ['房主', '乙', '丙', '丁'];
    for (let i = 0; i < names.length; i++) {
        ctx.settings['p' + (i + 1) + 'Name'] = names[i];
        ctx.settings['p' + (i + 1) + 'UID'] = String(100000001 + i);
    }
    const observe = async (first, second = first) => {
        const observations = [first, second];
        ctx.captureGameRegion = () => {
            const rows = observations.shift();
            let slot = 0;
            return {
                findMulti: y => (rows[(y - 146) / 125 - 1] || []).map(text => ({ text })),
                Find: () => ({ isExist: () => slot++ < rows.length }),
                dispose: noop
            };
        };
        return JSON.parse(JSON.stringify(await ctx.collectHostEvidence()));
    };
    const rows = [['UID: 100000004'], ['乙']];
    assert.deepEqual(await observe(rows), { enteredUids: ['100000002', '100000004'], missingUids: ['100000003'] });
    assert.equal((await observe([['丁'], ['未知']])).missingUids, undefined);
    assert.equal((await observe(rows, [['乙']])).missingUids, undefined);
    assert.equal((await observe([])).missingUids, undefined);
    ctx.settings.p3Name = '乙';
    assert.equal((await observe(rows)).missingUids, undefined);
});

test('队员按目标 UID 入场后直接占位，期间无需再次打开 F2、核验名片或主动退队', async () => {
    const { ctx, run } = loadScript(group);
    ctx.settings.groupMode = '使用JSON配置文件';
    ctx.settings.runExtra = false;
    ctx.file.ReadTextSync = () => JSON.stringify({
        myPosition: '2',
        teamMembers: [
            { position: '1', uid: '100000001', username: '房主' },
            { position: '2', uid: '100000002', username: '队员' }
        ],
        onlineInfo: { gameName: '队员', rideIdentifier: '测试车次' }
    });
    const steps = [];
    const signs = [0, 2, 2, 0, 0];
    ctx.readOnlineRecord = ctx.switchPartyIfNeeded = ctx.loadTargetItems = noop;
    ctx.getPlayerSign = () => {
        assert.ok(signs.length, '队员不应反复申请入场或退队');
        return signs.shift();
    };
    ctx.keyPress = key => steps.push(key);
    ctx.inputText = uid => steps.push(uid);
    ctx.findAndClick = target => {
        if (target.endsWith('/requestEnter.png')) steps.push('申请加入');
        if (target.endsWith('/leaveTeam.png')) steps.push('主动退队');
        return true;
    };
    ctx.captureGameRegion = () => ({
        find: () => ({ isExist: () => false }),
        findMulti: () => assert.fail('入场成功后不应 OCR 核验房主名片'),
        dispose: noop
    });
    ctx.waitForMainUI = ctx.isMainUI = () => true;
    ctx.genshin.getPositionFromMap = () => ({ x: 14031, y: 440 });
    ctx.readFolder = folder => folder === 'targets' ? [] : [{ fullPath: folder + '/路线.json' }];
    ctx.runPath = file => steps.push(file);
    ctx.handleOnlineRecordAndReonline = crashed => {
        assert.equal(crashed, false);
        steps.push('成功收尾');
    };

    await run('runMain()');
    assert.deepEqual(steps, ['F2', '100000001', '申请加入', 'assets/ArtifactsPath/度假村/占位/路线.json', '成功收尾']);
});

test('房主按模板文件名相似度放行，最高分并列时优先白名单顺序', async () => {
    for (const [templates, lines, expected, expectedOcrCalls] of [
        [['甲.png'], ['乙乙'], '模板匹配允许 甲 加入', 0],
        [['甲.png', '长名队员X.png'], ['甲'], '模板匹配允许 甲 加入', 0],
        [['长名队员X.png'], ['甲'], '模板匹配允许 长名队员 加入', 0],
        [['甲.png', '乙乙.png'], ['乙乙'], '模板匹配允许 甲 加入', 0],
        [[], [' 乙乙 '], 'OCR识别允许 乙乙 加入', 1],
        [[], ['甲', '乙乙'], null, 5],
        [[], ['丙'], null, 5]
    ]) {
        const { ctx } = loadScript(group, { useAllTargetImages: true });
        let now = 0;
        let ocrCalls = 0;
        let clicks = 0;
        const allowed = [];
        ctx.Date = class extends Date {
            constructor() { super(now); }
            static now() { return now; }
        };
        ctx.sleep = ms => { now += ms; };
        ctx.notification.error = noop;
        ctx.getPlayerSign = () => 1;
        ctx.waitForMainUI = noop;
        ctx.readFolder = () => ['长名队员X.png', '乙乙.png', '甲.png'].map(fileName => ({ fileName, fullPath: 'targets/' + fileName }));
        ctx.log.info = message => {
            if (message.includes('允许')) allowed.push(message);
        };
        ctx.captureGameRegion = () => ({
            find: target => ({
                isExist: () => target.endsWith('/yUI.png') || target.endsWith('/allowEnter.png') ||
                    templates.includes(path.basename(target)),
                click() { clicks++; }
            }),
            findMulti: () => {
                ocrCalls++;
                return lines.map(text => ({ text }));
            },
            dispose: noop
        });
        await ctx.autoEnter({ enterMode: '等待他人进入', permissionMode: '白名单', timeout: 0.01,
            maxEnterCount: 3, nameToPermit1: '甲', nameToPermit2: '乙乙', nameToPermit3: '长名队员' });
        assert.deepEqual(allowed, expected ? [expected] : []);
        assert.equal(clicks, expected ? 1 : 0);
        assert.equal(ocrCalls, expectedOcrCalls);
    }
});

test('凌晨四点跨日、重复回执与只当队员偏好共同决定是否重新上线', async () => {
    const { ctx, run } = loadScript(group);
    const now = Date.parse('2026-11-18T20:00:01Z');
    ctx.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    };
    const calls = [];
    ctx.settings.groupMode = '使用JSON配置文件';
    ctx.settings.autoReonline = 1;
    ctx.settings.afterOneDragon = '收尾';
    ctx.generateReonlineCommand = info => calls.push(info.notHost ? '队员' : '可当房主');
    ctx.generateOneDragonCommand = name => calls.push(name);
    run("matchInfo = {myPosition: '2', onlineInfo: {rideIdentifier: 'R', notHost: true, memberOnly: false}}");
    run("onlineRecord.todayRecords = [{isCrash:false, isHost:true, endTime:'2026-11-18T19:59:59Z'}]");
    await ctx.handleOnlineRecordAndReonline(false);
    await ctx.handleOnlineRecordAndReonline(false);
    assert.deepEqual(calls, ['可当房主', '可当房主']);
    assert.equal(run('onlineRecord.todayRecords.length'), 1);
    run('matchInfo.onlineInfo.memberOnly = true');
    await ctx.handleOnlineRecordAndReonline(false);
    assert.equal(calls.at(-1), '收尾');
    run('delete matchInfo.onlineInfo.memberOnly');
    await ctx.handleOnlineRecordAndReonline(false);
    assert.equal(calls.at(-1), '收尾');
});

test('占位路线重跑失败或取消时，主流程传播原异常并停止等待和成功记账', async () => {
    for (const failure of [new Error('路线执行失败'), new Error('A task was canceled.')]) {
        const { ctx, run, writes } = loadScript(group);
        ctx.settings.runExtra = false;
        ctx.readOnlineRecord = ctx.switchPartyIfNeeded = ctx.loadTargetItems = noop;
        ctx.getPlayerSign = () => 2;
        ctx.readFolder = () => [{ fullPath: '占位路线.json' }];
        ctx.genshin.getPositionFromMap = () => ({ x: 2298, y: -824 });
        let runs = 0;
        ctx.runPath = async () => {
            if (++runs === 2) throw failure;
        };
        ctx.isMainUI = () => assert.fail('不应进入占位等待');
        ctx.handleOnlineRecordAndReonline = () => assert.fail('不应记录成功或再次上线');
        const logs = [];
        ctx.log.info = message => logs.push(message);
        await assert.rejects(run('runMain()'), error => error === failure);
        assert.equal(runs, 2);
        assert.equal(logs.some(message => message.includes('全部路线已完成')), false);
        assert.equal(writes.size, 0);
    }
});

test('队员在截止前已识别进场，最后一次等待跨过超时时间不会同时报炸车', async () => {
    const { ctx, run } = loadScript(group);
    let now = 0;
    ctx.Date = class extends Date {
        constructor() { super(now); }
        static now() { return now; }
    };
    ctx.sleep = ms => { now += ms; };
    ctx.readFolder = () => [];
    ctx.getPlayerSign = () => 2;
    ctx.notification.error = noop;
    assert.equal(await ctx.autoEnter({ enterMode: '进入他人世界', enteringUID: '100000001', timeout: 0.005 }), true);
    assert.equal(run('crashType'), null);
    assert.equal(run('skipRunning'), false);
});

test('房主复核界面不可用时保留无名单报告，主动取消任务则继续抛出异常', async () => {
    const { ctx } = loadScript(group, { p1UID: '100000001', p2UID: '100000002' });
    ctx.keyPress = () => { throw new Error('无法打开多人界面'); };
    assert.equal(await ctx.collectHostEvidence(), undefined);
    ctx.keyPress = noop;
    ctx.captureGameRegion = () => { throw new Error('A task was canceled.'); };
    await assert.rejects(ctx.collectHostEvidence(), /A task was canceled/);
});

test('JSON 车次不带报告时，等待、重新上线和收尾指令均绑定原车', async () => {
    for (const mode of ['正常', '占位超时', '收尾']) {
        const { ctx, run, writes } = loadScript(group, {
            groupMode: '使用JSON配置文件', waitingOneDragon: '等待', afterOneDragon: '收尾',
            autoReonline: mode === '收尾' ? 1 : 2
        });
        run("matchInfo = {myPosition:'2', onlineInfo:{gameName:'乙',uid:'100000002',targetRoom:'房',memberOnly:true,rideIdentifier:'车一'}}");
        await ctx.handleOnlineRecordAndReonline(mode === '占位超时', 'waitForPlayersArrive');
        await ctx.generateCommandFile();
        const cmd = JSON.parse(writes.get('command.json'));
        assert.equal(cmd.command, mode === '收尾' ? 'start-dragon' : 'online');
        assert.equal(cmd.params.rideIdentifier, '车一');
        if (mode !== '收尾') assert.equal(cmd['params*'].rideIdentifier, '车一');
    }
});

function timedEntry(settings = {}) {
    const app = loadScript(group, settings);
    const { ctx } = app;
    let now = 100000;
    ctx.Date = class extends Date {
        constructor() { super(now); }
        static now() { return now; }
    };
    ctx.sleep = ms => { now += ms; };
    ctx.readFolder = () => [];
    ctx.notification.error = ctx.inputText = noop;
    ctx.captureGameRegion = () => ({ find: () => ({ isExist: () => false }), dispose: noop });
    return app;
}

test('最后一次申请后的等待跨过截止时间，仅确认本人已是队员就应成功，0P 仍然超时', async () => {
    for (const sign of [2, 3, 4, 0, -1]) {
        const { ctx, run } = timedEntry();
        let requested = false;
        const keys = [];
        ctx.keyPress = key => keys.push(key);
        ctx.getPlayerSign = () => requested ? sign : 0;
        ctx.waitForMainUI = (_state, ms) => { requested = true; ctx.sleep(ms); return true; };
        const ok = await ctx.autoEnter({ enterMode: '进入他人世界', enteringUID: '100000001', timeout: 0.15 });
        assert.equal(requested, true);
        assert.equal(ok, sign > 1);
        assert.equal(run('crashType'), sign > 1 ? null : 'playerTimeoutEnterWorld');
        assert.deepEqual(keys, ['F2']);
    }
});

test('房主最后一次放行跨过静默期，只有完整 F2 名单能免去超时，残缺名单仍上报', async () => {
    for (const evidence of [
        { enteredUids: ['100000002', '100000003'], missingUids: [] },
        { enteredUids: ['100000002'], missingUids: ['100000003'] },
        { enteredUids: ['100000002', '100000003'] },
        { enteredUids: ['100000002'], missingUids: [] }, undefined
    ]) {
        const { ctx, run } = timedEntry({ p1UID: '100000001', p2UID: '100000002', p3UID: '100000003' });
        ctx.getPlayerSign = () => 1;
        ctx.captureGameRegion = () => ({ find: () => ({ isExist: () => true }), dispose: noop });
        ctx.waitForMainUI = () => ctx.sleep(1200);
        ctx.collectHostEvidence = () => evidence;
        ctx.findTotalNumber = () => assert.fail('静默期内不应依赖普通人数识别');
        const ok = await ctx.autoEnter({ enterMode: '等待他人进入', timeout: 0.03, maxEnterCount: 2 });
        const complete = evidence?.missingUids?.length === 0 && evidence.enteredUids.length === 2;
        assert.equal(ok, complete);
        assert.equal(run('skipRunning'), !complete);
        assert.equal(run('crashType'), complete ? null : 'waitForExpectedPlayers');
    }
});

test('主流程开始占位时才识别到队员编号，也不把已进场队员报成炸车', async () => {
    const { ctx, run } = timedEntry();
    run("skipRunning = true; crashType = 'playerTimeoutEnterWorld'");
    const signs = [2, 0, 0];
    ctx.getPlayerSign = () => signs.shift();
    ctx.isMainUI = () => true;
    ctx.readFolder = folder => [{ fullPath: folder + '/路线.json' }];
    ctx.genshin.getPositionFromMap = () => ({ x: 14031, y: 440 });
    let joined;
    ctx.runPath = file => { joined = file; };
    await ctx.runGroupPurchasing(false);
    assert.match(joined, /度假村.*占位/);
    assert.equal(run('skipRunning'), false);
    assert.equal(run('crashType'), null);
});

function placeholderScript(options = {}, position = '2') {
    const app = timedEntry({ groupMode:'使用JSON配置文件', runExtra:false, placeholderEndOneDragon:' 自定收尾 ', ...options });
    const { ctx } = app;
    const commands = [], steps = [];
    const roster = ['房主','乙','丙','丁'].map((username, i) => ({ username, uid:String(100000001+i), position:String(i+1) }));
    const match = { myPosition:position, teamMembers:roster, placeholderChannel:'联机通道',
        onlineInfo:{ gameName:roster[position-1].username, uid:roster[position-1].uid, rideIdentifier:'测试车次' } };
    const info = fs.readFileSync(path.join(__dirname,'..','js',group,'assets','info.json'),'utf8');
    const state = { text:'{}', consume:true };
    ctx.file.ReadTextSync = name => name === 'command.json' ? state.text : name === 'assets/info.json' ? info : JSON.stringify(match);
    ctx.file.writeText = (file, value) => {
        assert.equal(file, 'command.json');
        state.text = value;
        const command = JSON.parse(value);
        commands.push(command);
        steps.push(command.command);
        if (state.consume) state.text = '{}';
        return true;
    };
    ctx.readOnlineRecord = () => steps.push('读记录');
    ctx.switchPartyIfNeeded = ctx.loadTargetItems = noop;
    ctx.genshin.tpToStatueOfTheSeven = () => steps.push('传送');
    ctx.genshin.getPositionFromMap = () => ({ x:5319, y:-2330 });
    ctx.readFolder = folder => folder === 'targets' ? [] : [{ fullPath:folder+'/路线.json' }];
    ctx.runPath = file => steps.push(file);
    const finish = ctx.handleOnlineRecordAndReonline;
    ctx.handleOnlineRecordAndReonline = () => steps.push('正常收尾');
    ctx.isMainUI = ctx.waitForMainUI = () => true;
    ctx.keyPress = key => steps.push(key);
    return { ...app, match, commands, steps, state, finish };
}

function withProgress(options = {}, position = '2') {
    const app = placeholderScript({placeholderEndOneDragon: '', ...options}, position);
    const { match, ctx } = app;
    match.progressChannel = '本车进度通道';
    const snapshots = [];
    const write = ctx.file.writeText;
    ctx.file.writeText = (file, data) => {
        if (file !== 'ride-progress.json') return write(file, data);
        snapshots.push(JSON.parse(data));
        return true;
    };
    return { ...app, snapshots, stages: () => snapshots.at(-1).steps.map(step => step.stage) };
}

test('团购进度与控制文件互不覆盖，匹配二号席实际三号位，首写失败后补全节点', async () => {
    for (const arrived of [true,false]) {
        const {ctx, run, commands, snapshots, stages} = withProgress();
        const signs = [3,3,0,0];
        ctx.getPlayerSign = () => signs.shift() ?? 0;
        if (!arrived) ctx.genshin.getPositionFromMap = () => null;
        const write = ctx.file.writeText;
        let first = true;
        ctx.file.writeText = (file, data) => {
            if (file === 'ride-progress.json' && first) { first = false; return false; }
            return write(file, data);
        };
        await run('runMain()');
        assert.deepEqual(stages(),['started','joining','entered',arrived?'arrived':'arrivalUnknown','left','finished']);
        const final = snapshots.at(-1);
        assert.equal(final.uid,'100000002');
        assert.equal(final.rideIdentifier,'测试车次');
        assert.equal(final.channel,'本车进度通道');
        assert.equal(final.steps[2].player,3);
        assert.equal(final.steps[3].player,3);
        assert.deepEqual(commands.map(c=>c.command),['placeholder-declare']);
        assert.ok(final.steps.every(step=>Number.isSafeInteger(step.at)));
    }
});

test('收尾只交接一次，按实际写入结果记录唯一末态，取消时不报正常', async () => {
    for (const mode of ['无命令','成功','写入失败','写入抛错','写入取消','末态取消','传送异常','传送取消']) {
        const {ctx, run, stages, finish} = withProgress({afterOneDragon:mode==='无命令'?'':'指定收尾',autoReonline:0});
        ctx.handleOnlineRecordAndReonline = finish;
        ctx.writeOnlineRecord = noop;
        const signs = [3,3,0,0];
        ctx.getPlayerSign = () => signs.shift() ?? 0;
        let transfers = 0, attempts = 0;
        ctx.genshin.tpToStatueOfTheSeven = () => {
            if (++transfers === 2 && mode.startsWith('传送')) throw Error(mode==='传送取消'?'A task was canceled.':'传送失败');
        };
        const write = ctx.file.writeText;
        ctx.file.writeText = (file, data) => {
            const value = JSON.parse(data);
            if (file==='command.json' && value.command==='start-dragon') {
                attempts++;
                if (mode==='写入失败') return false;
                if (mode==='写入抛错') throw Error('无法写入');
                if (mode==='写入取消') throw Error('A task was canceled.');
            }
            if (file==='ride-progress.json' && mode==='末态取消' && value.steps.at(-1).stage==='finished') {
                throw Error('A task was canceled.');
            }
            return write(file, data);
        };
        if (mode.endsWith('取消')) await assert.rejects(run('runMain()'), /A task was canceled/);
        else await run('runMain()');
        const expected = mode.endsWith('取消') ? [] : [mode.startsWith('写入') ? 'interrupted' : 'finished'];
        const terminal = stage => ['finished','stopped','interrupted'].includes(stage);
        assert.deepEqual(stages().filter(terminal),expected,mode);
        assert.deepEqual(Array.from(run('rideProgress.steps'), s=>s.stage).filter(terminal),expected,mode);
        assert.equal(attempts,mode==='无命令' || mode==='传送取消' ? 0 : 1,mode);
    }
});

test('队员超时后识别到自己实际已进场，保留超时和恢复两个节点，不报炸车',async()=>{
    const {ctx, run, commands, stages} = withProgress();
    const signs=[0,0,3,0,0];
    ctx.getPlayerSign=()=>signs.shift() ?? 0;
    ctx.waitForMainUI=()=>{ctx.sleep(600001);return true;};
    await run('runMain()');
    assert.deepEqual(stages(),['started','joining','requested','joinTimeout','lateEntered','arrived','left','finished']);
    assert.equal(run('crashType'),null);
    assert.ok(commands.every(c=>c.command!=='report-crash'));
});

test('队伍编号失配的中断可追溯，控制指令和脚本取消不会被伪造成正常结束',async()=>{
    const {ctx, run, commands, stages}=withProgress();
    const signs=[3,0,0,0];
    ctx.getPlayerSign=()=>signs.shift() ?? 0;
    await assert.rejects(run('runMain()'),/不记录占位成功/);
    assert.deepEqual(stages(),['started','joining','entered','playerMismatch','interrupted']);
    assert.deepEqual(commands.map(c=>c.command),['placeholder-declare']);
});

test('房主等待入场与到位超时分别留证，原先不触发炸车收证的到位超时仍不触发',async()=>{
    const {ctx,run,stages,commands}=withProgress({},'1');
    ctx.getPlayerSign=()=>1;
    ctx.captureGameRegion=()=>({find:()=>({isExist:()=>true}),dispose:noop});
    ctx.findTotalNumber=()=>2;
    ctx.waitForMainUI=()=>ctx.sleep(601000);
    ctx.collectHostEvidence=()=>({enteredUids:['100000002'],missingUids:['100000003','100000004']});
    ctx.processArtifacts=ctx.mora=()=>0;
    ctx.runGroupPurchasing=noop;
    await run('runMain()');
    assert.ok(stages().includes('waiting'));
    assert.ok(stages().includes('waitTimeout'));
    assert.equal(stages().at(-1),'stopped');
    assert.equal(run('crashType'),'waitForExpectedPlayers');
    assert.deepEqual(commands.map(c=>c.command),['placeholder-declare']);
    run("skipRunning=false;crashType=null");
    ctx.getPlayerSign=()=>1;
    ctx.findTotalNumber=()=>4;
    ctx.captureGameRegion=()=>({find:()=>({isExist:()=>false}),dispose:noop});
    ctx.genshin.moveMapTo=ctx.genshin.setBigMapZoomLevel=noop;
    const host=withProgress({},'1');
    host.run("rideProgress={steps:[]}");
    Object.assign(host.ctx,{getPlayerSign:ctx.getPlayerSign,findTotalNumber:ctx.findTotalNumber,
        captureGameRegion:ctx.captureGameRegion,genshin:ctx.genshin});
    await host.ctx.runGroupPurchasing(false);
    assert.ok(host.stages().includes('readyTimeout'));
    assert.equal(host.run('crashType'),'waitForPlayersArrive');
    await host.ctx.generateReonlineCommand(host.match.onlineInfo,true,'waitForPlayersArrive',true);
    assert.equal(host.run('commands.length'),0);
});

test('团购启动先声明本次选项，留空明确关闭，手动模式和旧版发车不写声明', async () => {
    for (const mode of ['留空','手动','旧版','启用','未消费的旧报告']) {
        const { ctx, match, state, commands, run } = placeholderScript();
        if (mode === '留空') ctx.settings.placeholderEndOneDragon = '  ';
        if (mode === '手动') ctx.settings.groupMode = '手动进入后运行';
        if (mode === '旧版') delete match.placeholderChannel;
        if (mode === '未消费的旧报告') state.text = JSON.stringify({'mojiang-command':true,command:'report-gain'});
        await ctx.declarePlaceholder();
        assert.equal(!!run('placeholder'),mode === '启用');
        if (mode === '启用' || mode === '留空') {
            assert.deepEqual(commands,[{ 'mojiang-command':true,command:'placeholder-declare',params:{
                channel:'联机通道',uid:'100000002',rideIdentifier:'测试车次',host:false,
                enabled:mode === '启用',dragonName:mode === '启用'?'自定收尾':'' } }]);
        } else assert.deepEqual(commands,[]);
        if (mode === '未消费的旧报告') assert.equal(JSON.parse(state.text).command,'report-gain');
    }
});

for (const key of [null,'F1','F2']) {
    test('匹配2号实际3P，到位后等待客户端关闭，绝不自行收尾，节能按键=' + key, async () => {
        const { ctx, run, steps, commands } = placeholderScript({energySavingPlaceholder:!!key,energySavingKey:key});
        const signs = [3,-1,3];
        ctx.getPlayerSign = () => signs.shift();
        const sleep = ctx.sleep;
        let idle = 0;
        ctx.sleep = ms => {
            sleep(ms);
            if (commands.length === 2 && ms === 1000 && ++idle === 5) throw Error('A task was canceled.');
        };
        await assert.rejects(run('runMain()'),/A task was canceled/);
        assert.equal(idle,5);
        assert.deepEqual(steps,['placeholder-declare','读记录','传送','assets/ArtifactsPath/智障厅/占位/路线.json',
            ...(key?[key]:[]),'placeholder-ready']);
        assert.equal(commands[1].params.player,3);
        assert.equal(commands[1].params.uid,'100000002');
        assert.equal(commands[1].params.dragonName,undefined);
        assert.equal(run('crashType'),null);
    });
}

test('最后一次申请跨过截止，入场后反复读不到同一 P 位，不记成功、不报炸车、不接管',async () => {
    for (const sign of [0, -1, 1, 4]) {
        const { ctx, run, steps, commands } = placeholderScript();
        let count = 0;
        ctx.getPlayerSign = () => [0,3][count++] ?? sign;
        const sleep = ctx.sleep;
        ctx.waitForMainUI = () => { sleep(600001); return true; };
        await assert.rejects(run('runMain()'),/不记录占位成功/);
        assert.equal(count,5);
        assert.deepEqual(commands.map(c=>c.command),['placeholder-declare']);
        assert.equal(steps.includes('正常收尾'),false);
        assert.equal(run('crashType'),null);
    }
});

test('不能确认到位时不交接，神像重跑后再次核对坐标，原脚本继续等待',async () => {
    for (const mode of ['空路线','无法定位','仍在神像','偏离目标','重跑到位']) {
        const { ctx, commands, steps } = placeholderScript();
        let reads = 0, signs = 0;
        ctx.getPlayerSign = () => ++signs === 1 ? 3 : 0;
        if (mode === '空路线') ctx.readFolder = () => [];
        ctx.genshin.getPositionFromMap = () => {
            reads++;
            if (mode === '无法定位') throw Error('未识别');
            if (mode === '偏离目标') return {x:5400,y:-2330};
            if (mode === '重跑到位' && reads === 2) return {x:5319,y:-2330};
            return {x:2298,y:-824};
        };
        await ctx.declarePlaceholder();
        await ctx.runGroupPurchasing(false);
        assert.equal(commands.length,mode === '重跑到位'?2:1);
        if (['仍在神像','重跑到位'].includes(mode)) {
            assert.equal(reads,2);
            assert.equal(steps.filter(s=>s.endsWith('路线.json')).length,2);
        }
        assert.ok(signs >= 3);
    }
});

test('交接文件迟迟未读，前60秒保持静止，原90分钟从到位起算',async () => {
    const { ctx, commands, state, run } = placeholderScript();
    await ctx.declarePlaceholder();
    state.consume = false;
    ctx.getPlayerSign = () => 3;
    let firstCheck, end;
    ctx.isMainUI = () => { firstCheck ??= run('Date.now()'); return false; };
    ctx.waitForMainUI = () => { ctx.sleep(1000); return false; };
    ctx.leaveCurrentWorld = () => { end = run('Date.now()'); };
    await ctx.runGroupPurchasing(false);
    assert.equal(firstCheck - commands[1].params.startedAt,60000);
    assert.equal(end - commands[1].params.startedAt,5400000);
});

test('逐个点击当前2P，按原始2、3、4P累计释放，清场再发全部通知', async () => {
    for (const count of [2,3,4]) {
        const {ctx,commands,steps} = placeholderScript({preKick:true},'1');
        await ctx.declarePlaceholder();
        assert.equal(commands[0].params.enabled,false);
        assert.equal(commands[0].params.host,true);
        for (let p=1;p<=count;p++) ctx.settings['p'+p+'UID']=String(100000000+p);
        let players = count, pendingKick = false;
        ctx.getPlayerSign = () => players === 1 ? 0 : 1;
        ctx.findTotalNumber = () => players;
        ctx.genshin.moveMapTo = ctx.genshin.setBigMapZoomLevel = noop;
        ctx.captureGameRegion = () => {
            let index = 1;
            return {
                find:()=>({x:950,y:530,isExist:()=>true}),
                Find:()=>({isExist:()=> ++index<=players}),
                dispose:noop
            };
        };
        ctx.findAndClick = target => {
            if (target.endsWith('kickButton.png')) { pendingKick = true; steps.push('点击2P'); }
            if (target.endsWith('confirmKick.png') && pendingKick) { players--; pendingKick = false; }
            return true;
        };
        await ctx.runGroupPurchasing(false);
        const expected = [];
        for(let p=2;p<=count;p++) expected.push({released:Array.from({length:p-1},(_,i)=>i+2),all:false});
        expected.push({released:expected.at(-1).released,all:true});
        assert.deepEqual(commands.slice(1).map(({params:{released,all}})=>({released,all})),expected);
        assert.equal(steps.filter(s=>s==='点击2P').length,count-1);
        assert.ok(commands.slice(1).every(c=>c.command === 'placeholder-release' && c.params.abnormal === false));
    }
});

test('踢出后未减员、模板错误、最后一人仍在联机均不得提前通知，任务取消正常传播', async () => {
    const {ctx} = placeholderScript({},'1');
    ctx.captureGameRegion = () => ({Find:()=>({isExist:()=>true}),dispose:noop});
    assert.equal(await ctx.confirmPlaceholderKick(4),false);
    ctx.captureGameRegion = () => { throw Error('模板错误'); };
    assert.equal(await ctx.confirmPlaceholderKick(3),false);
    ctx.getPlayerSign = () => 1;
    assert.equal(await ctx.confirmPlaceholderKick(2),false);
    ctx.captureGameRegion = () => { throw Error('A task was canceled.'); };
    await assert.rejects(ctx.confirmPlaceholderKick(4),/A task was canceled/);
});

test('房主声明已写入而客户端迟读，6秒后仍可通知；缺失目标坐标则队员保留原等待',async()=>{
    const host=placeholderScript({},'1');
    host.state.consume=false;
    await host.ctx.declarePlaceholder();
    host.ctx.sleep(6500);
    host.state.text='{}';
    host.state.consume=true;
    await host.ctx.reportPlaceholderRelease(2);
    assert.deepEqual(host.commands.map(c=>c.command),['placeholder-declare','placeholder-release']);
    const guest=placeholderScript();
    const read=guest.ctx.file.ReadTextSync;
    guest.ctx.file.ReadTextSync=file=>file==='assets/info.json'?'[{"name":"智障厅"}]':read(file);
    let calls=0;
    guest.ctx.getPlayerSign=()=>++calls===1?3:0;
    await guest.ctx.declarePlaceholder();
    await guest.ctx.runGroupPurchasing(false);
    assert.equal(guest.commands.length,1);
    assert.ok(calls>=3);
});

test('房主暂时离线时保留本车累计清场通知，有收尾指令时与收益和联机后一起写入', async () => {
    for (const actions of [false, true]) {
        const { ctx, state, run } = placeholderScript({}, '1');
        await ctx.declarePlaceholder();
        state.consume = false;
        for (const player of [2, 3, 0]) await ctx.reportPlaceholderRelease(player);
        if (actions) run("commands.push({command:'report-gain',params:{gameAccount:'房主',expGain:100}}, " +
            "{command:'start-dragon',params:{dragonName:'联机后'}})");
        await ctx.generateCommandFile();
        const pending = JSON.parse(state.text);
        assert.equal(pending.command, actions ? 'report-gain' : 'placeholder-release');
        const release = actions ? pending.placeholderRelease : pending.params;
        assert.deepEqual(release.released, [2, 3]);
        assert.equal(release.all, true);
        assert.equal(release.uid, '100000001');
        assert.equal(release.channel, '联机通道');
        assert.equal(release.rideIdentifier, '测试车次');
        if (actions) {
            assert.equal(pending.params.expGain, 100);
            assert.equal(pending['command*'], 'start-dragon');
            assert.equal(pending['params*'].dragonName, '联机后');
        }
    }
});

test('房主的累积离场通知不覆盖其他车次、其他通道、其他 UID 或混合报告', async () => {
    for (const change of [{ channel:'旧通道' }, { uid:'123456789' }, { rideIdentifier:'旧车' }, null]) {
        const { ctx, state } = placeholderScript({}, '1');
        await ctx.declarePlaceholder();
        state.consume = false;
        await ctx.reportPlaceholderRelease(2);
        const prior = JSON.parse(state.text);
        if (change) Object.assign(prior.params, change);
        else Object.assign(prior, { 'command*':'report-gain', 'params*':{ gameAccount:'房主', expGain:1 } });
        state.text = JSON.stringify(prior);
        await ctx.reportPlaceholderRelease(3);
        assert.deepEqual(JSON.parse(state.text), prior);
    }
});

test('踢人画面延迟时先复核上次减员，持续失败或未点到确认时只通知最终清场', async () => {
    for (const mode of ['画面延迟', '始终未确认', '点击未确认']) {
        const { ctx, commands } = placeholderScript({ preKick:true }, '1');
        await ctx.declarePlaceholder();
        for (let p=1;p<=4;p++) ctx.settings['p'+p+'UID']=String(100000000+p);
        let players=4, frames=0, clicks=0, next='';
        ctx.getPlayerSign=()=>players===1 ? 0 : 1;
        ctx.findTotalNumber=()=>players;
        ctx.genshin.moveMapTo=ctx.genshin.setBigMapZoomLevel=noop;
        ctx.captureGameRegion=()=>{
            let index=1;
            const count=players===3 && (mode==='始终未确认'||frames++<6) ? 4 : players;
            return {find:()=>({x:950,y:530,isExist:()=>true}), Find:()=>({isExist:()=>++index<=count}), dispose:noop};
        };
        ctx.findAndClick=target=>{
            if (target.endsWith('kickButton.png')) { clicks++; next='single'; }
            if (target.endsWith('kickAll.png')) next='all';
            if (target.endsWith('confirmKick.png')) {
                const kind=next;
                next='';
                if (kind==='all') players=1;
                if (kind==='single') {
                    players--;
                    if (mode==='点击未确认') return false;
                }
            }
            return true;
        };
        await ctx.runGroupPurchasing(false);
        const receipts=commands.slice(1).map(c=>c.params);
        assert.equal(receipts.at(-1).all,true);
        assert.equal(clicks,mode==='画面延迟'?3:1);
        assert.deepEqual(receipts.filter(r=>!r.all).map(r=>r.released),
            mode==='画面延迟' ? [[2],[2,3],[2,3,4]] : []);
    }
});

for (const name of [group, solo, 'AutoMojang', 'AutoMojangMulti', 'AutoMojangMulti 时段外']) {
    test(name + ' 指令写入返回 false 和抛错均不能报成功', async () => {
        for (const outcome of [false, '异常', true]) {
            const info = [], errors = [], attempts = [];
            const log = { info: msg => info.push(msg), error: msg => errors.push(msg), warn: noop };
            const write = (file, text) => {
                attempts.push([file, JSON.parse(text).command]);
                if (outcome === '异常') throw new Error('模拟写入失败');
                return outcome;
            };
            if (name === group || name === solo) {
                const { ctx, run } = loadScript(name, { onlyActivate: true });
                ctx.log = log;
                ctx.file.writeText = async (...args) => write(...args);
                if (name === group) run("commands.push({command:'report-crash',params:{}})");
                else run("state.runningEndingAndExtraRoute = '收尾额外A'");
                await ctx.generateCommandFile();
            } else {
                const script = fs.readFileSync(path.join(__dirname, '..', 'js', name.split(' ')[0], 'main.js'), 'utf8');
                await vm.runInNewContext(script, {
                    settings: { gameName:'甲', uid:'100000001', room1:'测试', allowedHours:name.includes('时段外') ? '8-11' : '',
                        offHourDragonName:'时段外', param1:'甲', param2:'100000001', param3:'测试' },
                    Date: class extends Date { constructor() { super(2026,11,25,17); } },
                    log, file: { WriteTextSync: write }
                });
            }
            const command = name === group ? 'report-crash' : name.includes('时段外') ? 'start-dragon' : 'online';
            assert.deepEqual(attempts, [['command.json', command]]);
            assert.equal(info.some(msg => msg.includes('成功生成命令文件')), outcome === true);
            assert.equal(errors.length, outcome === true ? 0 : 1);
            if (errors.length) assert.match(errors[0], /失败/);
        }
    });
}

test('记录文件写入失败有错误提示，炸车报告仍可独立生成', async () => {
    const failures = [], successes = [];
    const log = { warn: noop, error: msg => failures.push(msg), info: msg => successes.push(msg) };
    const g = loadScript(group, { groupMode:'使用JSON配置文件' });
    g.ctx.log = log;
    const write = g.ctx.file.writeText;
    g.ctx.file.writeText = async (file, text) => file === 'command.json' ? write(file, text) : false;
    g.run("matchInfo = {myPosition:'2',onlineInfo:{gameName:'甲',uid:'100000001',rideIdentifier:'车一'}}");
    await g.ctx.handleOnlineRecordAndReonline(true, 'playerTimeoutEnterWorld');
    await g.ctx.generateCommandFile();
    assert.equal(JSON.parse(g.writes.get('command.json')).command, 'report-crash');
    const a = loadScript(solo);
    a.ctx.log = log;
    a.ctx.file.writeText = async () => false;
    a.run('record.records = []; record.lastActivateTime = new Date()');
    await a.ctx.writeRecord('甲');
    await a.ctx.writeCDInfo('甲');
    assert.equal(failures.length, 3);
    assert.equal(successes.some(msg => /成功写入运行记录|记录已写入/.test(msg)), false);
});

test('同名账号按 UID 单独计数与去重，保留其他 UID 和无 UID 的历史', async () => {
    const {ctx, run, writes} = loadScript(group, {
        groupMode:'使用JSON配置文件', afterOneDragon:'收尾', autoReonline:2
    });
    const calls = [];
    const endTime = new Date().toISOString();
    const others = ['100000002', undefined].map(uid => ({
        onlineInfo:{ gameName:'同名', uid, rideIdentifier:'车一' }, endTime, isHost:true, isCrash:false
    }));
    writes.set('records/同名.json', JSON.stringify({lastRunTime:endTime,todayRecords:others.slice(0,1)}));
    ctx.generateReonlineCommand = info => calls.push(info.notHost ? '队员' : '可当房主');
    ctx.generateOneDragonCommand = name => calls.push(name);
    run("matchInfo = {myPosition:'2',onlineInfo:{gameName:'同名',uid:'100000001',rideIdentifier:'车一',memberOnly:false}}");
    await ctx.readOnlineRecord();
    writes.set('records/同名.json', JSON.stringify({lastRunTime:endTime,todayRecords:others}));
    await ctx.handleOnlineRecordAndReonline(false);
    run('matchInfo.onlineInfo.uid = 100000001; matchInfo.onlineInfo.memberOnly = true');
    await ctx.handleOnlineRecordAndReonline(false);
    run("matchInfo.onlineInfo.memberOnly = false; matchInfo.myPosition = '1'; matchInfo.onlineInfo.rideIdentifier = '车二'");
    await ctx.handleOnlineRecordAndReonline(false);
    assert.deepEqual(calls, ['可当房主', '队员', '收尾']);
    const saved = JSON.parse(writes.get('records/同名.json')).todayRecords;
    assert.equal(saved.length,4);
    assert.deepEqual(saved.slice(0,2), JSON.parse(JSON.stringify(others)));
    assert.deepEqual(saved.slice(2).map(r=>r.onlineInfo.rideIdentifier), ['车一','车二']);
});

test('自动莫酱关闭进程的参数说明只列出桌面支持的目标', () => {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname,'../js/AutoMojang/settings.json'),'utf8'));
    const label = config.find(entry => entry.name === 'param1').label;
    assert.match(label,/BGI\/原神/);
    assert.doesNotMatch(label,/mojang/i);
});

test('同名历史读取失败时不覆盖原件，写入前读回成功则保留其他 UID', async () => {
    for (const bad of ['', '{', '{}', '恢复']) {
        const {ctx,run,writes} = loadScript(group, {groupMode:'使用JSON配置文件'});
        run("matchInfo={myPosition:'2',onlineInfo:{gameName:'同名',uid:'100000001',rideIdentifier:'车一'}}");
        const file = 'records/同名.json';
        const original = JSON.stringify({todayRecords:[{
            onlineInfo:{uid:'100000002'}, isCrash:false, isHost:true, endTime:new Date().toISOString()
        }]});
        writes.set(file,original);
        ctx.file.readText = () => '';
        await ctx.readOnlineRecord();
        ctx.file.readText = () => bad === '恢复' ? original : bad;
        await ctx.handleOnlineRecordAndReonline(true,'playerTimeoutEnterWorld');
        await ctx.generateCommandFile();
        assert.equal(JSON.parse(writes.get('command.json')).command,'report-crash');
        if (bad === '恢复') assert.equal(JSON.parse(writes.get(file)).todayRecords.length,2);
        else assert.equal(writes.get(file),original);
    }
});

test('旧版没有 IsFile 时允许首写但不能覆盖读空的同名文件', async () => {
    for (const existing of [null,'records\\ABC.json','records/abc.json']) {
        const {ctx, run, writes} = loadScript(group, {groupMode:'使用JSON配置文件'});
        run("matchInfo={myPosition:'2',onlineInfo:{gameName:'abc',uid:'100000001',rideIdentifier:'车一'}}");
        delete ctx.file.IsFile;
        ctx.file.ReadPathSync = () => existing ? [existing] : [];
        await ctx.writeOnlineRecord(false);
        assert.equal(writes.has('records/abc.json'),!existing);
    }
});

// 运行随包发布的至冬路线、激活登记和窗口逻辑。游戏调用与文件写入保留在内存中。
function bulkWinter(settings = {}, options = {}) {
    const {ctx, run, writes} = loadScript(solo, { snezhnayaActivate:true, ...settings });
    const root = path.join(__dirname, '..', 'js', solo);
    const winter = 'assets/ArtifactsPath/额外/至冬额外/';
    const routes = [], logs = [], timers = new Set(), frames = [], windows = [];
    let uidReads = 0, now = Date.now(), captures = 0, disposed = 0;
    ctx.Date = class extends Date { static now() { return now; } };
    ctx.log.debug = noop;
    ctx.log.info = ctx.log.warn = ctx.log.error = msg => logs.push(msg);
    ctx.RealtimeTimer = class { constructor(name) { this.name = name; } };
    ctx.dispatcher = {AddTrigger:t=>timers.add(t.name), clearAllTriggers:()=>timers.clear()};
    ctx.file.IsFolder = p => p === winter+'激活' || p === winter+'执行';
    ctx.file.ReadPathSync = folder => ctx.file.IsFolder(folder)
        ? fs.readdirSync(path.join(root,folder)).map(n=>path.win32.join(folder,n)) : [];
    ctx.file.readText = p => {
        const raw = fs.readFileSync(path.join(root,p.replaceAll('\\','/')),'utf8');
        if (!options.broken) return raw;
        const data = JSON.parse(raw);
        data.positions.pop();
        return JSON.stringify(data);
    };
    ctx.file.ReadTextSync = name => writes.get(name) ?? options.previous ?? '{}';
    ctx.file.WriteTextSync = (name, text) => {
        if (options.writeError) return false;
        writes.set(name,text);
        return true;
    };
    ctx.genshin.uid = () => ++uidReads === 1 ? 100000001 : (options.afterUid ?? 100000001);
    ctx.genshin.getPositionFromMap = () => ({x:3056.6426, y:9416.5742});
    ctx.switchPartyIfNeeded = ctx.recognizeAndInteract = noop;
    ctx.readRecord = () => run("record = { records:[], lastActivateTime:new Date(0), lastRunEndingRoute:'收尾额外B' }; state.aimActivateTime = new Date(0)");
    ctx.processArtifacts = ctx.mora = () => 0;
    ctx.pathingScript = { runFile: async file => {
        now += 10_000;
        routes.push({file, picking:run('state.activatePickUp'), trigger:timers.has('AutoPick'), stage:run('routeProgress?.stage')});
        if (options.error) throw Error(options.error);
        return Object.hasOwn(options,'result') ? options.result : {success:true};
    }};
    if (options.panel) {
        ctx.captureGameRegion = () => {
            captures++;
            return {find:()=>({isExist:()=>options.panel !== '菜单'}),dispose:()=>disposed++};
        };
        ctx.htmlMask = {
            show: (file,id) => { windows.push([file,id]); return id; },
            setClickThrough: (id,pass) => windows.push([id,pass]),
            exists: () => true,
            send: (id,url,data) => frames.push({id,url,...JSON.parse(data)}),
            close: id => windows.push(['close',id])
        };
    }
    run("state.aimActivateTime = new Date(0); state.runningRoute = 'A'; state.activatePickUp = false; record.records = []");
    return {ctx,run,writes,routes,logs,timers,windows,frames,uidReads:()=>uidReads,images:()=>[captures,disposed]};
}

test('批发 2.7.1 复用原两项配置，激活单独开启时只跑一次，单人拾取优先且不登记',async()=>{
    const root = path.join(__dirname,'..','js',solo);
    const manifest = JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8'));
    const settings = JSON.parse(fs.readFileSync(path.join(root,manifest.settings_ui),'utf8'));
    assert.equal(manifest.version,'2.7.1');
    assert.ok(manifest.saved_files.includes('jar-activation.json'));
    assert.equal(settings.some(it=>it.name==='activateJar'),false);
    for (const key of ['snezhnayaActivate','snezhnayaExecute']) assert.equal(settings.find(it=>it.name===key).default,false);
    for (const pickup_Mode of ['模板匹配拾取','bgi原版拾取']) {
        for (const [activate,pickup] of [[true,false],[true,true],[false,true],[false,false]]) {
            const a = bulkWinter({snezhnayaActivate:activate, snezhnayaExecute:pickup, pickup_Mode});
            await a.run('runMain()');
            const count = activate || pickup ? 1 : 0;
            assert.equal(a.routes.length,count + (pickup ? 4 : 0));
            if (count) assert.deepEqual([a.routes[0].picking,a.routes[0].trigger,a.routes[0].stage],[false,false,'激活']);
            for (const r of a.routes.slice(1)) assert.deepEqual([r.picking,r.trigger,r.stage],[true,pickup_Mode==='bgi原版拾取','额外']);
            assert.deepEqual([...a.timers],['AutoSkip']);
            assert.equal(a.writes.has('jar-activation.json'),activate && !pickup);
            assert.equal(a.uidReads(),activate && !pickup ? 2 : 0);
            assert.equal(JSON.parse(a.writes.get('command.json')).command,'report-gain');
            if (activate && !pickup) {
                const r = JSON.parse(a.writes.get('jar-activation.json'));
                assert.deepEqual([r.source,r.action,r.uid,r.route,r.success,r.end-r.start],['bulk','activate','100000001','winter-1',true,10000]);
                assert.equal(r.requestId,'bulk-100000001-'+r.start);
                await a.ctx.runActivatePath();
                assert.equal(a.routes.length,1);
            }
        }
    }
});

test('批发急速、收尾 B 和已跳过的路线不补登记，联机收尾仍保留原上线与收益',async()=>{
    for (const [settings,setup] of [[{fastMode:true},''],[{},'state.aimActivateTime = new Date(Date.now()+600000)']]) {
        const a = bulkWinter(settings);
        if (setup) a.run(setup);
        await a.ctx.runActivatePath();
        assert.equal(a.routes.length,0);
        assert.equal(a.writes.has('jar-activation.json'),false);
    }
    for (const pickup of [false,true]) {
        const a = bulkWinter({onlyActivate:true,snezhnayaExecute:pickup},{result:{Success:true}});
        await a.run('runMain()');
        const cmd = JSON.parse(a.writes.get('command.json'));
        assert.equal(cmd.command,'online');
        assert.equal(cmd['command*'],'report-gain');
        assert.ok(cmd['params*'].reportId);
        assert.equal(a.routes.length,1);
        assert.equal(a.writes.has('jar-activation.json'),!pickup);
    }
});

test('批发取消、换号、老版终点校验、失败、缺点位或未签收均不得写出激活成功',async()=>{
    for (const option of [
        {result:undefined},{result:{success:false}},{result:{Success:false,Message:'地图追踪被手动取消'}},
        {error:'A task was canceled.'},{afterUid:100000002},{broken:true},{previous:''},
        {previous:'{"requestId":"old"}'},{writeError:true}
    ]) {
        const a = bulkWinter({},option);
        await a.ctx.runActivatePath();
        assert.equal(a.routes.length,1);
        assert.equal(a.writes.has('jar-activation.json'),false);
        assert.equal(a.logs.some(msg=>msg.includes('等待客户端登记')),false);
        assert.equal(a.run('routeProgress'),null);
        if (option.error || option.result?.Message) assert.equal(a.run('state.cancel'),true);
    }
});

test('批发进度窗按当前路线显示，菜单隐藏，收尾、取消或异常后关窗并释放图像',async()=>{
    const root = path.join(__dirname,'..','js',solo);
    assert.ok(fs.statSync(path.join(root,'assets/MainUI.png')).size);
    const page = fs.readFileSync(path.join(root,'assets/progress.html'),'utf8');
    const elements = {}, window = {innerWidth:1920,innerHeight:1080,htmlMask:{},addEventListener:noop};
    vm.runInNewContext(page.match(/<script>([\s\S]+?)<\/script>/)[1], {
        window,document:{getElementById:id=>elements[id]??={style:{}}}
    });
    for (const option of [{panel:'主界面'},{panel:'菜单'},{panel:'取消',error:'A task was canceled.'},{panel:'异常',error:'路径读取失败'}]) {
        const a = bulkWinter({},option);
        if (option.panel==='异常') await assert.rejects(a.run('runMain()'),/路径读取失败/);
        else await a.run('runMain()');
        const id = 'aaa-artifacts-progress';
        assert.deepEqual(a.windows,[['assets/progress.html',id],[id,true],['close',id]]);
        assert.equal(a.run('routeProgress'),null);
        assert.equal(a.run('progressWindow'),null);
        assert.ok(a.frames.length && a.frames.every(frame=>frame.id===id && frame.url==='/progress'));
        const [images,disposed]=a.images();
        assert.ok(images>0);
        assert.equal(images,disposed);
        if (option.panel==='菜单') assert.ok(a.frames.every(frame=>!frame.visible));
        if (option.panel==='主界面') {
            const info = a.frames.find(frame=>frame.visible);
            assert.equal(info.routeName,'7至冬额外激活CD');
            window.htmlMask.onMessage({url:info.url,data:info});
            assert.equal(elements['progress-panel'].hidden,false);
            assert.equal(elements.progress.textContent,'激活组第 1/1 个');
            window.htmlMask.onMessage({url:'/progress',data:{data:{visible:false}}});
            assert.equal(elements['progress-panel'].hidden,true);
        }
    }
});
