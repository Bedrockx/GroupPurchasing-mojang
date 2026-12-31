const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// 使用 Windows 随附的 .NET Framework 编译器。仅在开发启动或构建时编译，正式客户端不现场编译。
function buildSnapshot(directory) {
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const target = path.join(directory, 'mojang-process-query.exe');
  fs.mkdirSync(directory, { recursive: true });
  execFileSync(compiler, ['/nologo', '/optimize+', '/platform:x64', '/codepage:65001',
    '/out:' + target, path.join(__dirname, 'ProcessSnapshot.cs')], { windowsHide: true, stdio: 'inherit' });
}

module.exports = ({ appOutDir }) => buildSnapshot(path.join(appOutDir, 'resources'));
if (require.main === module) buildSnapshot(path.join(__dirname, 'node_modules', '.cache', 'mojang'));
