const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const dir = path.join(__dirname,'../js/ArtifactsJarRaiding');
const read = name => fs.readFileSync(path.join(dir,name),'utf8');
const json = name => JSON.parse(read(name));
const code = read('main.js');

function script(extra = {}) {
  const context = vm.createContext({
    log:{ warn(){}, info(){} }, settings:{}, file:{ ReadImageMatSync:name=>name },
    RecognitionObject:{TemplateMatch:name=>name}, ...extra
  });
  vm.runInContext(code.slice(0,code.lastIndexOf('(async () =>')),context);
  return context;
}

test('至冬十二段原样回拼，保留路线信息、角色和同步点，两次同坐标传送分开',()=>{
  const hashes = [
    '04de590d9b33d3d80f88c06a86ebb2b890a9b2fefdd8009cfd08e5c592ae1c57',
    '35df6fd69070251b044e32b02802492044133fd0d373cc4eec9dc147c193eb1c',
    '3434620c61ef1655d51edc852cad3172195c5b3bd319d8c7c69a4c1320e74a12',
    'd40e88d7116aabb6c32375c3eecde04e46fc474418bdc4d8ecb62bab66eb2ce1',
    '6100f534a39db0dae669144097c388e5bee2e4810bc11793290124c83bc21b79'
  ];
  for(const [i,parts] of [[1,2,3,4,5],[1,2],[3],[4,5],[6,7]].entries()) {
    const files = parts.map(n=>json('assets/'+(i?'执行':'激活')+'/'+n+'.json'));
    for(const file of files) {
      assert.equal(file.positions[0].type,'teleport');
      assert.equal(file.positions.filter(p=>p.type==='teleport').length,1);
      assert.deepEqual(file.info,files[0].info);
    }
    const full = {...files[0],positions:files.flatMap(file=>file.positions)};
    assert.equal(crypto.createHash('sha256').update(JSON.stringify(full)).digest('hex'),hashes[i]);
    const filesInBulk = [
      '激活/7至冬额外激活CD.json',
      '执行/07【额外】至冬-旧基捷城西盗罐者6.json',
      '执行/08【额外】至冬-旧基捷城东盗罐者17.json',
      '执行/09【额外】至冬-旧基捷城东北盗罐者6.json',
      '执行/10【额外】至冬-旧基捷城西南盗罐者5.json'
    ];
    assert.deepEqual(json('../AAA-Artifacts-Bulk-Supply/assets/ArtifactsPath/额外/至冬额外/'+filesInBulk[i]),full);
  }
  for(const [,file] of code.matchAll(/['"](assets\/RecognitionObject\/[^"']+\.png)['"]/g)) assert.ok(read(file).length);
});

test('仅激活按北京时间、跨日、间隔到点出窗、零历史和无效时段',()=>{
  const {nextActivation,activationWindows}=script();
  const t = value=>Date.parse('2026-12-'+value+':00+08:00');
  assert.equal(nextActivation(t('21T09:59'),t('20T09:59'),1,activationWindows('06:00-10:00')),t('22T06:00'));
  assert.equal(nextActivation(t('21T11:58'),0,1,activationWindows('8-11')),t('21T11:58'));
  assert.equal(nextActivation(t('21T11:58'),0,1,activationWindows('08:00-11:00,22:00-02:00')),t('21T22:00'));
  assert.equal(nextActivation(t('21T01:00'),0,1,activationWindows('22:00-02:00')),t('21T01:00'));
  assert.throws(()=>activationWindows('1-26'));
  assert.throws(()=>activationWindows('23:99-08:00'));
});

test('仅激活再次查询，五段全成才登记，失败与取消均不写成功',async()=>{
  for (const end of ['成功','失败','取消','空段','非传送']) {
    const calls=[],posts=[];
    const ctx=script({genshin:{uid:async()=>123456789}});
    ctx.call=async(_,action)=>{calls.push(action);return {lastStart:0};};
    ctx.readJson=name=> {
      const data = json(name);
      if(end==='空段' && name.endsWith('3.json')) data.positions=[];
      if(end==='非传送' && name.endsWith('3.json')) data.positions[0].type='path';
      return data;
    };
    ctx.runPathPart=async segment=>{
      if (segment.positions[0].id!==9) return true;
      if(end==='取消') throw Error('A task was canceled.');
      return end==='成功';
    };
    ctx.post=async(_,data)=>posts.push(data);
    if(end==='成功') await ctx.activate('123456789');
    else await assert.rejects(ctx.activate('123456789'));
    assert.deepEqual(calls,['query','query']);
    assert.equal(posts.length,Number(end==='成功'));
  }
});

test('获得提示按完整名称和连续观测判断，排除残留、按键、满包、非目标及旧行下移',()=>{
  const scan=script().detector();
  assert.equal(scan(['获得','冒险家头带 × 1']),undefined);
  for(const lines of [['游医的药壶'],['获得','冒险家的经验 ×1'],['获得','摩拉 ×600','冒险家头带 ×1'],
      ['获得','背包已满','幸运儿绿花'],['获得','摩拉 ×600']]) {
    assert.equal(scan(lines),undefined);
    assert.equal(scan(lines),undefined);
  }
  assert.equal(scan(['获得','游医的枭羽 ×1']),undefined);
  assert.equal(scan(['获得','游医的枭羽 ×1']),'游医的枭羽');
});

test('自动莫酱盗罐上线与联机等待同批，先等旧批签收',async()=>{
  const writes=[];
  let previous=true;
  await vm.runInNewContext(read('../AutoMojang/main.js'), {
    settings:{roomType:'盗罐',param1:'甲',param2:'123456789',param3:'罐',hostOnly:true,waitDragon:'联机等待'},
    genshin:{uid:async()=>123456789},log:{info(){},error(m){throw Error(m);}},
    sleep:async()=>{ previous=false; },
    file:{ReadTextSync:()=>previous?'{"command":"online"}':'{}',WriteTextSync(_,value){writes.push(JSON.parse(value));}}
  });
  assert.equal(previous,false);
  assert.equal(writes.length,1);
  assert.equal(writes[0].command,'online');
  assert.equal(writes[0].params.hostOnly,true);
  assert.equal(writes[0]['command*'],'start-dragon');
  assert.equal(writes[0]['params*'].dragonName,'联机等待');
});

test('无标题的旧目标行不能配上新摩拉，新增第二行需要同段连续确认',()=>{
  const scan=script().detector();
  const old=['游医的药壶'];
  const mixed=['获得','摩拉 ×600',...old];
  for(const lines of [[],old,old,mixed,mixed]) assert.equal(scan(lines),undefined);
  const more=['获得',...old,...mixed.slice(1)];
  assert.equal(scan(more,1),undefined);
  assert.equal(scan(more,2),undefined);
  assert.equal(scan(more,2),old[0]);
});

test('脚本只在明确签收后写入下一件，读空、仍在途和写失败都不算送达',async()=>{
  const ctx=script({sleep:async()=>{}});
  let reads=0,writes=0;
  ctx.file.ReadTextSync=()=>['','{"requestId":"old"}','{}'][reads++] ?? '{}';
  ctx.file.WriteTextSync=()=>++writes>1;
  await assert.rejects(ctx.post('jar-proof.json',{}),/写入失败/);
  assert.deepEqual([reads,writes],[3,1]);
  ctx.file.ReadTextSync=()=>'';
  await assert.rejects(ctx.post('jar-proof.json',{}),/尚未签收/);
  assert.equal(writes,1);
});

const turn=()=>new Promise(resolve=>setImmediate(resolve));
function simulatedRide(player=3) {
  let world=0, picking=false;
  const actions=[], writes=[], phases=[];
  const members=['甲','乙','丙','丁'].map((username,i)=>({username,uid:'10000000'+i,position:String(i+1)}));
  const match={myPosition:String(player),teamMembers:members,placeholderChannel:'ch',
    onlineInfo:{roomType:'jar',uid:members[player-1].uid,route:'winter-1',rideIdentifier:'ride'}};
  const jar={phase:'entering', entryUntil:Date.now()+600000,stages:[], expires:Date.now()+5400000};
  const ctx=script({
    setGameMetrics(){},sleep:turn,log:{warn(){},info(){},error(){}},
    genshin:{returnMainUi(){},uid:()=>match.onlineInfo.uid,clearPartyCache(){}},
    dispatcher:{
      AddTrigger(timer){assert.equal(picking,false);picking=true;phases.push(timer.name);},
      ClearAllTriggers(){assert.equal(picking,true);picking=false;phases.push('clear');}
    },
    RealtimeTimer:class{constructor(name){this.name=name;}},
    captureGameRegion:()=>({dispose(){},findMulti:()=>[]})
  });
  ctx.RecognitionObject.ocr=()=>0;
  ctx.readJson=name=>name==='匹配信息.json'?match:json(name);
  ctx.realPost=ctx.post;
  ctx.post=async(_,data)=>{ writes.push(data);actions.push(data.command || data.action); };
  ctx.getPlayerSign=ctx.playerSignOnFrame=()=>world;
  ctx.autoEnter=async(opts,cb)=>{world=player;cb(player);return true;};
  ctx.collectHostEvidence=()=>({enteredUids:members.slice(1).map(m=>m.uid),missingUids:[]});
  ctx.switchPartyIfNeeded=()=>{};
  ctx.waitForMainUI=()=>true;
  ctx.call=async(info,action,fields)=>{
    assert.equal(picking,false);
    actions.push(action);
    if(action==='host'||action==='entered') jar.phase='running';
    if(action==='ready'||action==='skip') jar.stages.push({release:action==='ready'?[info.uid]:[]});
    if(action==='finish'||action==='handoff') jar.phase='ended';
    return {jar};
  };
  ctx.leaveTeam=()=>{world=0;actions.push('leave');};
  ctx.runPathPart=async(_,points)=>{
    const teleport=points[0].type==='teleport';
    assert.equal(picking,!teleport);
    phases.push(teleport?'tp':'run');
    return true;
  };
  return {ctx,match,jar,writes,phases,actions,setWorld:value=>{world=value;}};
}

test('跟跑地主和队员只在七段放行期间启用拾取，跳段不捡，成功、失败和取消都释放',async()=>{
  for(const player of [1,3]) {
    const {ctx,phases,actions}=simulatedRide(player);
    await ctx.runJar();
    assert.deepEqual(phases,Array(7).fill(['tp','AutoPick','run','clear']).flat());
    assert.equal(actions.filter(a=>a==='done').length,7);
    assert.deepEqual(Object.keys(ctx.settings),[]);
  }
  for(const result of ['skip','error','cancel']) {
    const {ctx,phases,actions}=simulatedRide();
    const original=ctx.runPathPart;
    ctx.runPathPart=async(path,points)=>{
      await original(path,points);
      if(result==='skip') return false;
      if(points[0].type==='teleport') return true;
      throw Error(result==='cancel'?'A task was canceled.':'模拟路径异常');
    };
    if(result==='cancel') await assert.rejects(ctx.runJar(),/canceled/);
    else await ctx.runJar();
    assert.deepEqual(phases,result==='skip'?Array(7).fill('tp'):['tp','AutoPick','run','clear']);
    assert.equal(actions.includes('jar-returned'),result!=='cancel');
  }
});

test('盗罐 JS 自行设置每日有效目标和同一条日常，入场取消也交一次，未回到单人不交',async()=>{
  const defaults=Object.fromEntries(json('settings.json').map(x=>[x.name,x.default]));
  assert.equal(defaults.autoReonline,'6');
  assert.equal(defaults.waitingOneDragon,'');
  for (const [value,expected] of [[undefined,6],['',6],[' 4 ',4],['0',0],[0,0],['7',0],['-1',0],['3.5',0]]) {
    const {ctx,writes,actions,match}=simulatedRide();
    Object.assign(ctx.settings,{autoReonline:value,waitingOneDragon:' 联机等待 '});
    await ctx.runJar();
    const ret=writes.filter(p=>p.command==='jar-returned');
    assert.equal(ret.length,1);
    assert.ok(actions.indexOf('left')<actions.indexOf('jar-returned'));
    assert.equal(ret[0].params.autoReonline,expected);
    assert.equal(ret[0].params.waitingOneDragon,'联机等待');
    assert.equal(ret[0].params.rideId,'ride');
    assert.equal(ret[0].params.uid,match.onlineInfo.uid);
  }
  for (const fail of [true,false]) {
    const {ctx,writes,jar}=simulatedRide();
    ctx.settings.autoReonline='4';
    ctx.autoEnter=async()=>{jar.phase='cancelled';return false;};
    if(fail) {
      ctx.leaveTeam=()=>{throw Error('还在联机');};
      await assert.rejects(ctx.runJar(),/还在联机/);
    } else await ctx.runJar();
    assert.deepEqual(writes.filter(p=>p.command==='jar-returned').map(p=>p.params.autoReonline),fail?[]:[4]);
  }
  const {ctx,writes}=simulatedRide();
  ctx.settings.mode='仅激活';
  ctx.activate=()=>{};
  await ctx.runJar();
  assert.equal(writes.length,0);
});

test('强制盗罐只向实际队员发放行，地主按真实人数接人，普通车短名单拒绝',async()=>{
  for(const n of [2,3]) {
    for(const player of [1,n]) {
      const {ctx,match,jar,actions}=simulatedRide(player);
      match.teamMembers.length=n;
      jar.forcedSeats=n;
      const enter=ctx.autoEnter;
      ctx.autoEnter=(config,cb)=>{
        assert.equal(config.maxEnterCount,n-1);
        assert.deepEqual([config.nameToPermit1,config.nameToPermit2,config.nameToPermit3].filter(Boolean),
          match.teamMembers.slice(1).map(m=>m.username));
        return enter(config,cb);
      };
      ctx.collectHostEvidence=()=>({enteredUids:match.teamMembers.slice(1).map(m=>m.uid),missingUids:[]});
      await ctx.runJar();
      assert.equal(actions.filter(a=>a==='done').length,7);
      assert.equal(actions.at(-1),'jar-returned');
    }
  }
  for(const forcedSeats of [undefined,3]) {
    const {ctx,match,jar,actions}=simulatedRide(1);
    jar.forcedSeats=forcedSeats;
    match.teamMembers.length=2;
    await assert.rejects(ctx.runJar(),/人数与服务端不符/);
    assert.deepEqual(actions,['jar-declare','poll']);
  }
});

test('强制盗罐地主独跑仅在单人世界放行，不跟跑直接收尾，均不进接人或桌面接管',async()=>{
  for(const hostOnly of [true,false]) {
    const {ctx,match,jar,actions,phases,writes}=simulatedRide(1);
    match.teamMembers.length=1;
    match.onlineInfo.hostOnly=hostOnly;
    ctx.settings.finishDragon='地主接管';
    ctx.settings.energySavingKey='F1';
    jar.forcedSeats=1;
    ctx.autoEnter=ctx.collectHostEvidence=()=>assert.fail('单人不能接人或开 F2');
    const call=ctx.call;
    ctx.call=async(info,action,fields)=>{
      const ret=await call(info,action,fields);
      if(hostOnly&&action==='host') jar.phase='ended';
      return ret;
    };
    await ctx.runJar();
    assert.equal(actions.filter(a=>a==='done').length,hostOnly?0:7);
    assert.equal(phases.filter(a=>a==='AutoPick').length,hostOnly?0:7);
    assert.equal(writes[0].params.dragonName,'');
    assert.equal(actions.some(a=>['proof','jar-ready','handoff'].includes(a)),false);
    assert.equal(actions.at(-1),'jar-returned');
  }
});

test('只当地主先等全员入场再交接，不跑图，不启用拾取',async()=>{
  const {ctx,match,actions,phases}=simulatedRide(1);
  match.onlineInfo.hostOnly=true;
  ctx.settings.finishDragon='地主收尾';
  await ctx.runJar();
  assert.deepEqual(phases,[]);
  assert.deepEqual(actions,['jar-declare','poll','host','jar-ready','handoff','leave','jar-returned']);
});

test('传送后回到单人立即结束本车，未知联机标记不算退出或获得',async()=>{
  const {ctx,phases,writes,setWorld}=simulatedRide();
  const original=ctx.runPathPart;
  ctx.runPathPart=async(...args)=>{await original(...args);setWorld(0);return true;};
  await ctx.runJar();
  assert.deepEqual(phases,['tp']);
  assert.equal(writes.some(row=>row.action==='proof'),false);
  const state={member:true,detector:true,scan:()=>{throw Error('不能识别');}};
  setWorld(-1);
  await ctx.observeLoot({},state,1);
  assert.equal(state.left,undefined);
  assert.equal(state.detector,true);
});

test('取图异常或证据首次写入失败不得抢在路径前离场，证据重送保留车次、段号和事件号',async()=>{
  for(const failure of ['capture','write','disconnect']) {
    const {ctx,actions,phases,setWorld}=simulatedRide();
    let release, ticks=0;
    const held=new Promise(resolve=>{release=resolve;});
    const original=ctx.runPathPart;
    const attempts=[];
    const post=ctx.post;
    ctx.post=async(name,data)=>{
      if(data.action==='proof'){
        attempts.push(data);
        if(attempts.length===1) throw Error('写入失败');
      }
      return post(name,data);
    };
    ctx.runPathPart=async(...args)=>{
      await original(...args);
      if(phases.length!==3) return true;
      ctx.captureGameRegion=()=>{
        ticks++;
        if(failure==='capture') throw Error('取图失败');
        if(failure==='disconnect' && ticks>1) setWorld(0);
        return {dispose(){},findMulti:()=>[{text:'获得'},{text:'游医的药壶'}]};
      };
      await held;
      actions.push('path-end');
      return true;
    };
    const task=ctx.runJar();
    for(let i=0;i<8;i++) await turn();
    assert.ok(ticks>0);
    assert.equal(actions.includes('finish'),false);
    if(failure==='disconnect') assert.equal(phases.at(-1),'clear');
    release();
    await task;
    assert.ok(actions.indexOf('path-end')<actions.indexOf('finish'));
    assert.ok(actions.indexOf('finish')<actions.indexOf('leave'));
    assert.equal(attempts.length,failure==='write'?2:0);
    if(attempts.length) {
      assert.equal(attempts[0].rideId,'ride');
      assert.equal(attempts[0].stage,1);
      assert.equal(attempts[0].requestId,attempts[1].requestId);
    }
  }
});

test('证据文件未签收或暂时读空，仍按帧核对世界并在退队或路径结束时立即停捡',async()=>{
  for(const mode of ['未签收','读空','正常结束']) {
    const {ctx,phases,setWorld}=simulatedRide();
    ctx.post=ctx.realPost;
    setWorld(3);
    let release;
    const held=new Promise(resolve=>{release=resolve;});
    const state={member:true,detector:true,scan:ctx.detector()};
    state.scan([]);
    ctx.runPathPart=async()=>held;
    ctx.captureGameRegion=()=>({dispose(){},findMulti:()=>[{text:'获得'},{text:'游医的药壶'}]});
    ctx.file.ReadTextSync=()=>mode==='读空'?'':'{"old":true}';
    let writes=0;
    ctx.file.WriteTextSync=()=>{writes++;return true;};
    const task=ctx.runWithObserver({rideId:'车一'},state,json('assets/执行/1.json'),1);
    for(let i=0;i<4;i++) await turn();
    const pending=state.pending;
    if(mode==='正常结束') release(true);
    else setWorld(0);
    for(let i=0;i<3;i++) await turn();
    const beforeCleanup=phases.slice();
    release(true);
    await task;
    assert.equal(pending?.rideId,'车一');
    assert.deepEqual(beforeCleanup,['AutoPick','clear']);
    assert.equal(writes,0);
    assert.equal(state.pending,pending);
    ctx.file.ReadTextSync=()=>'{}';
    await ctx.submitProof(state,true);
    assert.equal(writes,1);
    assert.equal(state.proof,'游医的药壶');
  }
});

test('初始基准、上一段结束或跳段后转为单人，都不会再发下一次传送',async()=>{
  for (const phase of ['baseline','done','skip']) {
    const {ctx,actions,phases,setWorld}=simulatedRide();
    const call=ctx.call;
    ctx.call=async(...args)=>{
      const result=await call(...args);
      if(args[1]===phase) setWorld(0);
      return result;
    };
    if(phase==='baseline') ctx.playerSignOnFrame=()=>{setWorld(0);return 0;};
    if(phase==='skip') ctx.runPathPart=async()=>{phases.push('tp');return false;};
    await ctx.runJar();
    assert.equal(phases.filter(v=>v==='tp').length,Number(phase!=='baseline'));
    assert.equal(actions.at(-1),'jar-returned');
  }
});

test('一帧或多帧联机标识未知中断候选，恢复后重新连续两次才可成证',async()=>{
  for(const missed of [1,3]) {
    const {ctx,setWorld,writes}=simulatedRide();
    const state={member:true,detector:true,scan:ctx.detector()};
    state.scan([]);
    ctx.captureGameRegion=()=>({dispose(){},findMulti:()=>[{text:'获得'},{text:'游医的药壶'}]});
    setWorld(3);
    await ctx.observeLoot({},state,1);
    setWorld(-1);
    for(let i=0;i<missed;i++) await ctx.observeLoot({},state,1);
    setWorld(3);
    await ctx.observeLoot({},state,1);
    assert.equal(writes.length,0);
    await ctx.observeLoot({},state,1);
    assert.equal(writes.length,1);
  }
});

test('未确认的候选随新摩拉重现仍属旧行，数量增加才算新增',()=>{
  for(const gap of ['空读','未知','连续']) {
    const scan=script().detector();
    scan([]);
    scan(['获得','游医的药壶 ×1']);
    if(gap==='空读') scan([]);
    if(gap==='未知') scan.interrupt();
    const old=['获得','摩拉 ×600','游医的药壶'];
    assert.equal(scan(old),undefined);
    assert.equal(scan(old),undefined);
    const next=['获得','游医的药壶',...old.slice(1)];
    assert.equal(scan(next),undefined);
    assert.equal(scan(next),'游医的药壶');
  }
});

test('自动莫酱旧指令暂时读空不覆盖盗罐组合，明确签收或首次创建均能写团购和一条龙',async()=>{
  for(const commandType of ['自动上线','启动一条龙']){
    for(const mode of ['已有件','未创建','明确签收']){
      const writes=[],errors=[];
      let n=0;
      await vm.runInNewContext(read('../AutoMojang/main.js'),{
        settings:{commandType,param1:'甲',param2:'123456789',param3:'团购',param4:true},
        log:{info(){},error(msg){errors.push(msg);}},sleep:async()=>{},
        file:{IsExists:()=>mode!=='未创建',ReadTextSync:()=>!n++?'':mode==='明确签收'?'{}':'{"batchId":"仍待签收"}',
          WriteTextSync:(_,s)=>{writes.push(JSON.parse(s));return true;}}
      });
      assert.equal(writes.length,Number(mode!=='已有件'));
      assert.equal(errors.length,Number(mode==='已有件'));
      if(writes.length) assert.deepEqual(writes[0].params,commandType==='自动上线'?
        {username:'甲',uid:'123456789',room:'团购',notHost:true}:{dragonName:'甲'});
    }
  }
});

test('盗罐原证据文件长期占用时，离场前后只移交原车已确认事件，正常末段也不丢',async()=>{
    for(const mode of ['转单人','第七段','收尾观察','持续写失败','用户取消']) {
        const {ctx,phases,actions,setWorld}=simulatedRide();
        const route=ctx.runPathPart, call=ctx.call, post=ctx.post;
        const attempts=[], transfers=[];
        let see=false, left=false, afterLeave=0, blocked=0;
        ctx.captureGameRegion=()=>{
            if(left) afterLeave++;
            return {dispose(){},findMulti:()=>see?[{text:'获得'},{text:'游医的药壶'}]:[]};
        };
        ctx.post=async(name,data,wait)=>{
            if(name!=='jar-proof.json') return post(name,data);
            attempts.push(data);
            if(wait!==false) blocked++;
            if(mode==='转单人') setWorld(0);
            if(mode==='持续写失败') throw Error('写入失败');
            if(mode==='用户取消') throw Error('A task was canceled.');
            return false;
        };
        ctx.runPathPart=async(...args)=>{
            await route(...args);
            const stage=phases.filter(s=>s==='run').length;
            if(phases.at(-1)==='run' && stage===(mode==='转单人'?1:7) && mode!=='收尾观察') {
                see=true;
                for(let i=0;i<6&&!attempts.length;i++) await turn();
            }
            return true;
        };
        ctx.call=async(info,action,fields)=>{
            if(action==='finish'&&mode==='收尾观察') see=true;
            if(fields?.pendingProof) transfers.push({action,proof:fields.pendingProof});
            return call(info,action,fields);
        };
        const leave=ctx.leaveTeam;
        ctx.leaveTeam=()=>{left=true;return leave();};
        if(mode==='用户取消') {
            await assert.rejects(ctx.runJar(),/canceled/);
            assert.equal(transfers.length,0);
            assert.equal(actions.includes('jar-returned'),false);
        } else {
            await ctx.runJar();
            assert.equal(transfers.length,1,mode);
            assert.equal(transfers[0].action,mode==='收尾观察'?'left':'finish');
            assert.equal(transfers[0].proof,attempts[0]);
            assert.equal(transfers[0].proof.rideId,'ride');
            assert.equal(transfers[0].proof.stage,mode==='转单人'?1:7);
            assert.equal(transfers[0].proof.uid,'100000002');
            assert.equal(actions.at(-1),'jar-returned');
        }
        assert.equal(afterLeave,0);
        assert.equal(blocked,0);
        assert.equal(phases.at(-1),'clear');
    }
});
