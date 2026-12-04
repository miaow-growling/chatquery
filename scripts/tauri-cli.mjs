#!/usr/bin/env node
/**
 * 统一的 Tauri CLI 入口。
 *
 * 为什么不用 `npx --prefix frontend tauri`：
 * 1. npx 只按名字找本地 bin，一旦 frontend/node_modules 里没装到 @tauri-apps/cli
 *    （缓存还原不完整、依赖被 --omit=dev 裁剪等），它会静默回退去 npm 仓库下载
 *    名为 `tauri` 的包；那个包没有 bin，最终只会报一句
 *    `npm error could not determine executable to run`，完全看不出真实原因。
 * 2. 本脚本直接指向本地安装的 CLI 入口，找不到就给出可执行的修复提示。
 *
 * 注意：Tauri v2 只从 cwd 或 cwd/src-tauri 查找 tauri.conf.json，
 * 因此必须保持在仓库根目录执行，不能 cd 到 frontend。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * 解析本地 @tauri-apps/cli 的入口文件。
 * @param {string} [rootDir] 仓库根目录
 * @returns {string} tauri.js 的绝对路径
 */
export function resolveTauriCli(rootDir = ROOT_DIR) {
  const cliPath = path.join(
    rootDir,
    'frontend',
    'node_modules',
    '@tauri-apps',
    'cli',
    'tauri.js'
  );
  if (!fs.existsSync(cliPath)) {
    const err = new Error(
      `未找到本地 Tauri CLI: ${cliPath}\n` +
        '请在仓库根目录安装前端依赖后重试: npm --prefix frontend install --include=dev'
    );
    err.exitCode = 1;
    throw err;
  }
  return cliPath;
}

/**
 * 以仓库根为工作目录调用 Tauri CLI。
 * @param {string[]} args 透传给 tauri 的参数，例如 ['build', '--ci']
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, rootDir?: string }} [options]
 */
export function runTauri(args, { env = process.env, cwd = ROOT_DIR, rootDir = ROOT_DIR } = {}) {
  const cliPath = resolveTauriCli(rootDir);
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const err = new Error(
      `Tauri CLI 执行失败（退出码 ${result.status ?? 'unknown'}）: tauri ${args.join(' ')}`
    );
    err.exitCode = result.status || 1;
    throw err;
  }
  return result;
}

// 作为命令行脚本直接运行时透传参数
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    runTauri(process.argv.slice(2));
  } catch (err) {
    console.error(`\n❌ ${err.message}`);
    process.exit(err.exitCode || 1);
  }
}
