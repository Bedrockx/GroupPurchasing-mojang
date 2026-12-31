// 旧 BAT 的输出固定在客户端目录内，不接受外部路径或链接指向的目录。
const fs = require('node:fs');
const path = require('node:path');

const mode = process.argv[2];
if (!['build', 'full', 'update'].includes(mode)) throw new Error('构建类型无效');
const root = fs.realpathSync.native(__dirname);
// 逐级检查输入，防止通过目录链接读到外部文件，或在清理输出时删掉输入。
function inputPath(relative, directory = false) {
    let file = root;
    const target = path.join(root, relative);
    for (const part of relative.split('/')) {
        file = path.join(file, part);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        const requireDir = directory || file !== target;
        if (!stat || stat.isSymbolicLink() || !(requireDir ? stat.isDirectory() : stat.isFile())) {
            throw new Error('构建输入无效，原输出已保留：' + relative);
        }
    }
    return file;
}

function checkTree(directory) {
    let count = 0;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) throw new Error('构建输入含链接，原输出已保留：' + entry.name);
        if (entry.isDirectory()) count += checkTree(path.join(directory, entry.name));
        else if (entry.isFile()) count++;
    }
    return count;
}

inputPath('package.json');
if (mode !== 'build') {
    inputPath('updater.ps1');
    inputPath('dist/win-unpacked/resources/app.asar');
    inputPath('dist/win-unpacked/resources/mojang-process-query.exe');
    if (!checkTree(inputPath('modelUser', true))) throw new Error('模板目录为空，原输出已保留');
    if (mode === 'full') {
        inputPath('dist/win-unpacked/mojang.exe');
        checkTree(inputPath('dist/win-unpacked', true));
    }
}

const output = path.join(root, mode === 'build' ? 'dist' : 'mojang');
const stat = fs.lstatSync(output, { throwIfNoEntry: false });
if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(output) !== output) {
        throw new Error('输出目录无效，已停止清理：' + output);
    }
    fs.rmSync(output, { recursive: true });
}
