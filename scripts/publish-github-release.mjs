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
 * 附件名：GitHub 存储附件时会改写文件名——去掉非 ASCII 字符（智询_0.1.1_amd64.deb 会变成
 * _0.1.1_amd64.deb），开头的点也会被去掉（智询.app.tar.gz 会变成 app.tar.gz）——所以上传前
 * 主动改成可读的 ASCII 名：产品名换成 ChatQuery，"免安装绿色版" 换成 portable。
 * 只影响 GitHub Release 上的附件名，OSS 上的文件名不变。
 * 重新运行时会删除此前被剥离坏的旧附件、误传的打包中间文件，不需要手动清理。
 *
 * 三个平台的 job 并行执行，可能同时创建同一个 Release：创建冲突时改为读取已存在的那个。
 * 同名附件先删再传，重复运行不会因"附件已存在"失败。上传后回读一次，确认附件都在、旧附件已清理。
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
// 产品名在 GitHub Release 附件名中的 ASCII 写法
const ASCII_PRODUCT = 'ChatQuery';
// 打 .deb 包时的中间文件，不是产物；此前误传过的，重新运行时删掉
const JUNK_NAMES = ['control.tar.gz', 'data.tar.gz', 'debian-binary'];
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

/** 去掉非 ASCII 字符。 */
const stripNonAscii = (name) => name.replace(/[^\x20-\x7E]/g, '');

/**
 * 早期版本直接用中文文件名上传时，GitHub 实际存下来的附件名：去掉非 ASCII 字符后，
 * 开头的点也会被去掉（智询.app.tar.gz → app.tar.gz）。用来找到那些被改坏的旧附件。
 */
const githubLegacyName = (name) => stripNonAscii(name).replace(/^\.+/, '');

/** 把产物文件名转成 GitHub 上可读的 ASCII 名。 */
function toAsciiName(name, productName) {
  let out = name;
  if (productName) out = out.split(productName).join(ASCII_PRODUCT);
  return out.split('免安装绿色版').join('portable');
}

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

/**
 * 删除 Release 上的一个附件，并从本地快照里移除。
 * 并行的 job 可能已经删过同一个附件，404 视为完成，不算失败。
 */
async function deleteAsset({ repo, token, assets, asset, reason }) {
  const res = await api('DELETE', `/repos/${repo}/releases/assets/${asset.id}`, { token });
  if (!res.ok && res.status !== 404) {
    throw new Error(`删除旧附件 ${asset.name} 失败（HTTP ${res.status}）：${describeError(res.data)}`);
  }
  const index = assets.indexOf(asset);
  if (index >= 0) assets.splice(index, 1);
  console.log(res.ok ? `   🗑  已删除旧附件 ${asset.name}（${reason}）` : `   🗑  旧附件 ${asset.name} 已被并行的 job 删除`);
}

/**
 * 决定每个文件的 GitHub 附件名。
 * - 同名附件先删后传，保证重复运行结果是确定的
 * - 中文原名被 GitHub 剥离过的旧附件：改成 ASCII 名后名字变了，旧的那份要删
 */
function planUploads({ files, dir, productName }) {
  const skipped = [];
  const notes = [];
  const uploads = [];
  const seen = new Map();
  for (const file of files) {
    const original = path.relative(dir, file).split(path.sep).join('/');
    if (JUNK_NAMES.includes(path.basename(file))) {
      skipped.push({ original, reason: '打包中间文件' });
      continue;
    }
    if (productName && [`${productName}.app.tar.gz`, `${productName}.app.tar.gz.sig`].includes(path.basename(file))) {
      // 不带架构的 .app.tar.gz 是 OSS 用的兼容别名，内容与 x64 那份相同
      skipped.push({ original, reason: '仅 OSS 使用的兼容别名' });
      continue;
    }
    if (fs.statSync(file).size === 0) {
      skipped.push({ original, reason: '空文件' });
      continue;
    }
    let name = toAsciiName(original, productName);
    const cleaned = stripNonAscii(name);
    if (cleaned !== name) {
      notes.push(`${original} 的文件名含无法映射的中文，按 ${cleaned} 上传`);
      name = cleaned;
    }
    if (seen.has(name)) throw new Error(`两个文件改写成同一个附件名 ${name}: ${seen.get(name)} 与 ${original}`);
    seen.set(name, original);
    const legacyName = githubLegacyName(original);
    uploads.push({ file, original, name, legacyName: legacyName !== name ? legacyName : null });
  }
  return { skipped, notes, uploads };
}

async function uploadAsset({ token, uploadUrl, item }) {
  const content = await fs.promises.readFile(item.file);
  let last = null;
  // 删除在服务端完全生效前，同名上传可能短暂返回 422，重试几次
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(2000);
    const res = await fetch(`${uploadUrl}?name=${encodeURIComponent(item.name)}`, {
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
  throw new Error(`上传 ${item.name} 失败（HTTP ${last.status}）：${describeError(last.data)}`);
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

  const conf = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'src-tauri/tauri.conf.json'), 'utf8'));
  const productName = conf.productName || '智询';

  // 标签：--tag > 触发构建的 git 标签 > tauri.conf.json 的版本号
  const branch = (process.env.BUILD_SOURCEBRANCH || '').trim();
  let tag = args.tag;
  if (!tag && branch.startsWith('refs/tags/')) tag = branch.slice('refs/tags/'.length);
  if (!tag) tag = `v${conf.version}`;
  const commitish = (process.env.BUILD_SOURCEVERSION || '').trim() || currentCommit();
  const ref = branch || '当前提交';

  const dir = path.resolve(ROOT_DIR, args.dir);
  if (!fs.existsSync(dir)) {
    console.log(`##vso[task.logissue type=warning]产物目录不存在，跳过 GitHub Release 上传: ${args.dir}`);
    return;
  }

  const { skipped, notes, uploads } = planUploads({ files: listFiles(dir), dir, productName });
  for (const s of skipped) console.log(`⚠️  不上传: ${s.original}（${s.reason}）`);
  for (const n of notes) console.log(`ℹ️  ${n}`);
  if (uploads.length === 0) {
    console.log(`##vso[task.logissue type=warning]产物目录为空，跳过 GitHub Release 上传: ${args.dir}`);
    return;
  }

  console.log('📦 GitHub Release 上传');
  console.log(`   仓库: ${args.repo}   标签: ${tag}   提交: ${String(commitish).slice(0, 7)}（${ref}）`);
  console.log(`   触发方式: ${process.env.BUILD_REASON || '(非 Azure 环境)'}   产物目录: ${args.dir}`);
  for (const item of uploads) {
    const renamed = item.name !== item.original ? `  ←  ${item.original}` : '';
    console.log(`   - ${item.name}  (${fmtSize(fs.statSync(item.file).size)})${renamed}`);
  }

  // 重新运行时需要清理的旧附件：被 GitHub 剥离过中文名的、此前误传的打包中间文件
  const staleNames = [...new Set([...uploads.map((u) => u.legacyName), ...JUNK_NAMES].filter(Boolean))];
  const staleSkipped = skipped.map((s) => githubLegacyName(s.original)).filter((n) => n && !uploads.some((u) => u.name === n));
  const allStale = [...new Set([...staleNames, ...staleSkipped])];

  if (args.dryRun) {
    if (allStale.length > 0) {
      console.log('\n   如 Release 上存在以下旧附件，正式运行时会先删除：');
      for (const n of allStale) console.log(`     · ${n}`);
    }
    console.log('\nℹ️  --dry-run：未发起任何网络请求。');
    return;
  }

  const { release, created } = await ensureRelease({ repo: args.repo, tag, token, commitish, ref });
  console.log(`\n${created ? '✅ 已创建' : '✅ 已找到'} Release ${tag}: ${release.html_url}`);
  const assets = release.assets || [];

  // 先清理旧附件，再上传。assets 是本次运行内的快照，删除后同步移除
  for (const name of allStale) {
    const hit = assets.find((a) => a.name === name);
    if (hit) {
      await deleteAsset({ repo: args.repo, token, assets, asset: hit, reason: JUNK_NAMES.includes(name) ? '打包中间文件' : '中文文件名被 GitHub 剥离' });
    }
  }
  for (const item of uploads) {
    const hit = assets.find((a) => a.name === item.name);
    if (hit) await deleteAsset({ repo: args.repo, token, assets, asset: hit, reason: '同名替换' });
  }

  const uploadUrl = release.upload_url.replace(/\{.*$/, '');
  const failures = [];
  const failedItems = new Set();
  for (const item of uploads) {
    try {
      const asset = await uploadAsset({ token, uploadUrl, item });
      console.log(`   ⬆️  ${item.name}  ✓  ${fmtSize(fs.statSync(item.file).size)}`);
      console.log(`      ${asset.browser_download_url}`);
    } catch (err) {
      failedItems.add(item);
      failures.push(`${item.name}（${err.message}）`);
      console.error(`   ⬆️  ${item.name}  ✗  ${err.message}`);
    }
  }

  // 回读一次确认最终状态：接口返回成功不等于附件已出现在 Release 上，旧附件也可能没删干净
  const final = await api('GET', `/repos/${args.repo}/releases/tags/${encodeURIComponent(tag)}`, { token });
  if (!final.ok) throw new Error(`回读 Release ${tag} 失败（HTTP ${final.status}）：${describeError(final.data)}`);
  const finalNames = [...new Set((final.data.assets || []).map((a) => a.name))];
  // 已经报过失败的不再重复报，只看其余"上传成功"的是否真的在
  const missing = uploads.filter((u) => !failedItems.has(u) && !finalNames.includes(u.name)).map((u) => u.name);
  if (missing.length > 0) failures.push(`${missing.join('、')}（上传接口返回成功，但回读时不在 Release 上）`);
  if (failures.length > 0) {
    throw new Error(`以下附件未能上传到 Release ${tag}：\n${failures.map((f) => `   - ${f}`).join('\n')}`);
  }
  const leftover = allStale.filter((n) => finalNames.includes(n));
  if (leftover.length > 0) {
    console.log(`##vso[task.logissue type=warning]Release 上仍有 ${leftover.length} 个旧附件未被清理，稍后重新运行即可：${leftover.join('、')}`);
  }
  console.log(`\n🎉 已上传 ${uploads.length} 个附件到 GitHub Release ${tag}，该 Release 现有 ${finalNames.length} 个附件。`);
}

export { main };

/**
 * 直接用 node 运行本文件时为真；被别的脚本 import 时为假。
 * Node 解析入口模块时取的是真实路径，而 process.argv[1] 可能是经软链接的路径
 * （macOS 的 /tmp 就是 /private/tmp 的软链接），两侧都取真实路径再比较，
 * 否则会被误判成"被 import"，什么都不做却以成功退出。
 */
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    // process.argv[1] 不是存在的文件（如 node -e、从标准输入读取），不是直接运行
    return false;
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error('❌ GitHub Release 上传失败:', err.message);
    process.exit(1);
  });
}
