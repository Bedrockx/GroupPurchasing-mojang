# 发布打包

在 Windows 上安装 Node.js 和 Git。首次使用时在仓库根目录执行 `npm ci --prefix client`，安装桌面项目锁定的构建依赖。

从仓库根目录执行以下命令。

```powershell
node .\packaging\pack.cjs
```

也可以在其他目录向 Node 传入脚本路径。脚本从自身所在目录查找项目，只构建一次当前工作区的 Windows x64 桌面端，再用同一份 `app.asar` 生成完整包和更新包。ZIP 内的文件名用 UTF-8 保存，压缩后会检查完整性。团购的新增路线和模板需要先加入 Git，已有发布文件会取工作区当前内容。

## 桌面完整包

`packaging/out/full/mojang-<桌面版本>-full.zip` 用于首次安装。它包含 `mojang.exe`、Electron 运行库、语言文件、`resources/app.asar`、更新器、通用配置模板和空的 `namePng/`。解压到单独目录后运行 `mojang.exe`。文件名中的版本取自 `client/package.json`。重新打包会替换同版本的完整包，并保留其他版本。

## 管理端上传

在管理员发布页面选择 `packaging/out/upload/` 中的文件。

| 上传入口 | 文件 |
| --- | --- |
| 用户端安装包 | `mojang.zip`，用于自动更新已有客户端 |
| 团购安装包 | `ArtifactsGroupPurchasing.zip` |

`mojang.zip` 的根目录直接包含 `resources/app.asar`、`updater.ps1` 和 `modelUser/`。更新器会将这些文件安装到已有客户端目录，复用原来的 `mojang.exe` 和运行库。首次安装请使用上方的完整包。

上传完成后，在管理页填写脚本输出的桌面版本和团购版本。重新打包会替换上传目录中的上一批发布文件。Git 忽略整个 `packaging/out/`。

## 打包中断后恢复

如果再次打包提示 `.publish-lock` 已存在，先确认没有其他进程正在为同一仓库打包，再检查 `packaging/out/upload/` 和 `packaging/out/.work-*/previous/`。若 `upload/` 缺失，将确认完整的上一批 `previous/` 目录恢复为 `upload/`。有多份备份时，核对两个 ZIP 属于同一批次后再选择。确认上传目录状态后，移除残留的 `packaging/out/.publish-lock`，重新运行打包命令。

## 三端内嵌字体

客户端、移动端和管理端各自内嵌 85W 的 WOFF2 子集，单独复制 HTML 即可保留字体。固定中文和数字使用子集，昵称、目录、自由输入和日志沿用常规或等宽字体。运行和打包均不需要原始字库或 Python。

修改固定文案后，可用 Python 和 fontTools 校验覆盖范围。重新生成时需自行提供有相应使用权限的原始字体，核对嵌入及再分发许可。仓库不包含完整字库，生成工具保留字体内部版权信息。

```powershell
python .\packaging\embed-font.py --check
python .\packaging\embed-font.py --font "原始字体.ttf"
```

## 发布前回归

在仓库根目录按上文安装开发依赖后，使用 Node.js 24 运行 `node --test tests/*.test.cjs`。Express 只用于本地回环测试的服务端，不随桌面客户端分发。默认测试使用临时目录和模拟账号，不需要生产环境或历史日志。

- 设置 `$env:MOJANG_REAL_CLOCK='1'` 后运行测试，可按实际时长验证炸车归责、取消重排及上线冷却。
- 设置 `$env:MOJANG_LOG_REPLAY='1'` 后运行测试，可额外核对 `other/` 下 2026 年 12 月 21 至 24 日的四份本机日志。只有本地备齐文件时才启用，日志不随仓库分发。
