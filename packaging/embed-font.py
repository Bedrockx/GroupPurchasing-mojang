"""按三端源码裁剪内嵌字体。运行客户端和打包均不需要 Python。"""
import argparse
import base64
import io
from pathlib import Path
import re
import subprocess

from fontTools import subset
from fontTools.ttLib import TTFont, woff2


# 环境没有 Python Brotli 时，使用项目构建环境已有的 Node.js 压缩 WOFF2。
class NodeBrotli:
    MODE_FONT = 2
    MODE_TEXT = 1

    @staticmethod
    def run(expression, data):
        code = "const z=require('zlib'),b=require('fs').readFileSync(0);process.stdout.write(" + expression + ")"
        return subprocess.run(["node", "-e", code], input=data, stdout=subprocess.PIPE,
                              check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout

    @staticmethod
    def compress(data, mode):
        return NodeBrotli.run("z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_MODE]:"
                              + str(int(mode)) + ",[z.constants.BROTLI_PARAM_QUALITY]:11}})", data)

    @staticmethod
    def decompress(data):
        return NodeBrotli.run("z.brotliDecompressSync(b)", data)


if not woff2.haveBrotli:
    woff2.brotli, woff2.haveBrotli = NodeBrotli, True


ROOT = Path(__file__).resolve().parents[1]
PAGES = ('client/index.html', 'mobile/mojang.html', 'admin/admin.html')
DATA = re.compile(r'(?<=data:font/woff2;base64,)[A-Za-z0-9+/=\\\r\n]*(?="\) format\("woff2"\))')


def characters(page, html):
    # 只从仓库内的程序源码取字，不读取运行日志、账号或配置文件。
    server = (ROOT / 'server/server.js').read_text(encoding='utf-8')
    prompts = [line for line in server.splitlines() if re.search(r'\b(message|error|reason)\s*:', line)]
    if page.startswith('admin/'):
        # 单车详情的节点名称和启动、清理的中文原因由服务端返回。
        prompts.extend(re.findall(r'const RIDE_(?:STEPS|PROBLEMS) = Object\.freeze\(\{.*?\n\}\);', server, re.S))
        prompts.extend(re.findall(r'function (?:rideProblem|recordDesktopStep|recordPlaceholderStep)\(.*?\n\}', server, re.S))
    if page.startswith('client/'):
        prompts.append((ROOT / 'client/main.js').read_text(encoding='utf-8'))
    source = '\n'.join([html, *prompts])
    return set(map(ord, re.findall(r'[\u3400-\u4dbf\u4e00-\u9fff]', source)))


def build(source, chars):
    font = TTFont(source, recalcTimestamp=False)
    missing = chars - font.getBestCmap().keys()
    if missing:
        raise ValueError('原始字体缺字 ' + ''.join(map(chr, sorted(missing))))
    options = subset.Options()
    options.name_IDs = ['*']
    options.name_languages = ['*']
    options.name_legacy = True
    job = subset.Subsetter(options=options)
    job.populate(unicodes=chars)
    job.subset(font)
    font.flavor = 'woff2'
    data = io.BytesIO()
    font.save(data)
    return data.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--font', type=Path, help='用于生成子集的原始字体文件')
    mode.add_argument('--check', action='store_true', help='只验证现有内嵌字体，无需原始字体')
    args = parser.parse_args()
    updates = {}
    for page in PAGES:
        file = ROOT / page
        html = file.read_bytes().decode('utf-8')
        matches = list(DATA.finditer(html))
        if len(matches) != 1:
            raise ValueError(f'{page} 应有一个内嵌字体')
        match = matches[0]
        chars = characters(page, html)
        if args.check:
            packed = base64.b64decode(re.sub(r'\\\r?\n', '', match.group()), validate=True)
        else:
            packed = build(args.font, chars)
        font = TTFont(io.BytesIO(packed))
        if font.flavor != 'woff2' or not font['name'].getDebugName(0):
            raise ValueError(f'{page} 字体格式或版权信息异常')
        actual = set(font.getBestCmap())
        if chars != actual:
            diff = ''.join(map(chr, sorted(chars ^ actual)))
            raise ValueError(f'{page} 字形与源码不一致，请重新生成。差异 {diff}')
        if not args.check:
            encoded = base64.b64encode(packed).decode('ascii')
            newline = '\r\n' if '\r\n' in html else '\n'
            data = ('\\' + newline).join(encoded[i:i + 240] for i in range(0, len(encoded), 240))
            if data != match.group():
                updates[file] = html[:match.start()] + data + html[match.end():]
        print(f'{page} 汉字 {len(chars)} 个，WOFF2 {len(packed):,} 字节')
    # 所有页面均校验通过后才改写，保留各文件原来的换行方式。
    for file, content in updates.items():
        file.write_bytes(content.encode('utf-8'))


if __name__ == '__main__':
    main()
