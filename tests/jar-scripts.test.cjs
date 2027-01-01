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
    if(!i) assert.deepEqual(json('../AAA-Artifacts-Bulk-Supply/assets/至冬盗罐激活.json'),full);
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
  for (const end of ['成功','失败','取消']) {
    const calls=[],posts=[];
    const ctx=script({genshin:{uid:async()=>123456789}});
    ctx.call=async(_,action)=>{calls.push(action);return {lastStart:0};};
    ctx.readJson=name=>name;
    ctx.runPathPart=async name=>{
      if (!name.endsWith('5.json')) return true;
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
