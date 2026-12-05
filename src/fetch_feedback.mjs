/**
 * 发布后反馈回环：抓各平台已发布视频的评论与数据（全部只读，零写操作）
 *
 * 用法：
 *   node src/fetch_feedback.mjs <slug>            抓 content/<slug>（例：node src/fetch_feedback.mjs 2026-09-06-外资分红）
 *   node src/fetch_feedback.mjs --all             抓 content/ 下所有视频（跳过 _example）
 *   node src/fetch_feedback.mjs --discover        只列各平台最近发布的视频清单（标题对不上时人工定位）
 *   附加：--dry-run 只打印将执行的命令；--platform=xiaohongshu,bilibili 限定平台；--no-browser 跳过视频号（不开 Playwright）
 *
 * 依赖：
 *   - 全局 opencli（日常 Chrome + 扩展登录态，`opencli doctor` 检查）
 *   - 视频号走 src/scraper_shipinhao.mjs（Playwright + .session 登录态）
 *
 * 产出：content/<slug>/feedback/<YYYY-MM-DD>/<platform>.json + _index.json
 *   统一 schema：{platform, status, video, comments[], stats, extra, commands, message, fetchedAt}
 */
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {ROOT, loadConfig, log} from './lib.mjs';

const DRY = process.argv.includes('--dry-run');
const argPlatform = (process.argv.find(a => a.startsWith('--platform=')) || '').split('=')[1];
const NO_BROWSER = process.argv.includes('--no-browser');
const LIST_LIMIT = 30;   // 各平台作品列表拉取条数
const COMMENT_LIMIT = 50;

// ─── opencli 运行器 ─────────────────────────────────────────
// opencli 的 JSON 走 stdout，更新提示/错误走 stderr；错误时输出 yaml（ok: false / error: ...）
function extractJson(text) {
	if (!text) return null;
	const start = text.search(/[\[{]/);
	if (start < 0) return null;
	const src = text.slice(start);
	try { return JSON.parse(src); } catch { /* 尾部可能混入提示，从后往前截 */ }
	for (let end = src.length; end > 1; end--) {
		const ch = src[end - 1];
		if (ch === ']' || ch === '}') {
			try { return JSON.parse(src.slice(0, end)); } catch { /* 继续截 */ }
		}
	}
	return null;
}

function opencli(platform, args, fb) {
	const cmd = ['opencli', platform, ...args, '-f', 'json'];
	const cmdStr = cmd.join(' ');
	if (fb) fb.commands.push(cmdStr);
	if (DRY) {
		log.info(`  [dry-run] ${cmdStr}`);
		return {dry: true, data: null};
	}
	const r = spawnSync('opencli', [platform, ...args, '-f', 'json'], {
		encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024,
	});
	const out = (r.stdout || '') + (r.stderr || '');
	if (r.status !== 0 || /ok:\s*false/.test(out)) {
		const m = out.match(/message:\s*['"]?([^\n'"]+)/);
		const code = out.match(/code:\s*(\w+)/);
		return {ok: false, error: `${code ? code[1] : 'FAIL'}: ${(m ? m[1] : out.slice(0, 200)).trim()}`};
	}
	const data = extractJson(r.stdout);
	if (data === null) return {ok: false, error: `无法解析输出: ${r.stdout.slice(0, 150)}`};
	return {ok: true, data};
}

// ─── 通用工具 ───────────────────────────────────────────────
const norm = (s = '') => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
// 标题双向包含即视为同一作品（平台会追加话题标签/截断标题）
function matchByTitle(list, titles, pick) {
	for (const t of titles) {
		const nt = norm(t);
		if (nt.length < 6) continue;
		const hit = list.find(item => {
			const ni = norm(pick(item));
			return ni && (ni.includes(nt) || nt.includes(ni));
		});
		if (hit) return hit;
	}
	return null;
}

function bvidFromUrl(u = '') {
	const m = String(u).match(/BV[0-9A-Za-z]{10}/);
	return m ? m[0] : null;
}
function youtubeIdFromUrl(u = '') {
	const m = String(u).match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/);
	return m ? m[1] : null;
}

function baseFeedback(platform) {
	return {platform, status: 'error', video: null, comments: [], stats: null, extra: null, commands: [], message: '', fetchedAt: new Date().toISOString()};
}

// ─── 账号定位缓存（.session/feedback_cache.json）────────────
const CACHE_FILE = path.join(ROOT, '.session', 'feedback_cache.json');
function loadCache() {
	try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; }
}
function saveCache(cache) {
	fs.mkdirSync(path.dirname(CACHE_FILE), {recursive: true});
	fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
}

// ─── 小红书 ─────────────────────────────────────────────────
// 数据：creator-notes（列表+统计）+ creator-note-detail（画像/趋势）
// 评论：comments 命令强制要求带 xsec_token 的签名 URL，来源只能是：
//   1) content.json published.xiaohongshu.url（App 分享链接，首选）
//   2) opencli xiaohongshu user <创作者uid>（创作者号主视角，实测常返回空，兜底）
function fetchXiaohongshu(fb, ctx, cache) {
	const anchor = ctx.published?.xiaohongshu || {};
	const titles = ctx.titles;
	log.step('小红书');

	const notes = opencli('xiaohongshu', ['creator-notes', '--limit', String(LIST_LIMIT)], fb);
	if (!notes.ok) { fb.message = `creator-notes 失败: ${notes.error}`; return; }
	const list = Array.isArray(notes.data) ? notes.data : [];
	if (!list.length) { fb.status = 'empty'; fb.message = 'creator-notes 返回空（Chrome 未登录创作者后台？）'; return; }

	let note = null;
	const noteId = anchor.noteId || (anchor.url ? (anchor.url.match(/(?:noteId=|\/(?:explore|search_result|user\/profile\/\w+)\/)(\w{24})/) || [])[1] : null);
	if (noteId) note = list.find(n => n.id === noteId) || {id: noteId};
	if (!note) note = matchByTitle(list, titles, n => n.title);
	if (!note) { fb.status = 'no-match'; fb.message = `creator-notes 前 ${LIST_LIMIT} 条无标题匹配，补 published.xiaohongshu 或跑 --discover 人工核对`; return; }

	fb.status = 'ok';
	fb.video = {id: note.id, title: note.title, date: note.date, url: anchor.url || note.url || null};
	fb.stats = {views: num(note.views), likes: num(note.likes), collects: num(note.collects), comments: num(note.comments)};

	// 详情：曝光/画像/趋势（creator 后台，纯 noteId 即可）
	if (!DRY) {
		const detail = opencli('xiaohongshu', ['creator-note-detail', note.id], fb);
		if (detail.ok) {
			const rows = Array.isArray(detail.data) ? detail.data : [];
			fb.extra = {
				detail: rows.map(r => ({section: r.section, metric: r.metric, value: r.value, extra: r.extra})),
			};
		}
	}

	// 评论（签名 URL 锚点优先）
	let signedUrl = anchor.url && /xsec_token=/.test(anchor.url) ? anchor.url : null;
	if (!signedUrl) {
		// 多账号反查：按 anchor.account 指定账号；未指定则遍历 config 里所有账号
		const accounts = (ctx.config.feedback?.xiaohongshuAccounts || []).filter(a => a.uid && !/待补/.test(a.uid));
		const pinned = anchor.account ? accounts.filter(a => a.name === anchor.account || a.uid === anchor.account) : accounts;
		const targets = (pinned.length ? pinned : accounts).map(a => ({uid: a.uid, name: a.name || a.uid}));
		for (const {uid, name} of targets) {
			const own = opencli('xiaohongshu', ['user', uid, '--limit', String(LIST_LIMIT)], fb);
			if (!own.ok || !Array.isArray(own.data)) continue;
			const hit = own.data.find(n => n.id === note.id) || matchByTitle(own.data, titles, n => n.title);
			if (hit?.url) {
				signedUrl = hit.url;
				fb.extra = {...fb.extra, xhsAccount: name};
				break;
			}
		}
		if (!signedUrl && !targets.length) {
			fb.message = 'config.json feedback.xiaohongshuAccounts 未配置可用 uid（跑 npm run fetch-feedback -- --xhs-whoami 获取）';
		}
	}
	if (!signedUrl) {
		fb.message = '数据已抓取；评论缺签名链接：把 App 分享的笔记链接填到 content.json published.xiaohongshu.url 后重跑';
		return;
	}
	const cm = opencli('xiaohongshu', ['comments', signedUrl, '--limit', String(COMMENT_LIMIT), '--with-replies'], fb);
	if (!cm.ok) { fb.message = `评论抓取失败: ${cm.error}`; return; }
	fb.comments = (Array.isArray(cm.data) ? cm.data : []).map(c => ({
		author: c.author, userId: c.userId, text: c.text, likes: num(c.likes), time: c.time,
		isReply: Boolean(c.is_reply), replyTo: c.reply_to || null,
	}));
}

// ─── B站 ────────────────────────────────────────────────────
// me 拿 uid → user-videos 拿投稿（标题/BV）→ comments（官方 API）
function fetchBilibili(fb, ctx, cache) {
	const anchor = ctx.published?.bilibili || {};
	log.step('B站');

	let uid = cache.bilibiliUid;
	if (!uid && !DRY) {
		const me = opencli('bilibili', ['me'], fb);
		uid = me.ok && me.data?.uid ? me.data.uid : null;
		if (uid) { cache.bilibiliUid = uid; saveCache(cache); }
	}
	if (!uid && !anchor.bvid && !anchor.url) { fb.message = '缺 uid（B站登录态失效？）'; return; }

	const vids = (!DRY && uid)
		? opencli('bilibili', ['user-videos', String(uid), '--limit', String(LIST_LIMIT)], fb)
		: {ok: !DRY, data: []};
	const list = vids.ok && Array.isArray(vids.data) ? vids.data : [];

	let bvid = anchor.bvid || bvidFromUrl(anchor.url) || null;
	let row = bvid ? list.find(v => v.url?.includes(bvid)) : null;
	if (!row) {
		row = matchByTitle(list, ctx.titles, v => v.title);
		if (row) bvid = bvidFromUrl(row.url) || bvid;
	}
	if (!bvid) { fb.status = 'no-match'; fb.message = `user-videos 前 ${LIST_LIMIT} 条无匹配；把 BV号 填到 published.bilibili.bvid 或跑 --discover`; return; }

	fb.status = 'ok';
	fb.video = {id: bvid, title: row?.title || ctx.titles[0] || bvid, url: `https://www.bilibili.com/video/${bvid}`};
	if (row) fb.stats = {views: num(row.plays), likes: num(row.likes), date: row.date};

	const cm = opencli('bilibili', ['comments', bvid, '--limit', String(COMMENT_LIMIT)], fb);
	if (!cm.ok) { fb.message = `评论抓取失败: ${cm.error}`; return; }
	fb.comments = (Array.isArray(cm.data) ? cm.data : []).map(c => ({
		author: c.author, text: c.text, likes: num(c.likes), time: c.time, replies: num(c.replies), id: c.rpid,
	}));
}

// ─── 抖音 ───────────────────────────────────────────────────
// user-videos（含热门评论，每视频≤10条）定位 + videos（creator 后台播放数据）
function fetchDouyin(fb, ctx, cache) {
	const anchor = ctx.published?.douyin || {};
	log.step('抖音');

	let uid = anchor.uid || cache.douyinUid;
	if (!uid && !DRY) {
		const me = opencli('douyin', ['whoami'], fb);
		uid = me.ok && me.data?.id ? me.data.id : null;
		if (uid) { cache.douyinUid = uid; saveCache(cache); }
	}
	if (!uid) { fb.message = '缺 uid（douyin whoami 失败，Chrome 未登录抖音？）'; return; }

	const vids = opencli('douyin', ['user-videos', String(uid), '--limit', '20', '--with_comments', '--comment_limit', '10'], fb);
	if (!vids.ok) { fb.message = `user-videos 失败: ${vids.error}`; return; }
	const list = Array.isArray(vids.data) ? vids.data : [];

	let awemeId = anchor.awemeId || (anchor.url ? (anchor.url.match(/video\/(\d+)/) || [])[1] : null) || null;
	let row = awemeId ? list.find(v => v.aweme_id === awemeId) : null;
	if (!row) {
		row = matchByTitle(list, ctx.titles, v => v.title);
		if (row) awemeId = row.aweme_id;
	}
	if (!row || !awemeId) { fb.status = 'no-match'; fb.message = `user-videos 前 20 条无匹配（抖音仅热评≤10条/视频）；补 published.douyin.awemeId 或跑 --discover`; return; }

	fb.status = 'ok';
	fb.video = {id: awemeId, title: firstLine(row.title), url: `https://www.douyin.com/video/${awemeId}`};
	fb.stats = {likes: num(row.digg_count)};

	// creator 后台播放数据（videos 列表与 user-videos 同 id 域，直接匹配）
	if (!DRY) {
		const cv = opencli('douyin', ['videos', '--limit', '20'], fb);
		if (cv.ok && Array.isArray(cv.data)) {
			const hit = cv.data.find(v => v.aweme_id === awemeId);
			if (hit) fb.stats = {...fb.stats, views: num(hit.play_count), likes: num(hit.digg_count), createTime: hit.create_time};
		}
	}

	fb.comments = (row.top_comments || []).map(c => ({
		author: c.nickname, text: c.text, likes: num(c.digg_count),
	}));
	if (!fb.comments.length) fb.message = '该视频无热门评论（抖音接口仅返回热评≤10条，无楼中楼）';
}

// ─── YouTube ────────────────────────────────────────────────
// channel <handle> 拿最近视频 → comments
function fetchYoutube(fb, ctx, cache) {
	const anchor = ctx.published?.youtube || {};
	const cfg = ctx.config;
	log.step('YouTube');

	const channel = cfg.feedback?.youtubeChannel || cache.youtubeChannel;
	if (!channel) { fb.message = 'config.json 缺 feedback.youtubeChannel（频道 @handle 或 UC channelId）'; return; }

	const ch = opencli('youtube', ['channel', channel, '--limit', '30'], fb);
	if (!ch.ok) { fb.message = `channel 失败: ${ch.error}`; return; }
	// channel 输出是 field/value 表：前段为频道信息，"--- Recent Videos ---" 之后每行 field=标题 value="时长 | views | 时间 | url"
	const rows = Array.isArray(ch.data) ? ch.data : [];
	const recentIdx = rows.findIndex(r => /Recent Videos/.test(r.field || ''));
	const list = recentIdx >= 0 ? rows.slice(recentIdx + 1)
		.map(r => ({title: r.field, url: String(r.value || '').split('|').pop()?.trim()}))
		.filter(v => /youtube\.com\/watch/.test(v.url || '')) : [];
	if (!list.length) { fb.status = 'empty'; fb.message = 'channel 未返回视频列表（登录态/频道名？）'; return; }

	let videoId = anchor.videoId || youtubeIdFromUrl(anchor.url);
	let row = videoId ? list.find(v => youtubeIdFromUrl(v.url) === videoId) : null;
	if (!row) {
		row = matchByTitle(list, ctx.titles, v => v.title);
		if (row) videoId = youtubeIdFromUrl(row.url);
	}
	if (!row || !videoId) { fb.status = 'no-match'; fb.message = `频道最近 30 条无匹配；补 published.youtube.videoId 或核对 feedback.youtubeChannel`; return; }

	fb.status = 'ok';
	fb.video = {id: videoId, title: row.title, url: `https://www.youtube.com/watch?v=${videoId}`};

	const cm = opencli('youtube', ['comments', videoId, '--limit', '100'], fb);
	if (!cm.ok) { fb.message = `评论抓取失败: ${cm.error}`; return; }
	fb.comments = (Array.isArray(cm.data) ? cm.data : []).map(c => ({
		author: c.author, text: c.text, likes: num(c.likes), time: c.time, replies: num(c.replies),
	}));
}

// ─── X ──────────────────────────────────────────────────────
// tweets（自己最近推文）→ thread（原推+全部回复）
function fetchX(fb, ctx) {
	const anchor = ctx.published?.x || {};
	log.step('X');

	const tw = opencli('twitter', ['tweets', '--limit', '30'], fb);
	if (!tw.ok) { fb.message = `tweets 失败: ${tw.error}`; return; }
	const list = Array.isArray(tw.data) ? tw.data : [];

	let tweetId = anchor.tweetId || (anchor.url ? (anchor.url.match(/status\/(\d+)/) || [])[1] : null);
	let row = tweetId ? list.find(t => t.id === tweetId) : null;
	if (!row) {
		row = matchByTitle(list, ctx.titles, t => t.text);
		if (row) tweetId = row.id;
	}
	if (!row || !tweetId) { fb.status = 'no-match'; fb.message = `最近 30 条推文无匹配；补 published.x.tweetId 或 --discover`; return; }

	fb.status = 'ok';
	fb.video = {id: tweetId, title: firstLine(row.text, 60), url: row.url || `https://x.com/i/status/${tweetId}`};
	fb.stats = {likes: num(row.likes), retweets: num(row.retweets), replies: num(row.replies), views: num(row.views)};

	const th = opencli('twitter', ['thread', tweetId, '--limit', '100'], fb);
	if (!th.ok) { fb.message = `thread 抓取失败: ${th.error}`; return; }
	const thread = Array.isArray(th.data) ? th.data : [];
	fb.comments = thread.filter(t => t.id !== tweetId).map(t => ({
		author: t.author, text: t.text, likes: num(t.likes), time: t.created_at, url: t.url, id: t.id,
	}));
}

// ─── 视频号（Playwright 自建抓取，见 scraper_shipinhao.mjs）──
async function fetchShipinhao(fb, ctx) {
	const anchor = ctx.published?.shipinhao || {};
	log.step('视频号（Playwright）');
	if (!anchor.url && !ctx.titles.length) {
		fb.status = 'no-match';
		fb.message = '缺锚点：把视频号网页版视频页链接填到 published.shipinhao.url，或在 content.json 填标题';
		return;
	}
	if (DRY) {
		fb.commands.push('node src/scraper_shipinhao.mjs <slug> [--url ...]');
		log.info('  [dry-run] node src/scraper_shipinhao.mjs');
		return;
	}
	const {fetchShipinhaoFeedback} = await import('./scraper_shipinhao.mjs');
	const r = await fetchShipinhaoFeedback({titles: ctx.titles, anchor: ctx.published?.shipinhao || {}});
	Object.assign(fb, r, {commands: [...fb.commands, ...(r.commands || [])]});
}

// ─── 调度 ───────────────────────────────────────────────────
const num = (v) => { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
const firstLine = (s = '', n = 40) => String(s).split('\n')[0].slice(0, n);

function listContentDirs() {
	const dir = path.join(ROOT, 'content');
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).filter(name => name !== '_example' && fs.statSync(path.join(dir, name)).isDirectory());
}

// 从 content.json 收集所有平台的标题（用于跨平台匹配兜底）
function collectTitles(contentJson, platform) {
	const p = contentJson.platforms || {};
	const titles = [];
	const t = p[platform]?.title || p[platform]?.text;
	if (t) titles.push(t);
	for (const key of Object.keys(p)) {
		const cand = p[key]?.title || p[key]?.text;
		if (cand) titles.push(firstLine(cand, 60));
	}
	return [...new Set(titles)].filter(Boolean);
}

const ADAPTERS = {
	xiaohongshu: {fn: fetchXiaohongshu, label: '小红书'},
	bilibili: {fn: fetchBilibili, label: 'B站'},
	douyin: {fn: fetchDouyin, label: '抖音'},
	youtube: {fn: fetchYoutube, label: 'YouTube'},
	x: {fn: fetchX, label: 'X'},
	shipinhao: {fn: fetchShipinhao, label: '视频号', browser: true},
};

async function processSlug(slug) {
	const dir = path.join(ROOT, 'content', slug);
	const contentPath = path.join(dir, 'content.json');
	if (!fs.existsSync(contentPath)) { log.warn(`${slug}: 无 content.json，跳过`); return null; }
	const content = JSON.parse(fs.readFileSync(contentPath, 'utf8'));
	const cfg = loadConfig();
	const cache = loadCache();
	const day = new Date().toISOString().slice(0, 10);
	const outDir = path.join(dir, 'feedback', day);
	fs.mkdirSync(outDir, {recursive: true});

	log.step(`▶ ${slug}`);
	const results = [];
	for (const [platform, ad] of Object.entries(ADAPTERS)) {
		if (argPlatform && !argPlatform.split(',').includes(platform)) continue;
		if (platform === 'shipinhao' && NO_BROWSER) continue;
		if (cfg.platforms?.[platform]?.enabled === false) { continue; }
		// content.json 没列该平台也没锚点 = 视频没发到这个平台，不白跑
		const inPlan = content.platforms?.[platform] || content.published?.[platform];
		if (!inPlan && !argPlatform) continue;
		const fb = baseFeedback(platform);
		try {
			await ad.fn(fb, {
				slug, content, config: cfg, titles: collectTitles(content, platform),
				published: content.published || {},
			}, cache);
		} catch (e) {
			fb.message = `适配器异常: ${e.message}`;
		}
		if (fb.status === 'ok') {
			log.ok(`${ad.label}: ${fb.comments.length} 条评论`);
		} else {
			log.warn(`${ad.label}: ${fb.status} — ${fb.message}`);
		}
		results.push(fb);
		fs.writeFileSync(path.join(outDir, `${platform}.json`), JSON.stringify(fb, null, 2) + '\n');
	}

	const index = {
		slug, fetchedAt: new Date().toISOString(),
		platforms: results.map(r => ({platform: r.platform, status: r.status, commentCount: r.comments.length, message: r.message})),
	};
	fs.writeFileSync(path.join(outDir, '_index.json'), JSON.stringify(index, null, 2) + '\n');
	log.ok(`落盘: content/${slug}/feedback/${day}/`);
	return results;
}

async function discover() {
	const cache = loadCache();
	log.step('各平台最近发布清单（用于人工定位标题/ID）');
	const show = (label, items, pick) => {
		log.step(`${label}（${items.length} 条）`);
		items.forEach((it, i) => log.info(`${String(i + 1).padStart(2)}. ${pick(it)}`));
	};
	const run = (platform, args) => DRY ? {ok: true, data: []} : opencli(platform, args, null);

	const xhs = run('xiaohongshu', ['creator-notes', '--limit', '10']);
	if (xhs.ok) show('小红书 creator-notes', xhs.data || [], n => `${n.date} | ${n.title} | ${n.views}观看 ${n.comments}评论 | id=${n.id}`);

	const biliMe = run('bilibili', ['me']);
	const biliUid = biliMe.ok ? biliMe.data?.uid : cache.bilibiliUid;
	if (biliUid) {
		const bv = run('bilibili', ['user-videos', String(biliUid), '--limit', '10']);
		if (bv.ok) show('B站 user-videos', bv.data || [], v => `${v.date} | ${v.title} | ${v.plays}播放 | ${v.url}`);
	}

	const dyMe = run('douyin', ['whoami']);
	const dyUid = dyMe.ok ? dyMe.data?.id : cache.douyinUid;
	if (dyUid) {
		const dy = run('douyin', ['videos', '--limit', '10']);
		if (dy.ok) show('抖音 videos', dy.data || [], v => `${v.create_time} | ${firstLine(v.title, 30)} | ${v.play_count}播放 | id=${v.aweme_id}`);
	}

	if (loadConfig().feedback?.youtubeChannel || cache.youtubeChannel) {
		const ch = run('youtube', ['channel', loadConfig().feedback?.youtubeChannel || cache.youtubeChannel, '--limit', '10']);
		if (ch.ok) show('YouTube channel', (ch.data || []).filter(r => /youtube\.com\/watch/.test(r.value || '')), r => `${r.field} | ${r.value}`);
	}

	const tw = run('twitter', ['tweets', '--limit', '10']);
	if (tw.ok) show('X tweets', tw.data || [], t => `${t.created_at} | ${firstLine(t.text, 40)} | id=${t.id}`);

	log.warn('视频号：opencli 无适配器，见 src/scraper_shipinhao.mjs（--recon / 直接抓）');
}

async function xhsWhoami() {
	// 辅助命令：读当前 Chrome 登录的小红书账号 uid（写入 config 的 xiaohongshuAccounts）
	log.step('读当前 Chrome 登录的小红书账号（www.xiaohongshu.com 主站登录的那个号）');
	if (DRY) { log.info('[dry-run] opencli browser xhs/whoami open + eval'); return; }
	const session = 'xiaohongshu/whoami';
	await opencliBrowser(session, 'open', 'https://www.xiaohongshu.com/user/profile/me');
	await sleep(6000);
	const r = opencliBrowser(session, 'eval', `(()=>{const s=window.__INITIAL_STATE__; const v=s?.user?.userInfo?._value||{}; const uid=v.userId||v.id; if(!uid){const m=location.href.match(/user\\/profile\\/([0-9a-f]{24})/); return JSON.stringify({uid:m?m[1]:null, nick:v.nickname||''})} return JSON.stringify({uid, nick:v.nickname})})()`);
	const jsonStr = (r.match(/\{[^{}]*uid[^{}]*\}/) || [])[0];
	try {
		const {uid, nick} = JSON.parse(jsonStr || '{}');
		if (uid) log.ok(`uid=${uid} 昵称=${nick}（把这一条加进 config.json feedback.xiaohongshuAccounts）`);
		else log.warn('未取到（主站未登录？在 Chrome 登录后重跑）');
	} catch { log.warn(`输出异常: ${String(r).slice(0, 200)}`); }
	await opencliBrowser(session, 'close', '');
}

// opencli browser 子命令（非 JSON 输出，仅打印；session 含斜杠整体一个参数，如 "xiaohongshu/whoami"）
function opencliBrowser(session, action, arg) {
	const args = ['browser', session, action];
	if (arg) args.push(arg);
	const r = spawnSync('opencli', args, {encoding: 'utf8', timeout: 120_000});
	const out = ((r.stdout || '') + (r.stderr || '')).trim();
	if (out) console.log(out.split('\n').filter(l => !/Update available|npm install/.test(l)).join('\n'));
	return out;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
	const args = process.argv.slice(2);
	if (args.includes('--xhs-whoami')) { await xhsWhoami(); return; }
	if (args.includes('--discover')) { await discover(); return; }

	let slugs = args.filter(a => !a.startsWith('--'));
	if (args.includes('--all')) slugs = listContentDirs();
	if (!slugs.length) {
		console.log(`用法：
  node src/fetch_feedback.mjs <slug>        抓指定视频
  node src/fetch_feedback.mjs --all         抓 content/ 下所有视频
  node src/fetch_feedback.mjs --discover    列各平台最近发布清单（人工定位）
  附加：--dry-run / --platform=xiaohongshu,bilibili / --no-browser`);
		console.log(`\ncontent/ 下现有视频: ${listContentDirs().join(', ') || '（无）'}`);
		return;
	}
	if (DRY) log.warn('dry-run 模式：只打印命令，不实际执行');
	for (const slug of slugs) await processSlug(slug);
}

main().catch(e => { console.error(e); process.exit(1); });
