#!/usr/bin/env node
/**
 * 把构建产物作为附件上传到 GitHub Release（仓库本身不收录构建产物）。
 *
 * 用法：
 *   node scripts/publish-github-release.mjs <产物目录> [--repo owner/name] [--tag vX.Y.Z] [--dry-run]
 *
 * 环境变量：
 *   GH_TOKEN             GitHub token（该仓库 Contents 读写权限）。未设置、或仍是 Azure 未解析的
 *                        占位符时跳过并以退出码 0 结束，与 upload-oss.mjs 的行为一致。
 *   BUILD_SOURCEBRANCH   Azure 预定义变量。形如 refs/tags/v0.1.1 时直接作为 Release 的标签。
 *   BUILD_SOURCEVERSION  Azure 预定义变量，当前提交。标签在远端不存在时在这个提交上创建。
 *
 * 标签的确定顺序：--tag 参数 > 触发构建的 git 标签 > src-tauri/tauri.conf.json 的版本号加 v 前缀。
 *
 * 三个平台的 job 并行执行，可能同时创建同一个 Release：创建冲突时改为读取已存在的那个。
 * 同名附件先删再传，重复运行不会因"附件已存在"失败。
 *
 * 只使用 Node 内置的 fetch，不依赖 gh 命令或第三方包。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const API = 'https://api.github.com';
const DEFAULT_REPO = 'miaow-growling/chatquery';
const BASE_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'chatquery-release-publisher',
};
// 单个请求的超时：查询/创建 1 分钟，附件上传 15 分钟
const API_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;

function parseArgs(argv) {
  const args = { dir: null, repo: DEFAULT_REPO, tag: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--repo' || a === '--tag') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`${a} 缺少取值`);
      args[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) throw new Error(`未知参数: ${a}`);
    else if (args.dir === null) args.dir = a;
    else throw new Error(`多余的参数: ${a}`);
  }
  if (!args.dir) throw new Error('缺少产物目录，例如 dist-artifacts/macos');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(args.repo)) throw new Error(`--repo 应为 owner/name 形式: ${args.repo}`);
  return args;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GitHub 的错误响应里 message 是给人看的，errors 是字段级明细。 */
function describeError(data) {
  if (!data) return '(无响应内容)';
  const detail = Array.isArray(data.errors) ? data.errors.map((e) => `${e.resource || ''}.${e.field || ''}: ${e.code || ''}`).join('; ') : '';
  return [data.message || JSON.stringify(data).slice(0, 200), detail].filter(Boolean).join(' — ');
}

async function api(method, pathname, { token, body } = {}) {
  const headers = { ...BASE_HEADERS, Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

/** 读取 Release；不存在则创建。并行 job 抢先创建导致 422 时，回读已存在的那个。 */
async function ensureRelease({ repo, tag, token, commitish, ref }) {
  let res = await api('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { token });
  if (res.ok) return { release: res.data, created: false };
  if (res.status !== 404) {
    throw new Error(`查询 Release ${tag} 失败（HTTP ${res.status}）：${describeError(res.data)}`);
  }

  const shortSha = String(commitish).slice(0, 7);
  res = await api('POST', `/repos/${repo}/releases`, {
    token,
    body: {
      tag_name: tag,
      target_commitish: commitish,
      name: `智询 ${tag}`,
      body: [
        '由 Azure Pipelines 自动构建并上传。',
        '',
        `- 提交：\`${shortSha}\`（${ref}）`,
        '- 各平台的安装包与自动更新包见下方附件，由对应的构建 job 分别上传。',
      ].join('\n'),
      draft: false,
      prerelease: false,
    },
  });
  if (res.ok) return { release: res.data, created: true };

  if (res.status === 422) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await sleep(1500);
      const again = await api('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { token });
      if (again.ok) return { release: again.data, created: false };
    }
  }
  throw new Error(`创建 Release ${tag} 失败（HTTP ${res.status}）：${describeError(res.data)}`);
}

async function uploadAsset({ repo, token, release, filePath, name }) {
  // 同名附件先删再传，保证重复运行结果是确定的
  const existing = (release.assets || []).find((a) => a.name === name);
  if (existing) {
    const del = await api('DELETE', `/repos/${repo}/releases/assets/${existing.id}`, { token });
    if (!del.ok) throw new Error(`删除旧附件 ${name} 失败（HTTP ${del.status}）：${describeError(del.data)}`);
  }

  const content = await fs.promises.readFile(filePath);
  const uploadUrl = release.upload_url.replace(/\{.*$/, '');
  let last = null;
  // 删除在服务端完全生效前，同名上传可能短暂返回 422，重试几次
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(2000);
    const res = await fetch(`${uploadUrl}?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: {
        ...BASE_HEADERS,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(content.length),
      },
      body: content,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok) return data;
    last = { status: res.status, data };
    if (res.status !== 422) break;
  }
  throw new Error(`上传 ${name} 失败（HTTP ${last.status}）：${describeError(last.data)}`);
}

/** 递归列出产物目录下的全部文件。 */
function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function fmtSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function currentCommit() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8' }).trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // 与 upload-oss.mjs 一致：没配密钥就跳过，不让可选步骤拖垮构建
  const token = (process.env.GH_TOKEN || '').trim();
  const missingToken = !token || token.startsWith('$(');
  if (missingToken && !args.dryRun) {
    console.log('##vso[task.logissue type=warning]未配置 GH_TOKEN，跳过 GitHub Release 上传（在变量组中添加 GH_TOKEN 即可启用）。');
    return;
  }

  // 标签：--tag > 触发构建的 git 标签 > tauri.conf.json 的版本号
  const branch = (process.env.BUILD_SOURCEBRANCH || '').trim();
  let tag = args.tag;
  if (!tag && branch.startsWith('refs/tags/')) tag = branch.slice('refs/tags/'.length);
  if (!tag) {
    const conf = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'src-tauri/tauri.conf.json'), 'utf8'));
    tag = `v${conf.version}`;
  }
  const commitish = (process.env.BUILD_SOURCEVERSION || '').trim() || currentCommit();
  const ref = branch || '当前提交';

  const dir = path.resolve(ROOT_DIR, args.dir);
  if (!fs.existsSync(dir)) {
    console.log(`##vso[task.logissue type=warning]产物目录不存在，跳过 GitHub Release 上传: ${args.dir}`);
    return;
  }
  const files = listFiles(dir);
  const skipped = files.filter((f) => fs.statSync(f).size === 0);
  const uploads = files.filter((f) => fs.statSync(f).size > 0);
  for (const f of skipped) console.log(`⚠️  跳过空文件: ${path.relative(dir, f)}`);
  if (uploads.length === 0) {
    console.log(`##vso[task.logissue type=warning]产物目录为空，跳过 GitHub Release 上传: ${args.dir}`);
    return;
  }

  console.log('📦 GitHub Release 上传');
  console.log(`   仓库: ${args.repo}   标签: ${tag}   提交: ${String(commitish).slice(0, 7)}（${ref}）`);
  console.log(`   触发方式: ${process.env.BUILD_REASON || '(非 Azure 环境)'}   产物目录: ${args.dir}`);
  for (const f of uploads) console.log(`   - ${path.relative(dir, f)}  (${fmtSize(fs.statSync(f).size)})`);

  if (args.dryRun) {
    console.log('\nℹ️  --dry-run：未发起任何网络请求。');
    return;
  }

  const { release, created } = await ensureRelease({ repo: args.repo, tag, token, commitish, ref });
  console.log(`\n${created ? '✅ 已创建' : '✅ 已找到'} Release ${tag}: ${release.html_url}`);

  const failures = [];
  for (const f of uploads) {
    const name = path.relative(dir, f).split(path.sep).join('/');
    try {
      const asset = await uploadAsset({ repo: args.repo, token, release, filePath: f, name });
      console.log(`   ⬆️  ${name}  ✓  ${fmtSize(fs.statSync(f).size)}`);
      console.log(`      ${asset.browser_download_url}`);
    } catch (err) {
      failures.push(name);
      console.error(`   ⬆️  ${name}  ✗  ${err.message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`以下 ${failures.length} 个附件上传失败: ${failures.join(', ')}`);
  }
  console.log(`\n🎉 已上传 ${uploads.length} 个附件到 GitHub Release ${tag}。`);
}

main().catch((err) => {
  console.error('❌ GitHub Release 上传失败:', err.message);
  process.exit(1);
});
