'use strict';
/**
 * 静态检查：发布前跑一遍，保证仓库里的东西是自洽的。
 *
 * 1. manifest.json 能解析，关键字段齐全
 * 2. manifest 里引用的文件真实存在
 * 3. 所有 JS 文件语法正确（用 node --check 等价的 vm 编译）
 * 4. manifest.version 与 package.json / CHANGELOG.md 的最新条目标题一致
 *
 * 只做静态检查，不启动浏览器；真机测试见 m3u8-e2e-lead/。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const errors = [];
const notes = [];

function must(cond, msg) {
  if (!cond) errors.push(msg);
}

function readJSON(rel) {
  const p = path.join(ROOT, rel);
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    errors.push(`${rel} 解析失败：${e.message}`);
    return null;
  }
}

// ---------- manifest ----------
const manifest = readJSON('manifest.json');
if (manifest) {
  must(manifest.manifest_version === 3, 'manifest_version 必须是 3');
  must(typeof manifest.name === 'string' && manifest.name, '缺少 name');
  must(/^\d+\.\d+\.\d+$/.test(String(manifest.version)), 'version 必须形如 x.y.z，实际 ' + manifest.version);
  must(manifest.background && manifest.background.service_worker, '缺少 background.service_worker');
  must(Array.isArray(manifest.permissions) && manifest.permissions.length > 0, 'permissions 不能为空');
  must(manifest.action && manifest.action.default_popup, '缺少 action.default_popup');
  notes.push(`manifest: ${manifest.name} v${manifest.version}`);
}

// ---------- 引用到的文件都存在 ----------
if (manifest) {
  const refs = new Set();
  if (manifest.background?.service_worker) refs.add(manifest.background.service_worker);
  if (manifest.action?.default_popup) refs.add(manifest.action.default_popup);
  for (const icon of Object.values(manifest.icons || {})) refs.add(icon);
  for (const icon of Object.values(manifest.action?.default_icon || {})) refs.add(icon);
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) refs.add(js);
    for (const css of cs.css || []) refs.add(css);
  }
  for (const r of refs) {
    must(fs.existsSync(path.join(ROOT, r)), `manifest 引用的文件不存在：${r}`);
  }
  notes.push(`manifest 引用文件 ${refs.size} 个，全部存在`);
}

// ---------- JS 语法 ----------
const JS_FILES = [
  'background.js',
  'content.js',
  'page-hook.js',
  'popup.js',
  'player.js',
  'scripts/build.js',
];
for (const rel of JS_FILES) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) {
    errors.push(`缺少文件：${rel}`);
    continue;
  }
  const code = fs.readFileSync(p, 'utf8');
  try {
    // 只编译不执行，能抓出语法错误
    new vm.Script(code, { filename: rel });
  } catch (e) {
    errors.push(`${rel} 语法错误：${e.message}`);
  }
}
notes.push(`JS 语法检查 ${JS_FILES.length} 个文件`);

// ---------- HTML 里引用的本地资源 ----------
for (const rel of ['popup.html', 'player.html']) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) {
    errors.push(`缺少文件：${rel}`);
    continue;
  }
  const html = fs.readFileSync(p, 'utf8');
  const matches = html.matchAll(/(?:src|href)="([^"]+)"/g);
  for (const m of matches) {
    const ref = m[1];
    if (/^(https?:|data:|#|mailto:)/.test(ref)) continue;
    must(fs.existsSync(path.join(ROOT, ref)), `${rel} 引用的资源不存在：${ref}`);
  }
}

// ---------- 版本一致性 ----------
const pkg = readJSON('package.json');
if (pkg && manifest) {
  must(pkg.version === manifest.version, `package.json 版本 ${pkg.version} 与 manifest ${manifest.version} 不一致`);
}

const changelogPath = path.join(ROOT, 'CHANGELOG.md');
if (fs.existsSync(changelogPath) && manifest) {
  const text = fs.readFileSync(changelogPath, 'utf8');
  const first = text.match(/^##\s*\[?v?([\d.]+)\]?/m);
  must(first, 'CHANGELOG.md 里找不到形如 "## [1.2.0]" 的版本标题');
  if (first) {
    must(first[1] === manifest.version, `CHANGELOG 最新版本 ${first[1]} 与 manifest ${manifest.version} 不一致`);
  }
}

// ---------- 产物 ----------
const required = ['lib/hls.min.js', 'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png', 'LICENSE'];
for (const rel of required) {
  must(fs.existsSync(path.join(ROOT, rel)), `缺少发布必需文件：${rel}`);
}

// ---------- 输出 ----------
for (const n of notes) console.log('  ' + n);
if (errors.length) {
  console.error(`\n[check] 发现 ${errors.length} 个问题：`);
  for (const e of errors) console.error('  ✗ ' + e);
  process.exit(1);
}
console.log('\n[check] 全部通过');
