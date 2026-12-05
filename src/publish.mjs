/**
 * 发布（CLI 薄壳）：打开各平台上传页 → 自动上传+填单 → 停下等你人工点【发布】。
 * 引擎在 core.mjs（Web 控制台共用）。红线：本工具永不代点发布。
 *
 * 用法：
 *   npm run publish -- /path/xxx.mp4 [--title "标题"] [--desc "正文"]
 *                     [--cover /p/cover.png] [--only=douyin,xiaohongshu] [--account=account-b]
 *   或给 content.json（各平台独立文案）路径；视频旁同名 .txt/.png 自动识别。
 */
import path from 'node:path';
import fs from 'node:fs';
import {loadConfig, waitEnter, log, fileExists} from './lib.mjs';
import {platforms} from './platforms.mjs';
import {buildPlan, runJobs, closeAllCtx} from './core.mjs';

// ─── 解析参数（与旧版一致） ───────────────────────────────
const args = process.argv.slice(2);
const getFlag = (name) => {
	const hit = args.find((a) => a.startsWith(`--${name}=`));
	if (hit) return hit.split('=').slice(1).join('=');
	const i = args.indexOf(`--${name}`);
	if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
	return null;
};
const positional = args.filter((a) => !a.startsWith('--'));
const flagValues = new Set(['title', 'desc', 'cover', 'only'].map(getFlag).filter(Boolean));
const inputPath = positional.find((a) => !flagValues.has(a));

if (!inputPath) {
	console.error('用法: npm run publish -- <视频路径> [--title "..."] [--desc "..."] [--only=douyin,xiaohongshu]');
	process.exit(1);
}

const abs = path.isAbsolute(inputPath) ? inputPath : path.resolve(process.cwd(), inputPath);
if (!fileExists(abs)) {
	console.error(`找不到：${abs}`);
	process.exit(1);
}

// ─── 解析视频 + 文案 ────────────────────────────────────
let videoPath, coverPath = getFlag('cover');
let perPlatform = null;

if (abs.endsWith('.json')) {
	const spec = JSON.parse(fs.readFileSync(abs, 'utf8'));
	const base = path.dirname(abs);
	videoPath = path.isAbsolute(spec.video) ? spec.video : path.join(base, spec.video);
	if (!coverPath && spec.cover) coverPath = path.isAbsolute(spec.cover) ? spec.cover : path.join(base, spec.cover);
	perPlatform = spec.platforms;
} else {
	videoPath = abs;
	let title = getFlag('title') || '';
	let desc = getFlag('desc') || '';
	const sidecar = abs.replace(/\.[^.]+$/, '') + '.txt';
	if (!title && !desc && fileExists(sidecar)) {
		const lines = fs.readFileSync(sidecar, 'utf8').trim().split('\n');
		title = lines[0] || '';
		desc = lines.join('\n');
		log.info(`读到同名文案：${path.basename(sidecar)}`);
	}
	if (!coverPath) {
		for (const ext of ['.png', '.jpg', '.jpeg']) {
			const c = abs.replace(/\.[^.]+$/, '') + ext;
			if (fileExists(c)) { coverPath = c; break; }
		}
	}
	const body = desc || title;
	perPlatform = {
		xiaohongshu: {title, body},
		douyin: {title, body},
		shipinhao: {title, body},
		youtube: {title, description: body, tags: []},
		x: {text: [title, desc].filter(Boolean).join('\n\n')},
		tiktok: {title, body},
		instagram: {title, body},
	};
}

if (!fileExists(videoPath)) {
	console.error(`找不到视频文件：${videoPath}`);
	process.exit(1);
}

const onlyArg = getFlag('only');
const onlyList = onlyArg ? onlyArg.split(',').map((s) => s.trim()) : null;

const cfg = loadConfig();
const targets = Object.entries(cfg.platforms).filter(([id, p]) =>
	p.enabled && platforms[id] && perPlatform[id] && (!onlyList || onlyList.includes(id)));

if (targets.length === 0) {
	console.error('没有可发布的平台（检查 config.json 的 enabled，或 --only 拼写）。');
	process.exit(1);
}

console.log(`\n\x1b[36m视频：\x1b[0m ${videoPath}`);
if (coverPath) console.log(`\x1b[36m封面：\x1b[0m ${coverPath}`);
console.log(`\x1b[36m平台：\x1b[0m ${targets.map(([id, p]) => p.name).join('、')}`);
console.log('\n流程：每个平台自动打开上传页、传视频、填文案，然后停下——你核对无误后【自己点发布】，回终端按回车进下一个。\n');

// ─── 交给引擎执行（fill 模式；gate=人工闸门） ───
// --account 指定账号 profile；默认 main 保持兼容；多账号必须用对应 profile 否则串号。
const publishAccount = getFlag('account') || 'main';
console.log(`\x1b[36m账号：\x1b[0m ${publishAccount}`);
const selections = targets.map(([id]) => ({platform: id, account: publishAccount, mode: 'fill'}));
const jobs = buildPlan({videoPath, coverPath, perPlatform, selections});

const onEvent = (e) => {
	if (e.step === 'start') log.step(cfg.platforms[e.platform]?.name || e.platform);
};

await runJobs(jobs, {
	onEvent,
	gate: async (job, {text}) => {
		if (text) {
			console.log('\n\x1b[90m----- 本平台文案（可复制）-----\x1b[0m');
			console.log(text);
			console.log('\x1b[90m--------------------------------\x1b[0m');
		}
		await waitEnter(`请在浏览器核对【${job.pcfg.name}】，确认后【自己点发布】`);
		log.ok(`${job.pcfg.name} 完成`);
	},
});

console.log('\n\x1b[32m全部平台走完啦！🎉\x1b[0m\n');
await waitEnter('按回车关闭浏览器');
await closeAllCtx();
process.exit(0);
