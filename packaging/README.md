# 发布打包

在 Windows 上安装 Node.js 和 Git。首次使用时在仓库根目录执行 `npm ci --prefix client`，安装桌面项目锁定的构建依赖。开发启动和 Windows x64 构建使用系统自带的 .NET Framework 4.x 编译器（Framework64 下的 csc.exe）生成只读进程查询组件。使用源码时请通过 npm start 启动，正式客户端无需现场编译。

从仓库根目录执行以下命令。

```powershell
node .\packaging\pack.cjs
```

也可以在其他目录向 Node 传入脚本路径。脚本从自身所在目录查找项目，只构建一次当前工作区的 Windows x64 桌面端，再用同一份 `app.asar` 和进程查询组件生成完整包和更新包。ZIP 内的文件名用 UTF-8 保存，压缩后会检查完整性。团购的新增路线和模板需要先加入 Git，已有发布文件会取工作区当前内容。

## 桌面完整包

`packaging/out/full/mojang-<桌面版本>-full.zip` 用于首次安装。它包含 `mojang.exe`、Electron 运行库、语言文件、`resources/app.asar`、`resources/mojang-process-query.exe`、更新器、通用配置模板和空的 `namePng/`。解压到单独目录后运行 `mojang.exe`。文件名中的版本取自 `client/package.json`。重新打包会替换同版本的完整包，并保留其他版本。构建时会使用 `client/icon.ico` 写入 exe 图标和版本信息；桌面更新包不会替换 `mojang.exe`，已有安装的 exe 图标需要通过完整包或手动替换更新。

## 管理端上传

在管理员发布页面选择 `packaging/out/upload/` 中的文件。

| 上传入口 | 文件 |
| --- | --- |
| 用户端安装包 | `mojang.zip`，用于自动更新已有客户端 |
| 团购安装包 | `ArtifactsGroupPurchasing.zip` |

`mojang.zip` 的根目录直接包含 `resources/app.asar`、`resources/mojang-process-query.exe`、`updater.ps1` 和 `modelUser/`。更新器会将这些文件安装到已有客户端目录，复用原来的 `mojang.exe` 和运行库。首次安装请使用上方的完整包。

选包后，管理页在本地读取包内版本号，自动填入对应的输入框，也可以手动修改。若读取失败，请按打包脚本的输出手动填写。上传成功后，核对版本号并点击“保存版本号”。选包和上传不会自动保存版本号。重新打包会替换上传目录中的上一批发布文件。Git 忽略整个 `packaging/out/`。

## 从旧版升级

桌面端更新时会先执行本机已有的 `updater.ps1`。如果 2.2.1 等旧版本在启动更新器或解压阶段失败，请完全退出莫酱，将 `mojang.zip` 解压到临时目录，把里面的 `resources/`、`updater.ps1` 和 `modelUser/` 一起复制到 `mojang.exe` 所在目录，合并目录并覆盖同名文件。保留原来的 `config.json`、`namePng/` 和其他用户文件。重新启动后核对客户端版本，再更新团购脚本。

新版桌面更新器在校验完安装包后才通知主程序退出，由独立进程完成替换并重启。团购更新会保留运行记录、匹配信息、命令文件和自定义图片。Windows PowerShell 5.1 仍受系统路径长度限制，若 `updater.log` 提示路径过长，请缩短安装目录。

从 2.3.2 开始，本机的新版更新器会保留备份，等待新客户端完成首次绘制、读取配置并初始化登录页。确认只依赖本机，离线也可完成。45 秒内未收到新进程的有效回执，或确认期间程序提前退出时，更新器会尝试恢复旧文件。若更新器此前负责关闭客户端，且文件恢复成功，它会尝试重启旧版。手动登录和自动登录都在更新器确认后执行。

从 2.3.0、2.3.1 等旧版本第一次升级仍由旧更新器处理。新保护从下一次更新生效。新更新器安装不支持窗口回执的旧包时会尝试回滚。若需降级，请退出程序，备份用户配置后使用对应版本完整包。若恢复失败，请关闭客户端，按 `updater.log` 中的路径保留 `.mojang-*/b/` 备份，用原版完整包恢复程序文件，再核对个人配置。

## 打包中断后恢复

如果再次打包提示 `.publish-lock` 已存在，先确认没有其他进程正在为同一仓库打包，再检查 `packaging/out/upload/` 和 `packaging/out/.work-*/previous/`。若 `upload/` 缺失，将确认完整的上一批 `previous/` 目录恢复为 `upload/`。有多份备份时，核对两个 ZIP 属于同一批次后再选择。确认上传目录状态后，移除残留的 `packaging/out/.publish-lock`，重新运行打包命令。

## 三端内嵌字体

客户端、移动端和管理端各自内嵌 85W 的 WOFF2 子集，单独复制 HTML 即可保留字体。固定中文使用子集，数字、昵称、目录、自由输入和日志沿用常规或等宽字体。运行和打包均不需要原始字库或 Python。

修改固定文案后，可用 Python 和 fontTools 校验覆盖范围。重新生成时需自行提供有相应使用权限的原始字体，核对嵌入及再分发许可。仓库不包含完整字库，生成工具保留字体内部版权信息。

```powershell
python .\packaging\embed-font.py --check
python .\packaging\embed-font.py --font "原始字体.ttf"
```

## 发布前回归

在仓库根目录按上文安装开发依赖后，使用 Node.js 24 运行 `node --test tests/*.test.cjs`。Express 只用于本地回环测试的服务端，不随桌面客户端分发。默认测试使用临时目录和模拟账号，不需要生产环境或历史日志。

- 设置 `$env:MOJANG_REAL_CLOCK='1'` 后运行测试，可按实际时长验证炸车归责、取消重排及上线冷却。
- 设置 `$env:MOJANG_LOG_REPLAY='1'` 后运行测试，可额外核对 `other/` 下 2026 年 12 月 21 至 24 日的四份本机日志。只有本地备齐文件时才启用，日志不随仓库分发。

在 Windows 上生成本次发布包后，可额外用 Windows PowerShell 5.1 测试实际 ZIP。测试会复制两个包到临时目录，验证桌面端在安装前取消、临时模拟进程回执与回滚，以及团购在含中文、空格、方括号的长路径中更新和保留用户文件。桌面端测试由 Windows PowerShell 内置的 `Add-Type` 编译临时测试程序。开启 `MOJANG_REAL_CLOCK` 还会验证 45 秒无回执超时。正式安装目录和上传包不受影响。

```powershell
$env:MOJANG_UPDATE_DIR = (Resolve-Path -LiteralPath '.\packaging\out\upload').Path
try {
    node --test --test-name-pattern='ZIP' tests/desktop-group-purchasing.test.cjs tests/updater.test.cjs
} finally {
    Remove-Item -LiteralPath 'Env:MOJANG_UPDATE_DIR'
}
```
