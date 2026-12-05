/**
 * 视频号评论/数据抓取（Playwright + .session 登录态，opencli 无视频号适配器）
 *
 * 全程只读浏览：不点击发布/删除/修改类按钮；仅点「互动管理→评论→视频卡片」加载评论接口并拦截响应。
 * 首次运行需在弹出的浏览器里扫码登录一次，之后 .session/ 长期持有。
 *
 * 原理（2026-09-06 侦察确认）：
 *   - 创作者平台是 SPA：点击「互动管理→评论」进入评论管理页（iframe micro/interaction/comment）
 *   - 页面自动 POST post_list 拿视频列表（含 播放/赞/评论/转发/收藏 统计 + objectId）
 *   - 点击视频卡片触发 POST comment/comment_list（响应含评论+楼中楼，签名头无法离线伪造，必须走 UI 点击）
 *
 * 用法：
 *   node src/scraper_shipinhao.mjs --recon                          侦察（登录态检查 + 页面结构）
 *   node src/scraper_shipinhao.mjs <slug>                           抓 content/<slug> 的视频号评论，落盘 feedback/<日期>/shipinhao.json
 *
 * 锚点（content.json → published.shipinhao）：可选 objectId；否则按标题匹配左侧视频列表。
 */
import fs from 'node:fs';
import path from 'node:path';
import {ROOT, openBrowser, log} from './lib.mjs';

const rand = (a, b) => a + Math.random() * (b - a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const num = (v) => { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
const norm = (s = '') => String(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** 等待人工扫码（检测不到登录态时） */
async function ensureLogin(page) {
	const loggedIn = () => page.url().includes('/platform') && !page.url().includes('login');
	if (loggedIn()) return true;
	log.warn('请在弹出的浏览器窗口中，用微信扫码登录「视频号创作者平台」（一次即可，.session 长期持有）');
	for (let i = 0; i < 240; i++) {
		await sleep(2000);
		if (loggedIn()) { log.ok('登录成功'); return true; }
	}
	return false;
}

async function clickMenuText(frame, text) {
	return frame.evaluate((t) => {
		const el = [...document.querySelectorAll('span,div,li')].find(e => e.innerText && e.innerText.trim() === t && e.children.length === 0);
		if (!el) return false;
		el.click();
		return true;
	}, text);
}

// ─── 抓取主流程 ─────────────────────────────────────────────
export async function fetchShipinhaoFeedback({titles = [], anchor = {}} = {}) {
	const fb = {platform: 'shipinhao', status: 'error', video: null, comments: [], stats: null, extra: null, commands: ['node src/scraper_shipinhao.mjs'], message: '', fetchedAt: new Date().toISOString()};

	const ctx = await openBrowser();
	const page = await ctx.newPage();
	page.setDefaultTimeout(30_000);

	// 拦截两类接口：post_list（视频+统计）、comment_list（评论）
	const postLists = [];
	const commentLists = [];
	page.on('response', async (r) => {
		const u = r.url();
		if (!/mmfinderassistant-bin\//.test(u) || /merlin|report|perf|auth|helper_|notification|vip|component|statistic|shop|collection/i.test(u)) return;
		try {
			const body = await r.json();
			if (/post\/post_list/.test(u)) postLists.push(body);
			if (/comment\/comment_list/.test(u)) commentLists.push(body);
		} catch { /* 非 JSON 忽略 */ }
	});

	try {
		log.step('打开视频号创作者平台');
		await page.goto('https://channels.weixin.qq.com/platform', {waitUntil: 'domcontentloaded', timeout: 60_000});
		await sleep(6000);
		if (!(await ensureLogin(page))) { fb.message = '视频号登录超时（8分钟未扫码）'; return fb; }

		// 互动管理 → 评论
		if (!(await clickMenuText(page.mainFrame(), '互动管理'))) { fb.message = '找不到「互动管理」菜单（平台改版？跑 --recon 核对）'; return fb; }
		await sleep(2500);
		if (!(await clickMenuText(page.mainFrame(), '评论'))) { fb.message = '找不到「评论」子菜单'; return fb; }
		await sleep(9000);

		// 找评论管理 iframe（左侧视频列表已由 post_list 加载）
		let contentFrame = null;
		for (let i = 0; i < 10 && !contentFrame; i++) {
			for (const f of page.frames()) {
				if (f === page.mainFrame()) continue;
				try {
					const t = await f.evaluate(() => document.body?.innerText || '');
					if (t.includes('评论管理') && t.length > 300) { contentFrame = f; break; }
				} catch { /* detached */ }
			}
			if (!contentFrame) await sleep(2000);
		}
		if (!contentFrame) { fb.message = '评论管理 iframe 未加载（页面结构变化？跑 --recon 核对）'; return fb; }

		// 从 post_list 响应里找目标视频（标题匹配；锚点 objectId 优先）
		const flat = postLists.flatMap(b => b?.data?.list || []);
		if (!flat.length) { fb.message = 'post_list 未捕获（登录态过期或接口变化）'; return fb; }
		let target = null;
		if (anchor.objectId) target = flat.find(v => v.objectId === anchor.objectId) || null;
		if (!target) {
			for (const t of titles) {
				const nt = norm(t);
				if (nt.length < 6) continue;
				target = flat.find(v => norm(v?.desc?.description || '').includes(nt) || nt.includes(norm(v?.desc?.description || '').slice(0, 40)));
				if (target) break;
			}
		}
		if (!target) {
			fb.status = 'no-match';
			fb.message = `左侧 ${flat.length} 条视频无标题匹配（页面只加载前两页，可滚动后重跑）；补 published.shipinhao.objectId 最稳`;
			return fb;
		}
		fb.status = 'ok';
		fb.video = {id: target.objectId, title: (target.desc?.description || '').slice(0, 80), url: null};
		fb.stats = {
			views: num(target.readCount), likes: num(target.likeCount), comments: num(target.commentCount),
			forwards: num(target.forwardCount), collects: num(target.favCount),
		};

		// 点目标视频卡片 → 触发 comment_list（签名请求无法离线构造，必须走 UI 点击）
		// 方案（侦察验证过）：取含标题文本的最内层元素（feed-title 行）直接点
		const rawPrefix = String(fb.video.title || '').replace(/\s+/g, '').slice(0, 20);
		const clicked = await contentFrame.evaluate((prefix) => {
			const all = [...document.querySelectorAll('*')].filter(e => e.innerText && e.innerText.replace(/\s+/g, '').includes(prefix) && e.innerText.length < 2000);
			const row = all[all.length - 1];
			if (!row) return 'no-row';
			row.click();
			return 'clicked:' + row.tagName;
		}, rawPrefix).catch(() => 'eval-err');
		if (!String(clicked).startsWith('clicked')) {
			fb.message = `未找到目标视频卡片（${clicked}）；补 published.shipinhao.objectId 或核对标题`;
			return fb;
		}
		await sleep(rand(6000, 9000));

		// 解析评论（楼中楼展开为扁平列表）
		if (!commentLists.length) { fb.message = '已定位视频+统计，但评论接口未触发（选择器失效？跑 --recon）'; return fb; }
		const cl = commentLists[commentLists.length - 1];
		const topList = cl?.data?.comment || [];
		const iso = (sec) => { const n = Number(sec); return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null; };
		for (const c of topList) {
			fb.comments.push({
				author: c.commentNickname, text: c.commentContent, likes: num(c.commentLikeCount),
				time: iso(c.commentCreatetime), id: c.commentId, isReply: false, replyTo: null,
			});
			for (const r2 of c.levelTwoComment || []) {
				fb.comments.push({
					author: r2.commentNickname, text: r2.commentContent, likes: num(r2.commentLikeCount),
					time: iso(r2.commentCreatetime), id: r2.commentId, isReply: true, replyTo: r2.replyContent || null,
				});
			}
		}
		if (cl?.data?.downContinueFlag === 1) fb.extra = {...fb.extra, hasMore: true, note: '评论未翻页抓全（downContinueFlag=1），滚动评论区可加载更多'};
		if (!fb.comments.length) fb.message = `视频已定位（${fb.stats?.comments ?? 0} 条评论）但评论列表为空`;
	} catch (e) {
		fb.message = `抓取异常: ${e.message}`;
	} finally {
		await ctx.close();
	}
	return fb;
}

// ─── 侦察模式 ───────────────────────────────────────────────
async function recon() {
	const ctx = await openBrowser();
	const page = await ctx.newPage();
	await page.goto('https://channels.weixin.qq.com/platform', {waitUntil: 'domcontentloaded', timeout: 60_000});
	await sleep(5000);
	if (!(await ensureLogin(page))) { log.warn('登录超时'); await ctx.close(); return; }
	const frames = page.frames().map(f => f.url().slice(0, 80));
	log.info('frames: ' + JSON.stringify(frames));
	for (const f of page.frames()) {
		if (f === page.mainFrame()) continue;
		try {
			const t = await f.evaluate(() => (document.body?.innerText || '').replace(/\n+/g, ' | ').slice(0, 300));
			if (t) log.info(`${f.url().slice(30, 70)} → ${t.slice(0, 200)}`);
		} catch { /* skip */ }
	}
	log.ok('侦察完成');
	await sleep(8000);
	await ctx.close();
}

// ─── CLI ────────────────────────────────────────────────────
async function main() {
	const args = process.argv.slice(2);
	if (args.includes('--recon')) { await recon(); return; }

	const slug = args.find(a => !a.startsWith('--'));
	if (!slug) { console.log('用法: node src/scraper_shipinhao.mjs <slug> | --recon'); process.exit(1); }

	const dir = path.join(ROOT, 'content', slug);
	const contentPath = path.join(dir, 'content.json');
	const content = fs.existsSync(contentPath) ? JSON.parse(fs.readFileSync(contentPath, 'utf8')) : {};
	const anchor = content.published?.shipinhao || {};
	const titles = [content.platforms?.shipinhao?.title, ...Object.values(content.platforms || {}).map(p => p?.title || p?.text)].filter(Boolean);

	const fb = await fetchShipinhaoFeedback({titles, anchor});

	const day = new Date().toISOString().slice(0, 10);
	const outDir = path.join(dir, 'feedback', day);
	fs.mkdirSync(outDir, {recursive: true});
	fs.writeFileSync(path.join(outDir, 'shipinhao.json'), JSON.stringify(fb, null, 2) + '\n');
	log[fb.status === 'ok' ? 'ok' : 'warn'](`视频号: ${fb.comments.length} 条评论 → content/${slug}/feedback/${day}/shipinhao.json`);
}

const calledDirectly = process.argv[1] && path.basename(process.argv[1]) === 'scraper_shipinhao.mjs';
if (calledDirectly) main().catch(e => { console.error(e); process.exit(1); });
