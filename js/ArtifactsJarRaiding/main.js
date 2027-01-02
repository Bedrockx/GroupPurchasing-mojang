// 仅激活与联机盗罐共用脚本，运行信息由莫酱桌面按本次车次转交。
const route = 'winter-1';
const artifacts = new Set('冒险家怀表 冒险家金杯 冒险家头带 冒险家尾羽 冒险家之花 幸运儿绿花 幸运儿沙漏 幸运儿银冠 幸运儿鹰羽 幸运儿之杯 游医的方巾 游医的怀钟 游医的枭羽 游医的药壶 游医的银莲'.split(' '));
const id = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);

function activationWindows(value) {
    const raw = String(value || '').trim();
    if (!raw) return [[0, 1440]];
    return raw.split(/[,，;；、\s]+/).map(range => {
        const m = /^(\d{1,2})(?::(\d{2}))?[-~至](\d{1,2})(?::(\d{2}))?$/.exec(range);
        if (!m || +m[1] > 23 || +m[3] > 24 || +m[2] > 59 || +m[4] > 59 ||
            (+m[3] === 24 && +m[4] > 0)) throw Error('激活时段无效，请按 8-11 或 08:00-11:00 填写');
        const from = +m[1] * 60 + Number(m[2] || 0);
        const to = Math.min(1440, +m[3] * 60 + (m[4] == null ? 60 : +m[4]));
        if (from === to) throw Error('激活时段起止不能相同');
        return [from, to];
    });
}

function nextActivation(now, lastStart, minutes, windows) {
    if (!Number.isSafeInteger(minutes) || minutes < 0) throw Error('最少间隔应为非负整数分钟');
    const at = Math.max(now, lastStart ? lastStart + (1440 + minutes) * 60000 : now);
    const local = (at + 8 * 3600000) % 86400000;
    return Math.min(...windows.map(([a,b]) => {
        const inside = a < b ? local >= a*60000 && local < b*60000 : local >= a*60000 || local < b*60000;
        return inside ? at : at - local + a*60000 + (local >= a*60000 ? 86400000 : 0);
    }));
}

// 旧行移动和标题常驻均不算新增。连续两次读到同一新增全名才认可，不依赖按 F。
function detector() {
    const known = new Map();
    let initial = true, candidate;
    const scan = (lines, stage = 1) => {
        const clean = lines.map(v => String(v).replace(/\s+/g, ''));
        const blocked = clean.some(line => /背包.*满|无法拾取|已达上限/.test(line));
        const counts = new Map();
        for (const row of clean) {
            const name = row.replace(/[×xX*]\d+$/, '');
            if (artifacts.has(name)) counts.set(name, (counts.get(name) || 0) + 1);
        }
        const title = clean.indexOf('获得');
        const eligible = stage > 0 && !initial && !blocked && title >= 0;
        initial = blocked;
        const offset = name => clean.findIndex(row => row.replace(/[×xX*]\d+$/, '') === name) - title;
        // 候选消失或随其他物品下移，保留其已见数量；不能把旧行的重现当成第二次新增。
        if (candidate && ((counts.get(candidate.name) || 0) < candidate.count ||
            (eligible && offset(candidate.name) > candidate.offset))) {
            known.set(candidate.name, candidate.count);
            candidate = null;
        }
        const added = [...counts].find(([name, count]) => offset(name) > 0 && count > (known.get(name) || 0));
        if (eligible && added && candidate?.stage === stage && candidate.name === added[0] &&
            candidate.count === added[1] && candidate.offset === offset(added[0])) return added[0];
        candidate = eligible && added ? { stage, name:added[0], count:added[1], offset:offset(added[0]) } : null;
        // 即便标题暂时不可见，也记住已有物品行，避免标题恢复和旧行下移冒充新增。
        for (const [name, count] of counts) {
            if (name !== candidate?.name) known.set(name, Math.max(known.get(name) || 0, count));
        }
    };
    // 队伍标识暂时不可用不代表已离队。恢复后仍需两次连续有效的观测。
    scan.interrupt = () => { if (candidate) candidate.stage = null; };
    return scan;
}

function readJson(name) {
    const raw = file.ReadTextSync(name);
    return raw?.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {};
}

async function post(fileName, content, wait = true) {
    for (let i = 0; i < 100; i++) {
        // 读取失败也会返回空串。只有桌面明确写回的空对象才是签收。
        const raw = file.ReadTextSync(fileName);
        if (/^\s*\{\s*\}\s*$/.test(raw)) {
            if (file.WriteTextSync(fileName, JSON.stringify(content)) === false) throw Error('写入失败 ' + fileName);
            return;
        }
        if (!wait) return false;
        await sleep(200);
    }
    throw Error('上一条盗罐指令尚未签收，请检查莫酱桌面连接');
}

async function call(context, action, extra = {}) {
    const requestId = id();
    await post('jar-request.json', { ...context, requestId, action, ...extra });
    for (let i = 0; i < 125; i++) {
        await sleep(200);
        const r = readJson('jar-response.json');
        if (r.requestId !== requestId || r.uid !== context.uid || r.rideId !== context.rideId) continue;
        if (!r.ok) throw Error(r.reason || '盗罐请求未通过');
        return r;
    }
    throw Error('未收到莫酱桌面回复，请确认客户端已登录和调度配置正确');
}

async function currentUid() {
    const uid = String(await genshin.uid());
    if (!/^\d{8,10}$/.test(uid)) throw Error('游戏 UID 识别失败');
    return uid;
}

async function runPathPart(path, positions = path.positions) {
    if (!Array.isArray(positions) || !positions.length) throw Error('路线节点为空');
    const result = await pathingScript.run(JSON.stringify({ ...path, positions }));
    if (result?.success === true || result?.Success === true) return true;
    const reason = result?.message || result?.Message || '莫版 BGI 未返回路线结果';
    if (/取消|canceled/i.test(reason)) throw Error('A task was canceled.');
    log.warn(reason);
    return false;
}

async function activate(uid) {
    const windows = activationWindows(settings.hours);
    const minutes = Number(settings.interval ?? 1);
    while (true) {
        const result = await call({uid}, 'query');
        const when = nextActivation(Date.now(), result.lastStart, minutes, windows);
        if (when > Date.now()) {
            log.info('等待至冬激活时段，最早开始时间 ' + new Date(when).toLocaleString());
            await sleep(Math.min(300000, Math.max(100, when - Date.now())));
            continue;
        }
        if (uid !== await currentUid()) throw Error('等待期间游戏 UID 变化');
        const latest = await call({uid}, 'query');
        const start = Date.now();
        if (nextActivation(start, latest.lastStart, minutes, windows) > start) continue;
        for (let n = 1; n <= 5; n++) {
            const path = readJson('assets/激活/' + n + '.json');
            const points = path.positions;
            if (path.info?.name !== '7至冬额外激活CD' || points?.length !== [1,5,1,1,2][n-1] ||
                points[0].id !== [1,2,7,8,9][n-1] || points[0].type !== 'teleport' ||
                points.slice(1).some(point => point.type === 'teleport') || !await runPathPart(path))
                throw Error('至冬激活未完成，第 ' + n + ' 段失败');
        }
        if (uid !== await currentUid()) throw Error('激活期间游戏 UID 变化');
        await post('jar-activation.json', { requestId: id(), action: 'activate', source: 'jar', uid, start, end: Date.now(), route, success: true });
        log.info('五段激活已完成，等待客户端登记');
        return;
    }
}

async function submitProof(state) {
    if (!state.pending) return;
    try {
        // 观察期间只试写一次，老文件未签收不能阻塞联机检查与拾取清理。
        if (await post('jar-proof.json', state.pending, false) === false) return;
        state.proof = state.pending.item;
        state.pending = null;
        log.info('检测到本车新增获得提示 ' + state.proof);
    } catch (error) {
        if (error.message === 'A task was canceled.') throw error;
        if (!state.warned) log.warn('获得提示尚未送达，保留原车次重试 ' + error.message);
        state.warned = true;
    }
}

async function finishWithProof(ctx, state, action, fields) {
    // 证据文件被占用时，借本车收尾请求移交原事件，桌面先存入待报队列再回执。
    const pendingProof = state.pending;
    await call(ctx, action, pendingProof ? { ...fields, pendingProof } : fields);
    if (pendingProof) {
        state.proof = pendingProof.item;
        state.pending = null;
        log.info('获得提示已随收尾请求交给客户端 ' + state.proof);
    }
}

function roleMatches(player, state) {
    if (state.solo) return player === 0;
    return state.member ? player >= 2 && player <= 4 : player === 1;
}

async function stillInWorld(state) {
    if (state.left) return false;
    const player = await getPlayerSign();
    if (player < 0) throw Error('未能确认联机状态，暂停本席路线');
    if (!roleMatches(player, state)) {
        state.left = true;
        log.warn('已离开原联机世界，停止后续盗罐');
    }
    return !state.left;
}

async function observeLoot(context, state, stage) {
    if (state.left) return;
    const canDetect = state.member && state.detector && !state.proof && !state.pending;
    let frame, item;
    try {
        frame = captureGameRegion();
        // 传送和菜单可能遮住联机标记。只在同一帧明确仍为队员时读取获得提示。
        const player = playerSignOnFrame(frame);
        if (player < 0) { state.scan?.interrupt?.(); return; }
        if (!roleMatches(player, state)) { state.left = true; return; }
        if (!canDetect) return;
        const lines = Array.from(frame.findMulti(RecognitionObject.ocr(0, 280, 480, 570)), v => v.text);
        item = state.scan(lines, stage);
    } catch (error) {
        if (error.message === 'A task was canceled.') throw error;
        if (state.detector) log.warn('获得提示检测不可用 ' + error.message);
        state.detector = false;
    } finally {
        frame?.dispose();
    }
    if (stage && item && !state.proof) {
        state.pending = { ...context, requestId: id(), action: 'proof', route, stage, item, source: 'obtained' };
        await submitProof(state);
    }
}

async function runWithObserver(context, state, path, stage) {
    // JS 中嵌套的追踪不会继承配置组的自动拾取。只在获准跑图的这段内启用。
    let stopped = false;
    async function watch() {
        while (!stopped && !state.left) {
            const retry = state.pending;
            await observeLoot(context, state, stage);
            if (state.left) { stopPick(); return; }
            if (retry && state.pending) await submitProof(state);
            await sleep(350);
        }
    }
    let picking = true;
    function stopPick() {
        if (picking) dispatcher.ClearAllTriggers();
        picking = false;
    }
    try {
        dispatcher.AddTrigger(new RealtimeTimer('AutoPick'));
        const result = runPathPart(path, path.positions.slice(1)).finally(() => { stopped = true; stopPick(); });
        const [walk, observed] = await Promise.allSettled([result, watch()]);
        if (walk.status === 'rejected') throw walk.reason;
        if (observed.status === 'rejected') throw observed.reason;
        if (state.pending) await submitProof(state);
        else await observeLoot(context, state, stage);
        return walk.value;
    } finally {
        stopPick();
    }
}

async function runStages(ctx, state) {
    if (!await stillInWorld(state)) return;
    await observeLoot(ctx, state, 0);
    for (let stage = 1; !state.left && stage <= 7; stage++) {
        let { jar } = await call(ctx, 'poll');
        if (jar.phase !== 'running') break;
        if (jar.stages[stage-1]?.release) continue;
        if (!await stillInWorld(state)) break;
        const path = readJson('assets/执行/' + stage + '.json');
        const arrived = await runPathPart(path, path.positions.slice(0,1)) && await waitForMainUI(true);
        if (!await stillInWorld(state)) break;
        jar = (await call(ctx, arrived ? 'ready' : 'skip', {stage})).jar;
        while (jar.phase === 'running' && !jar.stages[stage-1]?.release) {
            await sleep(1200);
            jar = (await call(ctx, 'poll')).jar;
        }
        if (jar.phase !== 'running' || !jar.stages[stage-1]?.release?.includes(ctx.uid)) continue;
        if (!await stillInWorld(state)) break;
        // 放行前残留的提示不作为这一段的新增物品。
        await observeLoot(ctx, state, 0);
        if (state.left) break;
        log.info('第 ' + stage + ' 段已放行');
        state.stage = stage;
        await runWithObserver(ctx, state, path, stage);
        if (!await stillInWorld(state)) break;
        await call(ctx, 'done', {stage});
    }
}

async function leaveTeam(host) {
    if (await getPlayerSign() === 0) return;
    if (!host) return await leaveCurrentWorld();
    for (let i = 0; i < 5; i++) {
        await genshin.returnMainUi();
        await keyPress('F2');
        await sleep(800);
        await findAndClick('assets/RecognitionObject/kickAll.png');
        await findAndClick('assets/RecognitionObject/confirmKick.png');
        if (await getPlayerSign() === 0) return;
    }
    throw Error('未能确认已回到单人世界');
}

async function runJar() {
    setGameMetrics(1920, 1080, 1);
    await genshin.returnMainUi();
    const uid = await currentUid();
    if (settings.mode === '仅激活') return await activate(uid);
    const match = readJson('匹配信息.json');
    const info = match.onlineInfo;
    if (info?.roomType !== 'jar' || info.uid !== uid || info.route !== route || !info.rideIdentifier ||
        !match.placeholderChannel || !Array.isArray(match.teamMembers) || match.teamMembers.length < 1 ||
        match.teamMembers.length > 4) throw Error('盗罐车次或 UID 不匹配');
    const host = Number(match.myPosition) === 1;
    const hostOnly = host && info.hostOnly === true;
    const solo = match.teamMembers.length === 1;
    const dragonName = hostOnly && !solo ? String(settings.finishDragon || '').trim() : '';
    const ctx = { uid, rideId: info.rideIdentifier, channel: match.placeholderChannel };
    roster = match.teamMembers.map(({position, uid, username}) =>
        ({ position:Number(position), uid:String(uid), username })).sort((a,b) => a.position - b.position);
    if (roster.some((member,i) => member.position !== i+1 || !/^\d{8,10}$/.test(member.uid)) ||
        new Set(roster.map(m => m.uid)).size !== roster.length || roster[Number(match.myPosition)-1]?.uid !== uid)
        throw Error('本车名单或席位不匹配');
    const command = (command, extra) => post('command.json', { 'mojiang-command':true, command, params:{ ...ctx, ...extra } });
    // 回到单人后只交一次收尾。当前车可能仍在补报，实际次数由桌面等结算后向服务端核对。
    const returned = () => {
        const target = String(settings.autoReonline ?? '6').trim() || '6';
        const valid = /^[0-6]$/.test(target);
        if (!valid) log.warn('每日有效车目标应为 0 至 6，本次不自动重新上线');
        return command('jar-returned', {
            autoReonline: valid ? Number(target) : 0,
            waitingOneDragon: String(settings.waitingOneDragon || '').trim()
        });
    };
    await command('jar-declare', {dragonName});
    const initial = await call(ctx, 'poll');
    if (initial.jar.phase !== 'entering') throw Error('已过接人阶段，不重复执行');
    // 普通车仍须四人。仅服务端明确确认了实际席数，才允许少人开跑。
    if ((initial.jar.forcedSeats ?? 4) !== roster.length) throw Error('本车人数与服务端不符');
    const prior = await getPlayerSign();
    if (prior < 0) throw Error('未能确认当前联机状态');
    if (prior > 0) await leaveTeam(prior === 1);
    if (!solo || !hostOnly) await switchPartyIfNeeded(settings.partyName);
    const timeout = Math.max(0.05, (initial.jar.entryUntil - Date.now() - 25000) / 60000);
    let player;
    const joined = solo || await autoEnter({
        timeout, maxEnterCount:roster.length - 1, enterMode: host ? '等待他人进入' : '进入他人世界', enteringUID: roster[0].uid,
        permissionMode:'白名单', nameToPermit1:roster[1]?.username, nameToPermit2:roster[2]?.username, nameToPermit3:roster[3]?.username
    }, p => { player = p; });
    let jar;
    if (host) {
        const evidence = solo ? null : hostEvidence || await collectHostEvidence();
        jar = (await call(ctx, 'host', evidence?.missingUids ? {present:evidence.enteredUids, confirmed:true} : {})).jar;
    } else {
        jar = (await call(ctx, joined ? 'entered' : 'failed', {player})).jar;
    }
    while (jar.phase === 'entering') {
        if (host && jar.missing?.length && Object.keys(jar.entered).length === roster.length - 1) {
            const check = await collectHostEvidence();
            if (check?.missingUids?.length === 0) {
                jar = (await call(ctx, 'host', {present:check.enteredUids, confirmed:true})).jar;
                continue;
            }
        }
        await sleep(1500);
        jar = (await call(ctx, 'poll')).jar;
    }
    if (jar.phase !== 'running' || (!joined && !host)) {
        await leaveTeam(host);
        await returned();
        return;
    }
    const state = { member:!host, solo, detector:true, scan:detector(), stage:0 };
    if (hostOnly) {
        if (['F1','F2'].includes(settings.energySavingKey)) await keyPress(settings.energySavingKey);
        if (dragonName) {
            await command('jar-ready', {startedAt:Date.now()});
            await sleep(60000);
            await call(ctx, 'handoff', {state:'fallback'});
        }
    } else {
        await genshin.clearPartyCache();
        try {
            await runStages(ctx, state);
        } catch (error) {
            if (error.message === 'A task was canceled.') throw error;
            log.error('本席提前结束 ' + error.message);
        }
        await finishWithProof(ctx, state, 'finish', {detector:state.detector});
    }
    if (host) {
        while (Date.now() < jar.expires && ['running','leaving'].includes(jar.phase)) {
            await sleep(2000);
            jar = (await call(ctx, 'poll')).jar;
        }
    }
    if (state.stage) {
        for (let i = 0; i < 5 && !state.proof && !host && !state.left; i++) {
            await sleep(400);
            if (state.pending) await submitProof(state);
            else await observeLoot(ctx, state, state.stage);
        }
    }
    await leaveTeam(host);
    if (!host) {
        // 离队后只补发已在联机世界确认的证据，不再采样单人世界。
        await finishWithProof(ctx, state, 'left', {player:0});
    }
    await returned();
}

// 复用团购同款的名单识别、进场和退队操作，保持两个脚本可以独立安装。
// 名单只属于本车，不能随配置组写回用户设置。
let hostEvidence, roster;
const leaveTeamRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/leaveTeam.png"));

const kick2pRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/kickButton.png"), 1520, 277, 230, 120);
const kick3pRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/kickButton.png"), 1520, 400, 230, 120);
const kick4pRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/kickButton.png"), 1520, 527, 230, 120);

function readCardLines(region, row) {
    return Array.from(region.findMulti(RecognitionObject.ocr(400, 146 + 125 * row, 549, 124)),
        item => String(item.text || '').trim()).filter(Boolean);
}

function identifyPlayerCard(lines, roster) {
    const visibleUids = lines.map(line => line.match(/^(?:UID\s*[:：]?\s*)?(\d{8,10})$/i)?.[1]).filter(Boolean);
    const byUid = roster.filter(member => visibleUids.includes(String(member.uid)));
    const byName = roster.filter(member => lines.includes(member.username));
    if (visibleUids.length) {
        return byUid.length === 1 && visibleUids.every(uid => uid === String(byUid[0].uid)) &&
            byName.every(member => member.uid === byUid[0].uid) ? byUid[0] : null;
    }
    return byName.length === 1 ? byName[0] : null;
}

async function leaveCurrentWorld() {
    const deadline = Date.now() + 60000;
    for (let i = 0; i < 10 && Date.now() < deadline; i++) {
        if (await getPlayerSign() === 0) return;
        await genshin.returnMainUi();
        await keyPress("F2");
        await sleep(1000);
        await findAndClick(leaveTeamRo);
        await genshin.returnMainUi();
    }
    if (await getPlayerSign() !== 0) throw new Error("退出当前世界超时");
}

async function collectHostEvidence() {
    const guests = roster.filter(member => member.position !== 1);
    if (!guests.length || !roster.every(member => member.uid) || new Set(roster.map(m => m.uid)).size !== roster.length) return;
    try {
        await genshin.returnMainUi();
        await keyPress("F2");
        await sleep(1500);
        // 报告依据两次一致的名片和实际在场行数。仅有 Y 界面的放行不代表入场。
        function observe() {
            const frame = captureGameRegion();
            try {
                const buttons = [kick2pRo, kick3pRo, kick4pRo];
                const present = [];
                let complete = true;
                let occupied = 0;
                for (let i = 0; i < buttons.length; i++) {
                    const lines = readCardLines(frame, i + 1);
                    const member = identifyPlayerCard(lines, roster);
                    if (!frame.Find(buttons[i]).isExist()) {
                        // 缺少按钮的行仍有名片文字时，无法确认列表完整。
                        if (lines.length) complete = false;
                        continue;
                    }
                    occupied++;
                    if (member && member.position !== 1 && !present.includes(member.uid)) present.push(member.uid);
                    else complete = false;
                }
                return { present: present.sort(), complete: complete && occupied > 0 };
            } finally {
                frame.dispose();
            }
        }
        const first = observe();
        await sleep(500);
        const second = observe();
        const enteredUids = first.present.filter(uid => second.present.includes(uid));
        const evidence = { enteredUids };
        if (first.complete && second.complete && first.present.length === second.present.length &&
            enteredUids.length === second.present.length) {
            evidence.missingUids = guests.filter(member => !enteredUids.includes(member.uid)).map(member => member.uid);
        }
        return evidence;
    } catch (error) {
        if (error.message === "A task was canceled.") throw error;
        log.warn(`无法复核进场名单：${error.message}`);
    } finally {
        try {
            await genshin.returnMainUi();
        } catch (error) {
            if (error.message === "A task was canceled.") throw error;
            log.warn(`复核名单后返回主界面失败：${error.message}`);
        }
    }
}

async function autoEnter(autoEnterSettings, onEntered) {
    // ===== 配置解析 =====
    const enterMode = autoEnterSettings.enterMode || "进入他人世界";
    const enteringUID = autoEnterSettings.enteringUID;
    const timeout = +autoEnterSettings.timeout || 10;
    const maxEnterCount = +autoEnterSettings.maxEnterCount || 3;

    // 白名单
    const targetList = [];
    [autoEnterSettings.nameToPermit1, autoEnterSettings.nameToPermit2, autoEnterSettings.nameToPermit3]
        .forEach(v => v && targetList.push(v));

    // ===== 模板 / 路径 =====
    const enterUIDRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/enterUID.png"));
    const searchRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/search.png"));
    const requestEnterRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/requestEnter.png"));
    const requestEnter2Ro = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/requestEnter.png"), 1480, 300, 280, 600);
    const yUIRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/yUI.png"));
    const allowEnterRo = RecognitionObject.TemplateMatch(file.ReadImageMatSync("assets/RecognitionObject/allowEnter.png"));
    const targetsPath = "targets";

    // ===== 状态 =====
    let enterCount = 0;
    let targetsRo = [];
    let success = false;
    // 倒计时7s；静默期间循环仍在按 Y 接人，有新的同意就重置倒计时。
    const COUNT_SETTLE_MS = 7000;
    let lastAcceptAt = 0;   // 最近一次同意成功的时刻

    // ===== 初始化 =====
    setGameMetrics(1920, 1080, 1);
    const start = new Date();
    log.info(`当前模式为：${enterMode}`);

    // 加载目标 PNG，忽略以“备注”结尾的图片
    let targetPngs = [];
    try { targetPngs = await readFolder(targetsPath, ".png"); }
    catch { log.info("暂无申请模板，使用本车昵称核对"); }
    for (const f of targetPngs) {
        const baseName = f.fileName.replace(/\.png$/i, '');

        // 跳过以"备注"结尾的图片
        if (baseName.endsWith("备注")) {
            log.info(`跳过备注图片: ${baseName}`);
            continue;
        }

        const mat = file.ReadImageMatSync(f.fullPath);
        const ro = RecognitionObject.TemplateMatch(mat, 664, 481, 1355 - 668, 588 - 484);
        targetsRo.push({ ro, baseName });
    }
    log.info(`加载完成共 ${targetsRo.length} 个目标`);
    const selectedTargets = selectTemplates(targetList, targetsRo);

    // ===== 主循环 =====
    const totalTime = timeout * 60 * 1000;
    let checkPoints = [false, false, false, false, false]; // 使用数组标记检查状态，分别对应20%、40%、60%、80%、90%时间点
    let metExpectedCount = false; // 标记是否已成功达到预期人数并正常退出
    while (new Date() - start < totalTime) {
        if (enterMode === "进入他人世界") {
            const playerSign = await getPlayerSign();
            await sleep(500);
            if (playerSign > 1) {
                onEntered?.(playerSign);
                log.info(`加入成功，队伍编号 ${playerSign}`);
                success = true;
                break;
            } else if (playerSign === -1) {
                log.warn("队伍编号识别异常，尝试按0p处理");
            }
            log.info('不处于多人世界，开始尝试加入');
            await genshin.returnMainUi(); await sleep(500);

            if (!enteringUID) { log.error('未填写有效 UID'); break; }

            await keyPress("F2"); await sleep(2000);
            if (!await findAndClick(enterUIDRo)) { await genshin.returnMainUi(); continue; }
            await sleep(1000); inputText(enteringUID);
            await sleep(1000);
            if (!await findAndClick(searchRo)) { await genshin.returnMainUi(); continue; }
            await sleep(500);
            if (!await confirmSearchResult()) { await genshin.returnMainUi(); log.warn("无搜索结果"); continue; }

            await sleep(500);
            if (!await findAndClick(requestEnterRo)) { await genshin.returnMainUi(); continue; }

            const memberWaitMs = 3200 + Math.floor(Math.random() * 1001);
            await waitForMainUI(true, memberWaitMs);

        } else { // 等待他人进入
            const playerSign = await getPlayerSign();
            if (playerSign > 1) {
                log.warn("处于他人世界，先尝试退出");
                await leaveCurrentWorld();
            }

            // 检查时间点，触发额外检测
            const elapsed = new Date() - start;
            const timePoints = [0.2, 0.4, 0.6, 0.8, 0.9];
            for (let i = 0; i < timePoints.length; i++) {
                const point = timePoints[i];
                if (!checkPoints[i] && elapsed >= totalTime * point) {
                    checkPoints[i] = true;
                    log.info(`达到超时时间的 ${point * 100}%，额外进行一次检测`);
                    enterCount = maxEnterCount; // 强制触发检测
                    break;
                }
            }

            // 继续执行，不在这里结束循环，由统一检查部分处理
            if (await isYUI()) keyPress("VK_ESCAPE"); await sleep(500);
            await genshin.returnMainUi();
            keyPress("Y"); await sleep(250);

            if (await isYUI()) {
                log.info("处于 Y 界面，开始识别");

                let attempts = 0;
                while (attempts++ < 5) {
                    {
                        const frame = captureGameRegion();
                        let recognition;
                        try {
                            recognition = recognizeRequest(frame);
                            const allow = frame.find(allowEnterRo);
                            if (recognition.result && allow.isExist()) allow.click();
                            else recognition = null;
                        } finally {
                            frame.dispose();
                        }
                        if (recognition) {
                            log.info(`${recognition.method}允许 ${recognition.result} 加入`);
                            notification.send(`${recognition.method}允许 ${recognition.result} 加入`);
                            await waitForMainUI(true, 20 * 1000);
                            enterCount++;
                            lastAcceptAt = Date.now();

                            if (await isYUI()) { keyPress("VK_ESCAPE"); await sleep(500); await genshin.returnMainUi(); }
                            break;
                        }
                    }
                    await sleep(500);
                }

                if (await isYUI()) { keyPress("VK_ESCAPE"); await genshin.returnMainUi(); }
            }

            if (enterCount >= maxEnterCount) {
                // 最后一次同意后静默 7s 数一次人数（静默期间继续接人，有新的同意就重新计时）
                const quietMs = Date.now() - lastAcceptAt;
                if (quietMs >= COUNT_SETTLE_MS) {
                    const totalNumber = await findTotalNumber();
                    if (totalNumber === maxEnterCount + 1) {
                        notification.send(`已达到预定人数：${maxEnterCount + 1}`);
                        metExpectedCount = true;

                        break;
                    } else {
                        // 按实际人数回填计数，上限为 maxEnterCount - 1
                        enterCount = Math.min(Math.max(0, totalNumber - 1), maxEnterCount - 1);
                    }
                }
            }
        }
    }

    // 队员识别到进场后有短暂等待，跨过截止时间不能把已成功的入场再记成超时。
    if (!success && !metExpectedCount && new Date() - start >= totalTime) {
        if (enterMode === "进入他人世界") {
            // 最后一次申请后的界面等待可能跨过截止时间，只识别自己的队伍编号。
            const finalSign = await getPlayerSign();
            if (finalSign > 1) {
                onEntered?.(finalSign);
                log.info(`加入成功，队伍编号 ${finalSign}`);
                return true;
            }
            log.warn("队员超时未能进入房主世界");
            notification.error(`队员超时未能进入房主世界`);

        } else {
            hostEvidence = await collectHostEvidence();
            // 最后放行后的静默期可能跨过截止时间，只有两次完整复核全员到齐才取消超时。
            if (hostEvidence?.missingUids?.length === 0 && hostEvidence.enteredUids?.length === maxEnterCount) {

                log.info("房主复核确认全员到齐，继续收尾");
                notification.send(`已达到预定人数：${maxEnterCount + 1}`);
                return true;
            }
            log.warn("超时未达到预定人数");
            notification.error(`超时未达到预定人数`);

        }
    }

    async function confirmSearchResult() {
        for (let i = 0; i < 4; i++) {
            const gameRegion = captureGameRegion();
            const res = gameRegion.find(requestEnter2Ro);
            gameRegion.dispose();
            if (res.isExist()) return false;
            if (i < 4) await sleep(250);
        }
        return true;
    }

    async function isYUI() {
        for (let i = 0; i < 5; i++) {
            const gameRegion = captureGameRegion();
            const res = gameRegion.find(yUIRo);
            gameRegion.dispose();
            if (res.isExist()) return true;
            await sleep(250);
        }
        return false;
    }

    function recognizeRequest(frame) {
        const matches = selectedTargets.filter(item => frame.find(item.ro).isExist())
            .sort((a, b) => b.nameSimilarity - a.nameSimilarity ||
                targetList.indexOf(a.targetName) - targetList.indexOf(b.targetName));
        if (matches.length) return { method: '模板匹配', result: matches[0].targetName };

        const names = targetList.filter(name => targetList.indexOf(name) === targetList.lastIndexOf(name));
        let lines = [];
        try {
            lines = Array.from(frame.findMulti(RecognitionObject.ocr(664, 481, 687, 104)), item => item.text.trim());
        } catch (error) {
            log.warn(`申请昵称识别失败：${error.message}`);
        }
        const exact = names.filter(name => lines.includes(name));
        const hasDuplicateName = lines.some(line => targetList.includes(line) && !names.includes(line));
        const recognizedName = exact.length === 1 && !hasDuplicateName ? exact[0] : null;
        return recognizedName ? { method: 'OCR识别', result: recognizedName } : { result: null };
    }

    function selectTemplates(names, templates) {
        const selected = [];
        for (const template of templates) {
            const scores = names.map(name => ({ name, score: stringSimilarity(name, template.baseName) }));
            scores.sort((a, b) => b.score - a.score);
            if (!scores.length || scores[0].score < 0.8 || scores[0].score === scores[1]?.score) continue;
            selected.push({ ...template, targetName: scores[0].name, nameSimilarity: scores[0].score });
        }
        return names.flatMap(name => {
            const candidates = selected.filter(item => item.targetName === name).sort((a, b) => b.nameSimilarity - a.nameSimilarity);
            return candidates.length && candidates[0].nameSimilarity !== candidates[1]?.nameSimilarity ? [candidates[0]] : [];
        });
    }

    // 使用归一化编辑距离计算两个名称的相似度，结果范围为 0-1
    function stringSimilarity(left, right) {
        const a = [...String(left || '').toLocaleLowerCase().replace(/\s+/g, '')];
        const b = [...String(right || '').toLocaleLowerCase().replace(/\s+/g, '')];
        if (a.join('') === b.join('')) return 1;
        if (!a.length || !b.length) return 0;

        const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const current = [i];
            for (let j = 1; j <= b.length; j++) {
                current[j] = a[i - 1] === b[j - 1]
                    ? previous[j - 1]
                    : Math.min(previous[j - 1], previous[j], current[j - 1]) + 1;
            }
            for (let j = 0; j <= b.length; j++) previous[j] = current[j];
        }
        return 1 - previous[b.length] / Math.max(a.length, b.length);
    }

    return success || metExpectedCount;
}

async function switchPartyIfNeeded(partyName) {
    if (!partyName) {
        await genshin.returnMainUi();
        return;
    }
    try {
        log.info("正在尝试切换至" + partyName);
        if (!await genshin.switchParty(partyName)) {
            log.info("切换队伍失败，前往七天神像重试");
            await genshin.tpToStatueOfTheSeven();
            await genshin.switchParty(partyName);
        }
    } catch {
        log.error("队伍切换失败，可能处于联机模式或其他不可切换状态");
        notification.error(`队伍切换失败，可能处于联机模式或其他不可切换状态`);
        await genshin.returnMainUi();
    }
}

/**
 * 通用找图/找RO并可选点击（支持单图片文件路径、单RO、图片文件路径数组、RO数组）
 * @param {string|string[]|RecognitionObject|RecognitionObject[]} target
 * @param {boolean}  [doClick=true]                是否点击
 * @param {number}   [timeout=3000]                识别时间上限（ms）
 * @param {number}   [interval=50]                 识别间隔（ms）
 * @param {number}   [retType=0]                   0-返回布尔；1-返回 Region 结果
 * @param {number}   [preClickDelay=50]            点击前等待
 * @param {number}   [postClickDelay=50]           点击后等待
 * @returns {boolean|Region}  根据 retType 返回是否成功或最终 Region
 */
async function findAndClick(target,
    doClick = true,
    timeout = 3000,
    interval = 50,
    retType = 0,
    preClickDelay = 50,
    postClickDelay = 50) {
    try {
        // 1. 统一转成 RecognitionObject 数组
        let ros = [];
        if (Array.isArray(target)) {
            ros = target.map(t =>
                (typeof t === 'string')
                    ? RecognitionObject.TemplateMatch(file.ReadImageMatSync(t))
                    : t
            );
        } else {
            ros = [(typeof target === 'string')
                ? RecognitionObject.TemplateMatch(file.ReadImageMatSync(target))
                : target];
        }

        const start = Date.now();
        let found = null;

        while (Date.now() - start <= timeout) {
            const gameRegion = captureGameRegion();
            try {
                // 依次尝试每一个 ro
                for (const ro of ros) {
                    const res = gameRegion.find(ro);
                    if (!res.isEmpty()) {          // 找到
                        found = res;
                        if (doClick) {
                            await sleep(preClickDelay);
                            res.click();
                            await sleep(postClickDelay);
                        }
                        break;                     // 成功即跳出 for
                    }
                }
                if (found) break;                  // 成功即跳出 while
            } finally {
                gameRegion.dispose();
            }
            await sleep(interval);                 // 没找到时等待
        }

        // 3. 按需返回
        return retType === 0 ? !!found : (found || null);

    } catch (error) {
        log.error(`执行通用识图时出现错误：${error.message}`);
        return retType === 0 ? false : null;
    }
}

//等待主界面状态
async function waitForMainUI(requirement, timeOut = 60 * 1000) {
    log.info(`等待至多${timeOut}毫秒`)
    const startTime = Date.now();
    let logcount = 0;
    while (Date.now() - startTime < timeOut) {
        const mainUIState = await isMainUI();
        logcount++;
        if (mainUIState === requirement) return true;
        const elapsed = Date.now() - startTime;
        const min = Math.floor(elapsed / 60000);
        const sec = Math.floor((elapsed % 60000) / 1000);
        const ms = elapsed % 1000;
        if (logcount >= 50) {
            logcount = 0;
            log.info(`已等待 ${min}分 ${sec}秒 ${ms}毫秒`);
        }
        await sleep(200);
    }
    log.error("超时仍未到达指定状态");
    return false;
}

//检查是否在主界面
async function isMainUI() {
    // 修改后的图像路径
    const imagePath = "assets/RecognitionObject/MainUI.png";
    // 修改后的识别区域（左上角区域）
    const xMin = 0;
    const yMin = 0;
    const width = 150; // 识别区域宽度
    const height = 150; // 识别区域高度
    let template = file.ReadImageMatSync(imagePath);
    let recognitionObject = RecognitionObject.TemplateMatch(template, xMin, yMin, width, height);

    // 尝试次数设置为 5 次
    const maxAttempts = 5;

    let attempts = 0;
    while (attempts < maxAttempts) {
        try {

            let gameRegion = captureGameRegion();
            let result = gameRegion.find(recognitionObject);
            gameRegion.dispose();
            if (result.isExist()) {
                //log.info("处于主界面");
                return true; // 如果找到图标，返回 true
            }
        } catch (error) {
            log.error(`识别图像时发生异常: ${error.message}`);

            return false; // 发生异常时返回 false
        }
        attempts++; // 增加尝试次数
        await sleep(250); // 每次检测间隔 250 毫秒
    }
    return false; // 如果尝试次数达到上限或取消，返回 false
}

//获取联机世界的当前玩家标识
let playerTemplates;
function playerSignOnFrame(frame) {
    if (!playerTemplates) playerTemplates = [0,1,2,3,4].map(p => {
        const template = RecognitionObject.TemplateMatch(
            file.ReadImageMatSync('assets/RecognitionObject/' + p + 'P.png'), 200, 10, 400, 70);
        template.Threshold = 0.95;
        template.InitTemplate();
        return template;
    });
    return playerTemplates.findIndex(template => frame.Find(template).isExist());
}

async function getPlayerSign() {
    for (let i = 0; i < 10; i++) {
        await genshin.returnMainUi();
        await sleep(500);
        moveMouseTo(1555, 860);
        const frame = captureGameRegion();
        try {
            const sign = playerSignOnFrame(frame);
            if (sign >= 0) return sign;
        } finally { frame.dispose(); }
    }
    log.warn('未识别到队伍编号，不能当作已离场');
    return -1;
}

async function findTotalNumber() {
    await genshin.returnMainUi();
    await sleep(1000);
    await keyPress("F2");
    await sleep(2000);

    // 使用全局定义的模板

    moveMouseTo(1555, 860); // 防止鼠标干扰
    const gameRegion = captureGameRegion();
    await sleep(200);

    let count = 1; // 先算上自己

    // 依次匹配 2P
    if (gameRegion.Find(kick2pRo).isExist()) {
        log.info("发现 2P");
        count++;
    }

    // 依次匹配 3P
    if (gameRegion.Find(kick3pRo).isExist()) {
        log.info("发现 3P");
        count++;
    }

    // 依次匹配 4P
    if (gameRegion.Find(kick4pRo).isExist()) {
        log.info("发现 4P");
        count++;
    }

    gameRegion.dispose();

    log.info(`当前联机世界玩家总数（含自己）：${count}`);
    return count;
}

async function readFolder(folderPath, ext = '') {
    // 统一后缀格式：确保前面有一个点，且全小写
    const targetExt = ext ? (ext.startsWith('.') ? ext : `.${ext}`).toLowerCase() : '';

    const folderStack = [folderPath];
    const files = [];

    while (folderStack.length > 0) {
        const currentPath = folderStack.pop();
        const filesInSubFolder = file.ReadPathSync(currentPath); // 同步读取当前目录
        const subFolders = [];

        for (const filePath of filesInSubFolder) {
            if (file.IsFolder(filePath)) {
                subFolders.push(filePath);          // 子目录稍后处理
            } else {
                // 后缀过滤
                if (targetExt) {
                    const fileExt = filePath.toLowerCase().slice(filePath.lastIndexOf('.'));
                    if (fileExt !== targetExt) continue;
                }

                const fileName = filePath.split('\\').pop();
                const folderPathArray = filePath.split('\\').slice(0, -1);
                files.push({ fullPath: filePath, fileName, folderPathArray });
            }
        }

        // 保持同层顺序，reverse 后仍按原顺序入栈
        folderStack.push(...subFolders.reverse());
    }

    return files;
}

(async () => { await runJar(); })();
