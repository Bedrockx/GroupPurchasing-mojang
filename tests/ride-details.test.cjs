const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 两个页面均独立发布，直接执行各自的收包、筛选和渲染代码。
function render(file, records, status) {
    return page(file, records, status).cards;
}

function page(file, records, status = 'all') {
    const mobile = file.startsWith('mobile');
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const cards = [];
    const select = { value: 'all', appendChild() {} };
    const controls = new Map();
    const document = {
        getElementById(id) {
            if (id.endsWith('ride-filter-status')) return { value: status };
            if (id.endsWith('ride-filter-room')) return select;
            if (id.endsWith('ride-records-container')) return { appendChild: el => cards.push(el.innerHTML) };
            if (!controls.has(id)) controls.set(id, {
                classList: { toggle() {} }, setAttribute() {}, children: [], markup: '',
                set innerHTML(value) { this.children = []; this.markup = value; },
                insertAdjacentHTML(_where, value) { this.children.push(value); this.markup += value; }
            });
            return controls.get(id);
        },
        createElement() {
            return { style: {}, dataset: {}, set textContent(value) {
                this.innerHTML = String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
            }};
        }
    };
    const ctx = vm.createContext({ document, window: { addEventListener() {}, electronAPI: { onUpdateProgress() {} } },
        records, setInterval() {}, setTimeout() {} });
    vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
    vm.runInContext((mobile ? "loggedInAccountId = 'B';" : "accountId = 'B'; addLog = () => {};") +
        'handleMyRideRecords({data:records});', ctx);
    return { cards, controls, ctx };
}

const record = {
    rideId: '测试-1', roomName: '房间', createdAt: Date.now(), status: 'crashed',
    riders: ['甲', '<乙>', '丙', '丁'].map((username, i) => ({
        username, uid: 100000001 + i, accountId: ['A', 'B', 'B', 'D'][i]
    })),
    crashReports: [
        { uid: '100000001', crashType: 'waitForExpectedPlayers', enteredUids: [100000003], missingUids: ['100000002', '100000004'] },
        { uid: 100000003, crashType: 'playerTimeoutEnterWorld' }
    ],
    crashVerdict: { status: 'attributed', atFaultUids: [100000002, '100000004'], reason: 'verified-missing' }
};

for (const file of ['client/index.html', 'mobile/mojang.html']) {
    test(file + ' 展开单车可区分报告与最终责任，按席位显示共用账号和脱敏 UID', () => {
        const [card, ordinary] = render(file, [record, { ...record, rideId: '测试-2', status: 'completed', crashReports: [], crashVerdict: null }]);
        assert.match(card, /<details[\s\S]*<summary[^>]*>炸车详情/);
        assert.match(card, /测试-1/);
        assert.match(card, /最终过错方[^<]*2号 <span class="user-text">&lt;乙&gt;<\/span>[^<]*4号 <span class="user-text">丁<\/span>/);
    assert.ok(card.indexOf('class="ride-actions"') < card.indexOf('class="ride-team"'));
        assert.match(card, /归责依据[^<]*房主确认的缺席席位/);
        assert.match(card, /2、3.*共用账号/);
        assert.match(card, /我的席位：2 号判责，3 号未判责.*同账号结算/);
        assert.match(card, /等待预期人数超时/);
        assert.match(card, /报告人[^<]*3号 <span class="user-text">丙<\/span>/);
        assert.match(card, /超时未能进入房主世界/);
        assert.match(card, /已进入[^<]*3号/);
        assert.match(card, /未进入[^<]*2号/);
        assert.doesNotMatch(card, /10000000[1-4]|<乙>/);
        assert.doesNotMatch(ordinary, /炸车详情/);
    });

    test(file + ' 四人车共同判责展示房主和缺报席位，报告者不被列为最终过错方', () => {
        const [card] = render(file, [{
            ...record,
            crashReports: [100000002, 100000003].map(uid => ({ uid, crashType: 'playerTimeoutEnterWorld' })),
            crashVerdict: { status: 'attributed', atFaultUids: ['100000001', '100000004'], reason: 'host-and-unreported-guest' }
        }]);
        assert.match(card, /最终过错方[^<]*1号 <span class="user-text">甲<\/span>[^<]*4号 <span class="user-text">丁<\/span>/);
        assert.match(card, /归责依据[^<]*两名队员报告入场失败.*未报炸车.*无入场或到位确认.*共同负责/);
        assert.match(card, /我的席位：2 号未判责，3 号未判责/);
        assert.doesNotMatch(card, /10000000[1-4]|host-and-unreported-guest/);
    });

    test(file + ' 姓名与数字分开排版时，车次、未知原因、旧版姓名和说明仍以纯文本展示', () => {
        const [card] = render(file, [{
            ...record, rideId: '<车次>', roomName: '<房间>', crashReports: [{
                reporter: { username: '<姓名2>' }, crashType: '<原因>', enteredPlayers: ['<队员>'],
                notEnteredPlayers: ['<缺席>'], description: '<说明>'
            }]
        }]);
        assert.match(card, /报告人：<span class="user-text">&lt;姓名2&gt;<\/span>/);
        for (const value of ['车次', '房间', '姓名2', '原因', '队员', '缺席', '说明']) {
            assert.ok(card.includes('&lt;' + value + '&gt;'));
            assert.ok(!card.includes('<' + value + '>'));
        }
    });

    test(file + ' 收证、无结论和历史报告分别展示，不能从自报或旧名单推断责任', () => {
        const pending = { ...record, status: 'completed', crashVerdict: null, pendingCrashReports: record.crashReports, crashReports: [] };
        const historic = { ...record, crashVerdict: null, crashReports: [{
            reporter: { username: '<旧名>', uid: 100000002 }, crashType: 'hostDisconnected',
            enteredPlayers: ['丙'], notEnteredPlayers: ['<丁>'], description: '<旧描述>'
        }] };
        const unresolved = { ...record, crashVerdict: { status: 'unresolved', atFaultUids: [] } };
        const [a, b, c] = render(file, [pending, historic, unresolved]);
        assert.match(a, /等待服务端归责/);
        assert.match(a, /超时未能进入房主世界/);
        assert.match(b, /历史记录未保存归责结论/);
        assert.match(b, /房主断开连接/);
        assert.match(b, /&lt;丁&gt;/);
        assert.match(b, /&lt;旧描述&gt;/);
        assert.match(c, /证据不足/);
        assert.doesNotMatch(a + b + c, /最终过错方|<旧|<丁>/);
        assert.equal(render(file, [pending, historic, unresolved], 'collecting').length, 1);
    });
}

for (const file of ['client/index.html', 'mobile/mojang.html']) {
    test(file + ' 单车只统计本车，收证期间明确待归责，旧记录无明细不显示假零分', () => {
        const at = Date.now();
        const myPointChanges = [
            { at, kind: 'ride', before: 20, after: 23, base: 2, bonus: 1 },
            { at, kind: 'refund', before: 28, after: 26 },
            { at, kind: 'penalty', before: 26, after: 20 }
        ];
        const [all, pending, partial, old, cancelled] = render(file, [
            { ...record, myPointChanges },
            { ...record, status: 'completed', pendingCrashReports: record.crashReports, myPointChanges: myPointChanges.slice(0, 1) },
            { ...record, myPointChanges: myPointChanges.slice(1) }, record, { ...record, status: 'cancelled' }
        ]);
        assert.match(all, /本车净变动 -5 分/);
        assert.match(all, /基础 \+2，首程奖励 \+1/);
        assert.match(all, /撤回基础加分/);
        assert.match(all, /首程奖励保留/);
        const [host] = render(file, [{ ...record, myPointChanges: [{ at, kind: 'refund', before: 20, after: 23 }] }]);
        assert.match(host, /返还基础扣分/);
        assert.doesNotMatch(host, /撤回基础加分/);
        assert.match(all, /过错方扣分/);
        assert.match(all, /28 → 26/);
        assert.match(pending, /本车净变动 \+3 分 · 待归责/);
        assert.match(partial, /缺发车明细/);
        assert.match(old, /未记录本车积分明细/);
        assert.doesNotMatch(old + partial, /本车净变动/);
        assert.match(cancelled, /未结算发车积分/);
    });

    test(file + ' 个人积分分页、迟到回执和退出后的隔离', () => {
        const { controls, ctx } = page(file, []);
        const run = code => vm.runInContext(code, ctx);
        const sent = [];
        ctx.sent = sent;
        run("isLoggedIn = true; socket = {connected:true, emit: (event, msg) => sent.push(msg)}; switchPointView('history')");
        assert.equal(sent[0].type, 'get-my-point-history');
        const entry = { at: Date.now(), kind: 'ride', base: 1, bonus: 1, before: 20, after: 22, rideId: '<测试车>' };
        const first = { accountId: 'B', before: null, nextBefore: 2, points: 22, data: [entry] };
        ctx.handlePointHistory(first);
        const rows = controls.get('my-point-rows');
        assert.match(rows.markup, /20 → 22/);
        assert.match(rows.markup, /&lt;测试车&gt;/);
        assert.equal(controls.get('more-points').hidden, false);
        run('loadPointHistory(nextPointBefore)');
        assert.equal(sent[1].before, 2);
        ctx.handlePointHistory({ ...first, accountId: 'A', before: 2 });
        ctx.handlePointHistory(first);
        assert.equal(rows.children.length, 1);
        ctx.handlePointHistory({ ...first, before: 2, nextBefore: null, data: [{ ...entry, kind: 'admin' }] });
        assert.equal(rows.children.length, 2);
        assert.match(rows.markup, /管理员调分/);
        assert.equal(controls.get('more-points').hidden, true);
        run("onBackgroundPoints({points:22, pointSequence:0})");
        assert.equal(controls.get('new-points').hidden, true);
        run("onBackgroundPoints({points:25, pointSequence:1})");
        assert.equal(controls.get('new-points').hidden, false);
        assert.equal(sent.length, 2);
        assert.equal(rows.children.length, 2);
        run("switchPointView('ranking')");
        assert.equal(controls.get('new-points').hidden, true);
        assert.equal(sent.at(-1).type, 'get-points-ranking');
        run("switchPointView('history')");
        assert.equal(sent.at(-1).type, 'get-my-point-history');
        ctx.handlePointHistory({ ...first, points: 25, pointSequence: 1 });
        assert.equal(controls.get('new-points').hidden, true);
        assert.equal(rows.children.length, 1);
        run('isLoggedIn = false; socket = null; clearPersonalRecords()');
        ctx.handlePointHistory(first);
        assert.equal(rows.textContent, '');
        assert.equal(controls.get('my-point-balance').textContent, '');
        assert.equal(run('pointView'), 'ranking');
    });
}

for (const file of ['client/index.html','mobile/mojang.html']) {
    test(file+' 个人流水仅在展开时加载单车，复用发车卡片，迟到和跨账号回执无效',()=>{
        const {ctx,controls}=page(file,[]);
        const run=code=>vm.runInContext(code,ctx);
        ctx.sent=[];
        run("isLoggedIn=true; socket={connected:true,emit:(_name,msg)=>sent.push(msg)}; switchPointView('history')");
        const entry={serial:6,at:Date.now(),kind:'ride',before:20,after:23,base:2,bonus:1,rideId:record.rideId};
        const history={accountId:'B',points:23,before:null,nextBefore:null,supportsRideDetails:true,
            data:[entry,{...entry,serial:5,kind:'admin'},{...entry,serial:4,rideId:null}]};
        ctx.handlePointHistory(history);
        const rows=controls.get('my-point-rows');
        assert.equal((rows.markup.match(/ontoggle=/g)||[]).length,1);
        assert.match(rows.markup,/车次详情/);
        assert.doesNotMatch(rows.markup,/已炸车|未判责/);
        assert.equal(ctx.sent.length,1);
        const output={replaceChildren(card){this.firstElementChild=card;}};
        const panel={open:false,isConnected:true,dataset:{serial:'6'},lastElementChild:output};
        controls.set('point-ride-6',panel);
        ctx.togglePointRide(panel);
        assert.equal(ctx.sent.length,1);
        panel.open=true;
        ctx.togglePointRide(panel);
        ctx.togglePointRide(panel);
        assert.equal(ctx.sent.length,2);
        const request=ctx.sent[1];
        assert.equal(request.type,'get-my-point-ride');
        assert.equal(request.serial,6);
        assert.equal(request.rideId,undefined);
        const data={...record,myPointChanges:[entry]};
        const reply={type:'my-point-ride',accountId:'B',requestId:request.requestId,serial:6,success:true,data};
        ctx.handlePointRide({...reply,accountId:'A'});
        ctx.handlePointRide({...reply,requestId:42});
        assert.equal(output.firstElementChild,undefined);
        ctx.handlePointRide({...reply,success:false,data:undefined});
        assert.match(output.textContent,/未找到/);
        ctx.togglePointRide(panel);
        ctx.handlePointRide(reply);
        assert.equal(output.firstElementChild,undefined);
        ctx.handlePointRide({...reply,requestId:ctx.sent.at(-1).requestId});
        assert.equal(output.firstElementChild.innerHTML,render(file,[data])[0]);
        assert.match(output.firstElementChild.innerHTML,/本车净变动 \+3 分/);
        assert.match(output.firstElementChild.innerHTML,/我的席位：2 号判责，3 号未判责/);
        assert.doesNotMatch(output.firstElementChild.innerHTML,/ontoggle=/);
        ctx.togglePointRide(panel);
        assert.equal(ctx.sent.length,3);
        rows.querySelector=()=>panel;
        ctx.onBackgroundPoints({points:24,pointSequence:7});
        assert.equal(controls.get('new-points').hidden,false);
        assert.equal(ctx.sent.length,3);
        ctx.handlePointHistory({...history,supportsRideDetails:false});
        assert.doesNotMatch(rows.markup,/ontoggle=/);
    });
}

for (const file of ['client/index.html','mobile/mojang.html']) {
    test(file + ' VIP 房间名称与管理端一致，盗罐按队列缺位显示且不影响其他模式', () => {
        const {ctx} = page(file, []);
        const root = {children:[], appendChild(node) { this.children.push(node); }};
        const create = ctx.document.createElement;
        ctx.document.getElementById = () => root;
        ctx.document.createElement = () => Object.assign(create(),{
            children:[], appendChild(node) { this.children.push(node); }
        });
        const renderRooms = vm.runInContext(file.startsWith('mobile') ? 'updateMobileRoomsDisplay' : 'updateRoomsDisplay',ctx);
        for (const [mode,label] of Object.entries({vip:'VIP包间',random:'顺序发车',points:'积分优先',none:'不发车'})) {
            renderRooms({'房间':{mode,count:3,users:[]}});
            const html = root.children.at(-1).children[0].children[1].innerHTML;
            assert.ok(html.includes(label),html);
            assert.equal(html.includes('3人发车'),mode !== 'none');
        }
        for(const [type,missingRole,label] of [['jar','host','缺地主'],['jar','member','缺队员'],['jar',undefined,''],['group','host','']]) {
            renderRooms({'房间':{type,missingRole,mode:'random',count:4,users:[]}});
            const html=root.children.at(-1).children[0].children[1].innerHTML;
            assert.equal(html.match(/缺地主|缺队员/)?.[0]||'',label);
        }
    });
}

for(const file of ['client/index.html','mobile/mojang.html']) {
    test(file+' 盗罐单车跟踪实际放行和集合进度，展示本人席位、余额、迟报与旧车结果',()=>{
        const team={...record,crashReports:[],crashVerdict:null,riders:record.riders,status:'jar-running'};
        const stage={expected:['2','3','4'],ready:['2','3','4'],skipped:[],release:['2','3','4']};
        const next={expected:['2','3','4'],ready:[],skipped:[]};
        const jar={hostOnly:true,phase:'running',settlement:'pending',stages:[stage,next]};
        const [running]=render(file,[{...team,jar}]);
        assert.match(running,/地主不跟跑.*第 1\/7 段 · 已放行/);
        assert.doesNotMatch(running,/第 2\/7 段|未记录本车积分/);
        next.ready.push('3');
        const [meeting]=render(file,[{...team,jar}]);
        assert.match(meeting,/第 2\/7 段 · 集合 1\/3/);
        const [paid]=render(file,[{...team,status:'completed',
            jar:{...jar,counts:[null,2,5,null],phase:'ended',settlement:'paid',proof:{uid:'100000003',stage:6,item:'游医的药壶'}},
            myPointChanges:[{seat:2,kind:'jar',before:2,after:1},{seat:3,kind:'jar',before:1,after:0}]}]);
        for(const term of ['已按有效车结算','3 号席在第 6 段获得游医的药壶','2 号席当日第 2 次','3 号席当日第 5 次','盗罐队员','本车净变动 -2']) assert.ok(paid.includes(term),term);
        assert.doesNotMatch(paid,/null 次|首程奖励|缺发车明细/);
        const [solo]=render(file,[{...team,riders:[record.riders[1]],status:'completed',
            jar:{forcedSeats:1,phase:'ended',settlement:'solo',stages:[]}}]);
        assert.match(solo,/强制发车 1 人.*地主单人跑.*单人不计分、不计次/);
        assert.doesNotMatch(solo,/等待队员获得|无有效证据|未记录本车积分/);
        const [old]=render(file,[{...record,jar:{phase:'cancelled',settlement:'previewCrash'}}]);
        assert.match(old,/未结算/);
        assert.doesNotMatch(old,/已按炸车处理|本车净变动|未记录本车积分/);
        const [empty]=render(file,[{...team,status:'completed',jar:{phase:'ended',settlement:'empty',lateProof:{},detection:{A:'unavailable'}}}]);
        assert.match(empty,/无有效证据，未计次.*部分席位检测不可用.*逾期报告，未计分/);
    });
}
