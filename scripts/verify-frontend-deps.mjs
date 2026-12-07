#!/usr/bin/env node
/**
 * 校验 frontend/node_modules 是否与 package-lock.json 一致、构建入口是否齐全。
 *
 * 为什么需要它：npm install 在缓存还原不完整、镜像拉包异常等情况下，可能留下
 * 只有目录没有文件的"空壳"包（退出码仍然是 0），直到 tsc / vite 启动才报出
 * 难以理解 的错误。CI 的安装步骤在 npm 结束后调用本脚本，把"装全了"变成可判定的事。
 *
 * 用法：node scripts/verify-frontend-deps.mjs [frontend 目录]
 * 退出码：0 = 完整；1 = 有缺失（逐项列出）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(process.argv[2] || path.join(__dirname, '..', 'frontend'));
const NODE_MODULES = path.join(FRONTEND_DIR, 'node_modules');

// 构建实际调用的入口（与 scripts/tauri-cli.mjs、frontend 的 build 脚本保持一致）
const REQUIRED_ENTRIES = [
  '@tauri-apps/cli/tauri.js',
  'typescript/bin/tsc',
  'vite/bin/vite.js',
];

/** 带 os / cpu 约束的包是否适用于当前平台。 */
function matchesPlatform(meta) {
  const matches = (list, current) => {
    if (!Array.isArray(list) || list.length === 0) return true;
    const negated = list.filter((v) => v.startsWith('!')).map((v) => v.slice(1));
    if (negated.length > 0) return !negated.includes(current);
    return list.includes(current);
  };
  return matches(meta.os, process.platform) && matches(meta.cpu, process.arch);
}

function verify() {
  const lockPath = path.join(FRONTEND_DIR, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    return { ok: false, summary: `找不到 ${lockPath}`, missing: [], checked: 0, skipped: 0 };
  }
  const packages = JSON.parse(fs.readFileSync(lockPath, 'utf8')).packages || {};
  const missing = [];
  const offRegistry = [];
  let checked = 0;
  let skipped = 0;

  // lockfile 中的下载地址必须是公共源。CI 访问不到内网镜像，而 npm 遇到这类地址
  // 可能留下空目录且退出码仍为 0；本地 npm 若配置了私服，新增依赖时就会写进来。
  const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
  for (const [key, meta] of Object.entries(packages)) {
    if (meta.resolved && !meta.resolved.startsWith(PUBLIC_REGISTRY)) {
      offRegistry.push(`${key || '(根包)'} → ${meta.resolved.split('/').slice(0, 3).join('/')}`);
    }
  }

  for (const [key, meta] of Object.entries(packages)) {
    if (!key) continue; // 根包自身
    if (meta.link) continue; // 本地 link 依赖
    // 可选依赖允许缺失：npm 会跳过安装失败或平台不符的可选包
    if (meta.optional || !matchesPlatform(meta)) {
      skipped++;
      continue;
    }
    const dir = path.join(FRONTEND_DIR, key);
    if (!fs.existsSync(path.join(dir, 'package.json'))) {
      missing.push(key);
      continue;
    }
    checked++;
    // @types/* 包按约定必须带 index.d.ts；只有目录没有它时 tsc 会报 TS2688
    if (key.startsWith('node_modules/@types/') && !fs.existsSync(path.join(dir, 'index.d.ts'))) {
      missing.push(`${key}（缺 index.d.ts）`);
    }
  }

  for (const entry of REQUIRED_ENTRIES) {
    if (!fs.existsSync(path.join(NODE_MODULES, entry))) {
      missing.push(`node_modules/${entry}（构建入口）`);
    }
  }
  const total = Object.keys(packages).filter((k) => k).length;
  return {
    ok: missing.length === 0 && offRegistry.length === 0,
    summary: `lockfile 条目 ${total} 个：校验 ${checked} 个，跳过可选/平台不符 ${skipped} 个，缺失 ${missing.length} 个`,
    missing,
    offRegistry,
    checked,
    skipped,
  };
}

function printDiagnostics() {
  console.error('\n--- 诊断信息 ---');
  console.error(`node: ${process.version}  platform: ${process.platform}/${process.arch}`);
  // npm 在 Windows 上是 .cmd，需要经 shell 调用
  const npm = spawnSync('npm', ['config', 'get', 'registry', 'omit', 'bin-links', 'replace-registry-host', 'ignore-scripts'], {
    shell: true,
    encoding: 'utf8',
  });
  if (npm.status === 0) {
    const keys = ['registry', 'omit', 'bin-links', 'replace-registry-host', 'ignore-scripts'];
    // npm 10 每行只输出值，npm 11 输出 key=value；两种格式都兼容
    const byKey = {};
    const values = [];
    for (const line of npm.stdout.trim().split(/\r?\n/).filter(Boolean)) {
      const eq = line.indexOf('=');
      const k = eq > 0 ? line.slice(0, eq).trim() : '';
      if (keys.includes(k)) byKey[k] = line.slice(eq + 1).trim();
      else values.push(line.trim());
    }
    keys.forEach((k, i) => {
      const v = k in byKey ? byKey[k] : (values[i] ?? '(未知)');
      // registry 地址里可能带凭据，一律掩码
      console.error(`npm ${k} = ${v.replace(/\/\/[^/@\s]+@/, '//***@')}`);
    });
  }
  const typesDir = path.join(NODE_MODULES, '@types');
  if (fs.existsSync(typesDir)) {
    const names = fs.readdirSync(typesDir).sort();
    const empty = names.filter((n) => !fs.existsSync(path.join(typesDir, n, 'index.d.ts')));
    console.error(`@types 目录 ${names.length} 个，其中缺 index.d.ts 的 ${empty.length} 个` + (empty.length ? `：${empty.slice(0, 20).join(', ')}` : ''));
  }
}

const result = verify();
console.log(`前端依赖校验：${result.summary}`);
if (result.offRegistry.length > 0) {
  console.error(`\npackage-lock.json 中有 ${result.offRegistry.length} 个包的下载地址不是 ${'https://registry.npmjs.org/'}，CI 访问不到内网镜像：`);
  for (const item of result.offRegistry.slice(0, 20)) console.error(`  - ${item}`);
  if (result.offRegistry.length > 20) console.error(`  ... 另有 ${result.offRegistry.length - 20} 项`);
  console.error('  处理：把 lockfile 中的地址改回公共源后重新提交，例如');
  console.error('    npm install --package-lock-only --registry=https://registry.npmjs.org');
}
if (result.missing.length > 0) {
  console.error('\n前端依赖不完整，以下条目缺失：');
  for (const item of result.missing.slice(0, 60)) console.error(`  - ${item}`);
  if (result.missing.length > 60) console.error(`  ... 另有 ${result.missing.length - 60} 项`);
  printDiagnostics();
}
if (!result.ok) process.exit(1);
console.log('前端依赖完整，构建入口已就绪。');
