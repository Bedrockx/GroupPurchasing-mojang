const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const client = path.join(__dirname, '..', 'client');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mojang-build-test-'));
    t.after(() => {
        assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
        assert.match(path.basename(root), /^mojang-build-test-[A-Za-z0-9]+$/);
        fs.rmSync(root, { recursive:true, force:true, maxRetries:3 });
    });
    const src = path.join(root, '客户端 [本机] & 测试'), other = path.join(root, '调用目录');
    fs.mkdirSync(src);
    fs.mkdirSync(other);
    for (const file of ['clean-build.cjs','build.bat','package-full.bat','package-update.bat']) {
        fs.copyFileSync(path.join(client,file),path.join(src,file));
    }
    fs.writeFileSync(path.join(src,'package.json'),'{}');
    const put = (base,name) => {
        const file = path.join(base,name);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,'模拟文件');
        return file;
    };
    return {src,other,put};
}

for (const script of ['build','package-full','package-update']) {
    test(script + ' 从其他目录调用时仅处理自身目录内的输出', {skip:process.platform!=='win32'}, t => {
        const {src,other,put} = fixture(t);
        const targets = ['mojang/data.txt','dist/data.txt'].map(name=>put(other,name));
        const stale = put(src,script==='build'?'dist/stale.txt':'mojang/stale.txt');
        fs.writeFileSync(path.join(src,'npm.cmd'),'@echo off\r\necho ok>built.txt\r\nexit /b 0\r\n');
        for (const file of ['dist/win-unpacked/mojang.exe','dist/win-unpacked/resources/app.asar',
            'dist/win-unpacked/resources/mojang-process-query.exe','updater.ps1','modelUser/sample.json']) put(src,file);
        // 只运行临时副本，npm 由同目录的替身处理，不启动真实构建或安装。
        const result = spawnSync('cmd.exe',['/d','/c','call "'+path.join(src,script+'.bat')+'"'],{
            cwd:other, windowsHide:true, windowsVerbatimArguments:true, input:'\r\n', timeout:15000
        });
        assert.ifError(result.error);
        assert.equal(result.status,0,result.stdout.toString()+result.stderr.toString());
        for (const target of targets) assert.equal(fs.readFileSync(target,'utf8'),'模拟文件');
        assert.equal(fs.existsSync(stale),false);
        const expected = script==='build' ? 'built.txt' : 'mojang/resources/app.asar';
        assert.ok(fs.existsSync(path.join(src,expected)));
        if (script !== 'build') assert.ok(fs.existsSync(path.join(src,'mojang/resources/mojang-process-query.exe')));
    });
}

test('只读查询组件在临时目录核对同用户、不同用户、空表和双目标', {skip:process.platform!=='win32'}, t => {
    const {src,other}=fixture(t);
    const hook = require(path.join(client,'package.json')).build.afterPack;
    const helper = 'mojang-process-query.exe';
    const absent = 'mojang-absent-' + process.pid + '.exe';
    // 只查询临时程序自身。另一用户使用人工 SID 比对，不操作用户现场。
    const source = fs.readFileSync(path.join(client,'ProcessSnapshot.cs'),'utf8')
        .replace('BetterGI.exe',helper).replace('YuanShen.exe',absent)
        .replace('if (!Owns(current, process)) continue;', 'if (!Owns(Environment.GetEnvironmentVariable("MOJANG_TEST_OTHER") == "1" ? new SecurityIdentifier(WellKnownSidType.NullSid, null) : current, process)) continue;');
    assert.doesNotMatch(source,/BetterGI\.exe|YuanShen\.exe/);
    fs.writeFileSync(path.join(src,'ProcessSnapshot.cs'),source);
    fs.copyFileSync(path.join(client,hook),path.join(src,hook));
    require(path.join(src,hook))({appOutDir:other});
    const file = path.join(other,'resources',helper);
    const run = (mode,foreign=false,caller=process.pid) => {
        const r=spawnSync(file,[String(caller),mode],{windowsHide:true,encoding:'utf8',timeout:5000,
            env:{...process.env,MOJANG_TEST_OTHER:foreign?'1':'0'}});
        assert.ifError(r.error);
        return {pid:r.pid,code:r.status,out:r.stdout.trim()};
    };
    const own=run(helper);
    assert.equal(own.code,0);
    assert.match(own.out,new RegExp('^OK:'+process.pid+':1:'+own.pid+':\\d{13}$'));
    assert.equal(run('both').out,'PAIR:'+process.pid+':1:0');
    assert.equal(run(absent).out,'OK:'+process.pid+':0:');
    assert.equal(run(helper,true).out,'OK:'+process.pid+':0:');
    assert.equal(run('both',true).out,'PAIR:'+process.pid+':0:0');
    const invalid=run(absent,false,2147483647);
    assert.notEqual(invalid.code,0);
    assert.equal(invalid.out,'');
    assert.notEqual(run('任意程序.exe').code,0);
});

test('正式构建复制同一个查询组件到更新目录，缺少组件时停止', t => {
    const {src,other,put}=fixture(t);
    const vm=require('node:vm');
    const pack=fs.readFileSync(path.join(client,'../packaging/pack.cjs'),'utf8');
    // 只演练目录复制。替代构建、读取 Git 和生成 ZIP 的操作。
    const fromClient = () => ({});
    fromClient.resolve = () => '模拟构建器';
    const build = vm.runInNewContext(pack.slice(pack.indexOf('function copy('),pack.indexOf('function publishPackages(')) + '\nbuildPackages',
        {fs,path,process,repo:src,client:src,group:'模拟团购',fromClient,execFileSync(){},makeZip(){},
            trackedFiles:first=>first==='client/updater.ps1'?['client/updater.ps1','client/modelUser/a.json']:
                first==='模拟团购/manifest.json'?['模拟团购/manifest.json','模拟团购/main.js','模拟团购/settings.json','模拟团购/README.md','模拟团购/assets/a.json']:[]});
    for(const file of ['client/updater.ps1','client/modelUser/a.json','模拟团购/main.js','模拟团购/settings.json','模拟团购/README.md','模拟团购/assets/a.json']) put(src,file);
    fs.writeFileSync(put(src,'模拟团购/manifest.json'),JSON.stringify({main:'main.js',settings_ui:'settings.json',version:'测试'}));
    put(other,'build/win-unpacked/mojang.exe');
    put(other,'build/win-unpacked/resources/app.asar');
    const run = () => build(other,path.join(other,'ready'),'');
    assert.throws(run,/mojang-process-query/);
    put(other,'build/win-unpacked/resources/mojang-process-query.exe');
    assert.equal(run(),'测试');
    assert.equal(fs.readFileSync(path.join(other,'desktop-update/resources/mojang-process-query.exe'),'utf8'),'模拟文件');
});

test('构建输入缺失、输出是链接或类型非法时保留目录内容',t=>{
    const {src,other,put} = fixture(t);
    const run = mode => spawnSync(process.execPath,[path.join(src,'clean-build.cjs'),mode],{cwd:other,windowsHide:true});
    const old = put(src,'mojang/data.txt');
    const data = put(other,'data.txt');
    fs.symlinkSync(other,path.join(src,'dist'),process.platform==='win32'?'junction':'dir');
    for (const mode of ['full','update','build','../mojang']) {
        const result = run(mode);
        assert.ifError(result.error);
        assert.equal(result.status,1);
        for (const target of [old,data]) assert.equal(fs.readFileSync(target,'utf8'),'模拟文件');
    }
});

test('旧包中的目录被链接为输入时，清理前应拒绝执行', t => {
    const {src,other,put} = fixture(t);
    const original = put(src,'mojang/win-unpacked/resources/app.asar');
    put(src,'mojang/win-unpacked/mojang.exe');
    put(src,'updater.ps1');
    put(src,'modelUser/example.json');
    fs.symlinkSync(path.join(src,'mojang'),path.join(src,'dist'),process.platform==='win32'?'junction':'dir');
    for (const mode of ['full','update']) {
        const result = spawnSync(process.execPath,[path.join(src,'clean-build.cjs'),mode],{cwd:other,windowsHide:true});
        assert.ifError(result.error);
        assert.equal(result.status,1);
        assert.equal(fs.readFileSync(original,'utf8'),'模拟文件');
    }
});

test('缺更新器、缺模板、模板为空或含目录链接时保留旧包', t => {
    const {src,other,put} = fixture(t);
    const old = put(src,'mojang/data.txt');
    put(src,'dist/win-unpacked/resources/app.asar');
    put(src,'dist/win-unpacked/mojang.exe');
    const expectFailure = () => {
        for (const mode of ['full','update']) {
            const result = spawnSync(process.execPath,[path.join(src,'clean-build.cjs'),mode],{cwd:other,windowsHide:true});
            assert.ifError(result.error);
            assert.equal(result.status,1);
            assert.equal(fs.readFileSync(old,'utf8'),'模拟文件');
        }
    };
    put(src,'dist/win-unpacked/resources/mojang-process-query.exe');
    put(src,'updater.ps1');
    expectFailure();
    fs.mkdirSync(path.join(src,'modelUser'));
    expectFailure();
    put(src,'modelUser/example.json');
    fs.renameSync(path.join(src,'updater.ps1'),path.join(src,'saved.ps1'));
    expectFailure();
    fs.renameSync(path.join(src,'saved.ps1'),path.join(src,'updater.ps1'));
    fs.symlinkSync(other,path.join(src,'modelUser/link'),process.platform==='win32'?'junction':'dir');
    expectFailure();
});
