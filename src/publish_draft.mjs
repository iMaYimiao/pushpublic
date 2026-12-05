/**
 * 视频草稿（CLI 薄壳）：YouTube 走纯 API（private），其余平台浏览器自动化填单后自动点存草稿。
 * 引擎在 core.mjs（Web 控制台共用）。
 *
 * 用法：
 *   npm run publish-draft -- <video.mp4> [--md "Obsidian.md"] [--title ".."] [--desc ".."] [--only=bilibili,youtube]
 *   --md  解析约定见 core.mjs parseMarkdownDraft；--dry 只预览不推送。
 */
import path from 'node:path';
import fs from 'node:fs';
import {loadConfig, log, fileExists} from './lib.mjs';
import {platforms} from './platforms.mjs';
import {buildPlan, runJobs, getCtx, closeAllCtx, buildPerPlatformFromMarkdown, platformTags} from './core.mjs';

const args = process.argv.slice(2);
const getFlag = (name) => {
	const hit = args.find((a) => a.startsWith(`--${name}=`));
	if (hit) return hit.split('=').slice(1).join('=');
	const i = args.indexOf(`--${name}`);
	if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
	return null;
};
const positional = args.filter((a) => !a.startsWith('--'));
const mdFlag = getFlag('md');
const mdPositional = positional.find((a) => /\.(md|markdown)$/i.test(a));
const mdPath = mdFlag || mdPositional || null;
const inputPath = positional.find((a) => !/\.(md|markdown)$/i.test(a));

if (!inputPath) {
	console.error('用法: npm run publish-draft -- <视频路径> [--md "Obsidian.md"] [--title "..."] [--desc "..."] [--only=bilibili,youtube]');
	process.exit(1);
}

const abs = path.isAbsolute(inputPath) ? inputPath : path.resolve(process.cwd(), inputPath);
if (!fileExists(abs)) {
	console.error(`找不到：${abs}`);
	process.exit(1);
}

let videoPath, coverPath = getFlag('cover');
let perPlatform = null;

if (mdPath) {
	if (!fileExists(mdPath)) {
		console.error(`找不到 markdown：${mdPath}`);
		process.exit(1);
	}
	videoPath = abs;
	perPlatform = buildPerPlatformFromMarkdown(mdPath);
	log.info(`已载入 Obsidian markdown 文案：${path.basename(mdPath)}`);

	if (args.includes('--dry')) {
		console.log('\n\x1b[36m[--dry-run] markdown 解析预览：\x1b[0m');
		for (const [id, spec] of Object.entries(perPlatform)) {
			const title = spec.title || '';
			const desc = spec.body || spec.description || '';
			console.log(`\n\x1b[33m[${id}]\x1b[0m 标题(${[...title].length}字): ${title}`);
			console.log(`描述: ${desc.replace(/\n/g, ' ⏎ ').slice(0, 220)}`);
			if (spec.tags?.length) console.log(`标签(${spec.tags.length}): ${spec.tags.join(', ')}`);
		}
		console.log('\n\x1b[32m（dry-run 未推送，请确认后去掉 --dry 重新运行）\x1b[0m\n');
		process.exit(0);
	}
} else if (abs.endsWith('.json')) {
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
		bilibili: {title, body},
		youtube: {title, description: body, tags: []},
	};
}

if (!fileExists(videoPath)) {
	console.error(`找不到视频文件：${videoPath}`);
	process.exit(1);
}

const onlyArg = getFlag('only');
const onlyList = onlyArg ? onlyArg.split(',').map((s) => s.trim()) : null;
const cfg = loadConfig();

// 草稿模式固定顺序（与旧版一致）：YouTube API 最先静默执行，然后浏览器平台
const selections = [];
if (cfg.youtube_api?.enabled && perPlatform.youtube && (!onlyList || onlyList.includes('youtube'))) {
	selections.push({platform: 'youtube', account: 'main', mode: 'draft'});
}
for (const id of ['shipinhao', 'bilibili', 'xiaohongshu', 'douyin', 'tiktok', 'instagram']) {
	if (cfg.platforms?.[id]?.enabled && platforms[id] && perPlatform[id] && (!onlyList || onlyList.includes(id))) {
		selections.push({platform: id, account: 'main', mode: 'draft'});
	}
}

const jobs = buildPlan({videoPath, coverPath, perPlatform, selections});
if (jobs.length === 0) {
	console.error('没有可发布草稿的平台（检查 config.json 的 enabled，或 --only 拼写）。');
	process.exit(1);
}

const apiJobs = jobs.filter((j) => j.kind === 'api');
const browserJobs = jobs.filter((j) => j.kind === 'browser');

console.log(`\n\x1b[36m视频：\x1b[0m ${videoPath}`);
if (coverPath) console.log(`\x1b[36m封面：\x1b[0m ${coverPath}`);
console.log(`\x1b[36mAPI平台：\x1b[0m ${apiJobs.map((j) => j.pcfg.name).join('、') || '（无）'}`);
console.log(`\x1b[36m浏览器平台：\x1b[0m ${browserJobs.map((j) => j.pcfg.name).join('、') || '（无）'}\n`);

const onEvent = (e) => {
	if (e.step === 'start') log.step(`${(cfg.platforms[e.platform]?.name) || e.name || e.platform}${e.msg ? `（${e.msg}）` : ''}`);
	if (e.step === 'warn') log.warn(e.msg);
};

const results = await runJobs(jobs, {onEvent});

for (const r of results) {
	const name = r.job.pcfg.name || r.job.id;
	if (r.ok) {
		if (r.job.kind === 'api') log.ok(`${name} 草稿已提交：${r.detail?.id || ''}`);
		else log.ok(`${name} 已完成草稿保存（标签页保持打开）`);
	} else {
		log.warn(`${name} 失败：${r.error}`);
		if (r.error?.includes('token') || r.error?.includes('auth')) log.info('请先运行 npm run youtube-login 完成授权');
	}
}

// 浏览器路线：保持打开（同旧版），并附送 YouTube Studio 草稿页
if (browserJobs.length > 0) {
	try {
		const ctx = await getCtx('main');
		const yt = await ctx.newPage();
		await yt.goto('https://studio.youtube.com/content', {waitUntil: 'domcontentloaded'});
		log.ok('已打开 YouTube Studio 草稿箱页面（只读）');
	} catch {}
	console.log('\n\x1b[32m✅ 各平台草稿已保存，浏览器保持打开（每平台一个标签页）。检查完如需关闭，请告诉我。\x1b[0m\n');
	await new Promise(() => {});
}

console.log('\n\x1b[32m全部草稿操作完成！请登录各平台检查草稿箱。\x1b[0m\n');
await closeAllCtx();
process.exit(0);
