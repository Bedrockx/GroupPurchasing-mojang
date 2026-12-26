const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 三端可单独分发。普通测试只使用 Node，源码逐字覆盖另由 embed-font.py --check 检查。
for (const file of ['client/index.html', 'mobile/mojang.html', 'admin/admin.html']) {
    test(file + ' 内嵌完整的 WOFF2 子集，字体仅作用于汉字', () => {
        const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        const faces = [...html.matchAll(/@font-face\s*\{([^}]+)\}/g)];
        assert.equal(faces.length, 1);
        const css = faces[0][1].replace(/\\\r?\n/g, '');
        const data = css.match(/url\("data:font\/woff2;base64,([A-Za-z0-9+/=]+)"\)/);
        assert.ok(data, '单文件页面缺少字形数据');
        const font = Buffer.from(data[1], 'base64');
        assert.equal(font.toString('ascii', 0, 4), 'wOF2');
        assert.equal(font.readUInt32BE(8), font.length, '字体被截断');
        assert.ok(css.includes('unicode-range: U+3400-4DBF, U+4E00-9FFF;'));
        assert.ok(!css.includes('U+0030-0039'));
        assert.ok(/\.user-text,[^{}]*\{\s*font-family:\s*var\(--system-font\)/.test(html));
        assert.ok(!html.includes('data-preview-font'), '正式页面不应依赖对比工具');
    });
}
