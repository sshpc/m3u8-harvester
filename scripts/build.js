'use strict';
/**
 * 打包脚本：把扩展目录打成 dist/m3u8-harvester-<version>.zip
 *
 * 纯 Node 实现（zlib deflate），不依赖系统 zip 命令，Windows / macOS / Linux 一致。
 * 版本号从 manifest.json 读取，保证产物名与清单版本一致。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

// 打进 zip 的文件/目录白名单：只放扩展运行时需要的东西
const INCLUDE = [
  'manifest.json',
  'background.js',
  'content.js',
  'page-hook.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'player.html',
  'player.css',
  'player.js',
  'lib',
  'icons',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
];

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  if (!crc32.table) {
    crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc32.table[n] = c;
    }
  }
  for (let i = 0; i < buf.length; i++) {
    crc = crc32.table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function walk(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, base, out);
    else out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
  }
  return out;
}

function collect() {
  const files = [];
  for (const entry of INCLUDE) {
    const full = path.join(ROOT, entry);
    if (!fs.existsSync(full)) {
      if (entry === 'LICENSE' || entry === 'CHANGELOG.md') continue;
      throw new Error('缺少必需文件：' + entry);
    }
    const st = fs.statSync(full);
    if (st.isDirectory()) files.push(...walk(full, ROOT));
    else files.push({ full, rel: entry });
  }
  return files;
}

function zip(files, zipPath) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const data = fs.readFileSync(f.full);
    const crc = crc32(data);
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(f.rel, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // 文件名 UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const cenBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  fs.writeFileSync(zipPath, Buffer.concat([...locals, cenBuf, end]));
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const version = manifest.version;
  const files = collect();

  fs.mkdirSync(DIST, { recursive: true });
  const name = `m3u8-harvester-${version}.zip`;
  const out = path.join(DIST, name);
  zip(files, out);

  const size = fs.statSync(out).size;
  console.log(`[build] ${manifest.name} v${version}`);
  console.log(`[build] ${files.length} 个文件 -> ${path.relative(ROOT, out)} (${size} bytes)`);
  for (const f of files) console.log('  + ' + f.rel);
}

try {
  main();
} catch (e) {
  console.error('[build] 失败：' + (e && e.message ? e.message : e));
  process.exit(1);
}
