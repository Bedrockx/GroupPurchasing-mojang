const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const vm = require('node:vm');

const client = path.resolve(__dirname, '../client');
const main = fs.readFileSync(path.join(client, 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(client, 'index.html'), 'utf8');
const version = require('../client/package.json').version;
const session = '.mojang-abcdef012345';
const init = main.slice(main.indexOf('const updateSession ='), main.indexOf('function createWindow()'));
const minimize = main.slice(main.indexOf("ipcMain.on('minimize-window'"), main.indexOf("app.on('window-all-closed'"));
const onload = html.slice(html.indexOf('window.onload = function()'), html.indexOf('async function executeFileCommand('));

function launch(options = {}) {
    const writes = [], exits = [], env = { MOJANG_UPDATE_SESSION: options.session ?? session };
    const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => !!options.destroyed,
        isMinimized: () => !!win.minimized,
        minimize() { win.minimized = true; },
        loadFile: async file => {
            assert.equal(file, path.join(client, 'index.html'));
            if (options.failLoad) throw new Error('模拟页面加载失败');
        },
        webContents: Object.assign(new EventEmitter(), {
            isDestroyed: () => false, isCrashed: () => !!options.crashed,
            async executeJavaScript(script) {
                assert.equal(script, 'window.mojangStartup');
                return options.startup ?? version;
            }
        })
    });
    let waitForStartup, requestMinimize;
    const context = vm.createContext({
        app: { getAppPath: () => client, getVersion: () => version, isPackaged: options.packaged ?? true, exit: code => exits.push(code) },
        process: { platform: 'win32', env, pid: 1234 }, path, clientFolder: client, win,
        console: { error() {} }, setTimeout,
        ipcMain: {
            handle(channel, handler) {
                assert.equal(channel, 'wait-client-startup');
                waitForStartup = handler;
            },
            on(channel, handler) {
                assert.equal(channel, 'minimize-window');
                requestMinimize = () => handler({sender:win.webContents});
            }
        },
        fs: {
            lstatSync: () => ({ isDirectory: () => true, isSymbolicLink: () => !!options.link }),
            writeFileSync: (...args) => writes.push(args),
            existsSync: () => !!options.waiting
        }
    });
    vm.runInContext(init + minimize + '\nlet mainWindow = win; clientStartup = loadClientWindow(win)', context);
    const job = waitForStartup();
    assert.equal(env.MOJANG_UPDATE_SESSION, undefined);
    return { win, job, writes, exits, requestMinimize };
}

test('桌面更新等首次绘制、配置和登录页就绪后，只在本次目录内确认一次 PID', async () => {
    const { promise, resolve } = Promise.withResolvers();
    const entry = launch({ startup: promise });
    await delay(0);
    assert.deepEqual(entry.writes, []);
    entry.win.emit('ready-to-show');
    await delay(0);
    assert.deepEqual(entry.writes, []);
    resolve(version);
    await entry.job;
    entry.win.emit('ready-to-show');
    assert.equal(entry.writes.length, 1);
    const [file, pid, options] = entry.writes[0];
    assert.equal(file, path.join(client, session, 'window-ready'));
    assert.equal(pid, '1234');
    assert.equal(options.flag, 'wx');
    assert.deepEqual(entry.exits, []);
});

test('启动最小化让首次绘制先完成，更新器取走回执后才最小化', async () => {
    const state = { waiting:true };
    const entry = launch(state);
    const requested = entry.requestMinimize();
    await delay(0);
    assert.equal(entry.win.isMinimized(), false);
    entry.win.emit('ready-to-show');
    await delay(0);
    assert.equal(entry.writes.length, 1);
    assert.equal(entry.win.isMinimized(), false);
    state.waiting = false;
    await requested;
    assert.equal(entry.win.isMinimized(), true);
});

test('普通启动立即最小化，更新失败或等待中关闭的窗口不执行最小化', async () => {
    const normal = launch({session:''});
    normal.requestMinimize();
    assert.equal(normal.win.isMinimized(), true);
    for (const state of [{startup:'版本不符'}, {waiting:true}]) {
        const entry = launch(state);
        const requested = entry.requestMinimize();
        entry.win.emit('ready-to-show');
        await delay(0);
        if (state.waiting) {
            state.destroyed = true;
            state.waiting = false;
        }
        await requested;
        assert.equal(entry.win.isMinimized(), false);
    }
});

test('更新器未取走回执时，渲染进程单独崩溃也会让新客户端退出', async () => {
    const state = { waiting:true };
    const entry = launch(state);
    entry.win.emit('ready-to-show');
    await delay(0);
    assert.equal(entry.writes.length, 1);
    entry.win.webContents.emit('render-process-gone');
    assert.deepEqual(entry.exits, [1]);
    state.waiting = false;
    await entry.job;
    assert.equal(entry.win.webContents.listenerCount('render-process-gone'), 0);
});

test('更新确认前多次请求登录只等一次，回滚不进入自动登录，普通启动不受影响', async () => {
    const login = html.slice(html.indexOf('let pendingStartup ='), html.indexOf('// 防止重复连接', html.indexOf('let pendingStartup =')))
        + 'calls++; }';
    for (const mode of ['确认', '失败', '旧版']) {
        const { promise, resolve } = Promise.withResolvers();
        const window = { electronAPI:mode === '旧版' ? {} : {waitForClientStartup: () => promise} };
        const ctx = vm.createContext({ window, calls:0 });
        vm.runInContext(login + 'startConnection();', ctx);
        if (mode === '旧版') {
            assert.equal(ctx.calls, 1);
            continue;
        }
        vm.runInContext('startConnection();', ctx);
        assert.equal(ctx.calls, 0);
        resolve(mode === '失败' ? false : undefined);
        await delay(0);
        assert.equal(ctx.calls, mode === '确认' ? 1 : 0);
    }
});

test('页面加载失败、版本错、窗口关闭、渲染崩溃和目录链接均不能确认启动', async () => {
    for (const options of [{failLoad:true}, {startup:'旧版本'}, {destroyed:true}, {crashed:true}, {link:true}]) {
        const entry = launch(options);
        entry.win.emit('ready-to-show');
        await entry.job;
        assert.deepEqual(entry.writes, []);
        assert.deepEqual(entry.exits, [1]);
    }
});

test('普通启动、首次加载被刷新打断、开发模式及非法更新目录均不阻塞登录', async () => {
    for (const options of [{session:''}, {session:'',failLoad:true}, {packaged:false}, {session:'../' + session}, {session:session + '/s'}]) {
        const entry = launch(options);
        assert.notEqual(await entry.job, false);
        assert.deepEqual(entry.writes, []);
        assert.deepEqual(entry.exits, []);
    }
});

test('本地登录页初始化不等网络，配置读取未完成或预加载、登录按钮、通信库缺失时不确认', async () => {
    for (const missing of ['', 'preload', 'button', 'socket']) {
        const { promise, resolve } = Promise.withResolvers();
        const noop = () => {};
        const window = { addEventListener:noop, electronAPI:missing === 'preload' ? null : { getAppPath: () => client, readFile:noop } };
        const doc = { getElementById: () => ({addEventListener:noop}), querySelector: () => missing === 'button' ? null : {} };
        const ctx = vm.createContext({ window, document:doc, appPath:'', loadConfig: () => promise,
            io:missing === 'socket' ? undefined : noop, saveConfig:noop, loadRemoteWhitelistFolders:noop, adjustScale:noop,
            getDateInputValue:noop, VERSION:html.match(/const VERSION = '([^']+)'/)[1] });
        vm.runInContext(onload + '\nwindow.onload();', ctx);
        let done = false;
        const result = window.mojangStartup.then(value => { done = true; return value; });
        await delay(0);
        assert.equal(done, false);
        resolve();
        assert.equal(await result, missing ? undefined : version);
    }
});

// 用临时进程代替客户端，仅在指定上传目录时运行真实 Windows 更新器。
if (process.platform === 'win32' && process.env.MOJANG_UPDATE_DIR) {
    const upload = path.resolve(process.env.MOJANG_UPDATE_DIR);
    const runPowerShell = (cwd, args) => {
        const result = spawnSync('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args
        ], { cwd, windowsHide:true, timeout:90000, stdio:'ignore' });
        assert.ifError(result.error);
        return result.status;
    };

    test('桌面 ZIP 使用临时程序实测窗口回执、超时和回滚', async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mojang-window-test-'));
        t.after(() => {
            assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
            assert.match(path.basename(root), /^mojang-window-test-[A-Za-z0-9]+$/);
            fs.rmSync(root, { recursive:true, force:true, maxRetries:5 });
        });
        const source = [
            'using System; using System.Diagnostics; using System.IO; using System.Threading;',
            'class MockClient { static void Main() {',
            '  string work = Environment.GetEnvironmentVariable("MOJANG_UPDATE_SESSION");',
            '  string app = Path.Combine("resources", "app.asar");',
            '  if (String.IsNullOrEmpty(work)) {',
            '    if (File.ReadAllText(app) == "old") File.WriteAllText("restored", "old");',
            '    return;',
            '  }',
            '  string mode = File.ReadAllText("mode");',
            '  if (File.ReadAllText(Path.Combine(work, "b", app)) != "old") return;',
            '  File.WriteAllText("had-backup", "yes");',
            '  if (mode == "exit") return;',
            '  if (mode == "locked") { File.SetAttributes(app, FileAttributes.ReadOnly); return; }',
            '  if (mode != "timeout") {',
            '    string pid = Process.GetCurrentProcess().Id.ToString();',
            '    File.WriteAllText(Path.Combine(work, "window-ready"), mode == "wrong" ? "0" : pid);',
            '  }',
            '  if (mode == "crash") { Thread.Sleep(500); return; }',
            '  for (int i=0; i<600 && Directory.Exists(work); ++i) Thread.Sleep(100);',
            '} }'
        ].join('\n');
        fs.writeFileSync(path.join(root, 'MockClient.cs'), source);
        assert.equal(runPowerShell(root, ['-Command',
            "$ErrorActionPreference='Stop'; Add-Type -Path '.\\MockClient.cs' -OutputAssembly '.\\mojang.exe' -OutputType WindowsApplication"
        ]), 0, '测试进程编译失败');

        async function check(mode, reason, restart = false) {
            const target = path.join(root, '更新 [临时] ' + mode);
            fs.mkdirSync(path.join(target, 'resources'), { recursive:true });
            const app = path.join(target, 'resources', 'app.asar');
            const archive = path.join(root, mode + '.zip');
            const script = path.join(target, 'updater.ps1');
            fs.copyFileSync(path.join(root, 'mojang.exe'), path.join(target, 'mojang.exe'));
            fs.copyFileSync(path.join(client, 'updater.ps1'), script);
            fs.writeFileSync(app, 'old');
            fs.writeFileSync(path.join(target, 'mode'), mode);
            fs.copyFileSync(path.join(upload, 'mojang.zip'), archive);
            fs.writeFileSync(archive + '.commit', 'install');
            const status = runPowerShell(target, ['-File', script, archive, target, 'main', String(restart), 'handshake']);
            const log = fs.readFileSync(path.join(target, 'updater.log'), 'utf8');
            assert.equal(status, reason ? 1 : 0, log);
            assert.equal(fs.existsSync(path.join(target, 'had-backup')), true, log);
            assert.equal(fs.existsSync(archive + '.ready'), false);
            assert.equal(fs.existsSync(archive), !!reason);
            const work = fs.readdirSync(target).filter(name => /^\.mojang-[a-f0-9]{12}$/.test(name));
            if (mode === 'locked') {
                assert.match(log, /Recovery failed; retained backup/);
                assert.equal(work.length, 1);
                assert.equal(fs.readFileSync(path.join(target, work[0], 'b/resources/app.asar'), 'utf8'), 'old');
            } else {
                assert.deepEqual(work, []);
            }
            if (reason) {
                assert.match(log, reason);
                assert.doesNotMatch(log, /Update completed\./);
                if (mode !== 'locked') assert.equal(fs.readFileSync(app, 'utf8'), 'old');
                assert.ok(fs.readFileSync(script).equals(fs.readFileSync(path.join(client, 'updater.ps1'))));
                assert.equal(fs.existsSync(path.join(target, 'modelUser/OneDragon/联机团购.json')), false);
            } else {
                assert.match(log, /Client window initialized successfully\./);
                assert.match(log, /Update completed\./);
                assert.ok(fs.statSync(app).size > 3);
                assert.equal(fs.existsSync(archive + '.commit'), false);
            }
            const marker = path.join(target, 'restored');
            const expectRestart = restart && mode !== 'locked';
            if (expectRestart) {
                assert.match(log, /restarted previous client PID=/);
                for (let i=0; i<50 && !fs.existsSync(marker); i++) await delay(100);
            } else {
                assert.doesNotMatch(log, /restarted previous client/);
            }
            assert.equal(fs.existsSync(marker), expectRestart);
        }

        await t.test('窗口确认后才清理备份', () => check('ready'));
        await t.test('提前退出恢复旧文件并重启旧程序', () => check('exit', /exited before window/, true));
        await t.test('错误 PID 不能确认更新', () => check('wrong', /PID mismatch/));
        await t.test('回执后立即退出仍恢复旧文件', () => check('crash', /exited immediately after/));
        await t.test('回滚失败保留备份且不启动混合版本', () => check('locked', /exited before window/, true));
        if (process.env.MOJANG_REAL_CLOCK === '1') {
            await t.test('45 秒没有回执则停止本次进程并恢复旧文件', () => check('timeout', /timed out/));
        }
    });
}
