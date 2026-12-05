#!/usr/bin/env node
/**
 * 新电脑一键环境安装（幂等，跑多少遍都安全）：
 *   ① Node 版本检查 → ② npm install → ③ 下载 Playwright Chromium → ④ opencli 自检
 * 用法：npm run setup ；macOS 也可双击「在新电脑安装环境.command」
 *
 * ④ 是「可选但强烈建议」：opencli 只服务「发布后抓评论/数据」那条线（fetch-feedback），
 *    发布本身不依赖它。所以缺失时只告警、不中断——但一定要出声，
 *    否则新机器上数据回环会静默失效，人还以为脚本坏了。
 */
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sh = (cmd, args) => spawnSync(cmd, args, {stdio: 'inherit', cwd: ROOT, shell: process.platform === 'win32'});
const capture = (cmd, args) => spawnSync(cmd, args, {encoding: 'utf8', cwd: ROOT, shell: process.platform === 'win32'});

console.log('\n▸ 1/4 检查 Node 版本');
const major = Number(process.versions.node.split('.')[0]);
if (major < 18) {
	console.error(`  ✗ Node ${process.versions.node} 太旧。请先安装 Node 20 LTS：https://nodejs.org ，装完重跑本命令。`);
	process.exit(1);
}
console.log(`  ✓ Node ${process.versions.node}`);

console.log('\n▸ 2/4 安装 npm 依赖（juice / marked / playwright / sharp，首次约 1-2 分钟）');
let ok = sh('npm', ['install']).status === 0;
if (!ok) {
	console.log('  默认 npm 缓存不可用，换临时缓存重试…');
	ok = sh('npm', ['install', '--cache', '/tmp/npm-cache-pushpublic']).status === 0;
}
if (!ok) { console.error('  ✗ npm install 失败——把上面的报错发给 AI 帮你看'); process.exit(1); }

console.log('\n▸ 3/4 下载 Playwright Chromium 浏览器（约 100MB，一次性；已装则秒过）');
if (sh('npx', ['playwright', 'install', 'chromium']).status !== 0) {
	console.error('  ✗ Chromium 下载失败——检查网络后重跑 npm run setup');
	process.exit(1);
}

// 装完必须真验一遍：`playwright install` 返回 0 不等于浏览器真的落地了
// （2026-09-12 实测踩过：npm install 跑了、浏览器没下，结果所有浏览器操作全挂，只有公众号文章能用）
console.log('\n▸ 自检：确认浏览器真的能起来');
let browserOk = false;
try {
	const {chromium} = await import('playwright');
	const execPath = chromium.executablePath();
	const fs = await import('node:fs');
	browserOk = fs.existsSync(execPath);
	console.log(browserOk ? `  ✓ 浏览器就位：${execPath}` : `  ✗ 浏览器仍缺失：${execPath}`);
} catch (e) {
	console.log('  ✗ 自检失败：' + e.message);
}
if (!browserOk) {
	console.error('  ✗ 浏览器没装上——登录 / 发布 / 控制台的身份检测都会失败。重跑本命令或手动 npx playwright install chromium。');
	process.exit(1);
}

console.log('\n▸ 4/4 检查 opencli（「发布后抓评论/数据」用，可选；不装不影响发布）');
const ocVer = capture('opencli', ['--version']);
const hasOpencli = !ocVer.error && ocVer.status === 0;
if (!hasOpencli) {
	console.log('  ⚠ 没装 opencli —— 只影响数据回环（fetch-feedback），发布/草稿/公众号文章都不受影响。');
	console.log('    要装的话（任选一行，在终端执行）：');
	console.log('      npm install -g --allow-scripts=@jackwener/opencli @jackwener/opencli');
	console.log('    装完还差一步「浏览器桥扩展」，见 README「发布后数据回环」一节。');
} else {
	console.log(`  ✓ opencli ${String(ocVer.stdout || '').trim()}`);
	// 扩展连没连上——opencli 靠 Chrome 扩展复用你日常浏览器的登录态，没连上就抓不到数据
	const doc = capture('opencli', ['doctor']);
	const docOut = String(doc.stdout || '') + String(doc.stderr || '');
	if (/\[OK\]\s*Extension/.test(docOut)) {
		console.log('  ✓ 浏览器桥扩展已连接（Chrome 登录态可复用）');
	} else {
		console.log('  ⚠ 浏览器桥扩展没连上（opencli doctor 显示 Extension: not connected）');
		console.log('    加载方式：Chrome 地址栏输入  chrome://extensions  → 打开右上角「开发者模式」');
		console.log('      → 点「加载已解压的扩展程序」→ 选择 ~/opencli-extension（含 manifest.json 的那个文件夹）');
		console.log('    扩展要装进你**日常登录各平台**的那个 Chrome 配置文件里，这是它复用登录态的前提。');
	}
}

console.log(`
✅ 环境就绪！接下来三步：
  1. 双击「启动发布控制台.command」（或 npm run dashboard）
  2. 页面点「🔍 身份检测」→ 对红点胶囊扫码登录各平台
  3. 若公众号文章报 40164/IP 白名单：把报错里提示的 IP 加进微信公众平台 → 设置 → 安全中心 → IP 白名单
`);
