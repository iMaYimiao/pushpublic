/**
 * npm run dashboard — 本地发布控制台（仅绑定 127.0.0.1）。
 * 与 CLI 共用 src/core.mjs 引擎；单一事实源。
 * 红线：本服务永不代点「发布」——fill 模式只把页面停在发布按钮前；未勾选的平台完全不碰。
 *
 * 端口：默认 30090，被占用自动 +1 递增（最多 20 次）。仅回环，不监听公网/局域网。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {chromium} from 'playwright';
import {loadConfig, ROOT, log, dumpFieldCandidates, dumpSubtree, markdownToHtml, sanitizeMarkdown, stripWikilinks, extractDigestFromBody, wechatCompatibleHtml} from './lib.mjs';
import {buildPlan, runJobs, getCtx, closeCtx, openAccountKeys, peekCtx, previewPlan, buildArticleSpec, TITLE_LIMIT, TAG_LIMIT} from './core.mjs';
import {platforms} from './platforms.mjs';

const HOST = '127.0.0.1';
const argPort = (() => { const i = process.argv.indexOf('--port'); return i >= 0 ? parseInt(process.argv[i + 1], 10) : 30090; })();
const BOOT_MTIME = (() => {
	const files = ['server.mjs', 'core.mjs', 'schedule.mjs', 'platforms.mjs'];
	let max = 0;
	for (const f of files) {
		try { max = Math.max(max, fs.statSync(path.join(ROOT, 'src', f)).mtimeMs); } catch {}
	}
	return Math.round(max);
})();
const UPLOAD_DIR = path.join(ROOT, 'uploads', 'console');
const WEB_DIR = path.join(ROOT, 'web');
const HISTORY_FILE = path.join(ROOT, '.session', 'jobs.json');
const HISTORY_MAX = 50;
const INSTANT_DRAFTS_FILE = path.join(ROOT, 'content', 'instant_drafts.json');
const IMG_DRAFTS_FILE = path.join(ROOT, 'content', 'imagepost_drafts.json');
const IMG_DRAFTS_DIR = path.join(ROOT, 'uploads', 'imagepost-drafts');
function loadJsonArr(fp) { try { if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8') || '[]'); } catch (e) { log.warn('读取 ' + path.basename(fp) + ' 失败：' + e.message); } return []; }
function saveJsonArr(fp, arr) { try { fs.mkdirSync(path.dirname(fp), {recursive: true}); fs.writeFileSync(fp, JSON.stringify(arr, null, 2), 'utf8'); return true; } catch (e) { log.warn('保存 ' + path.basename(fp) + ' 失败：' + e.message); return false; } }
function _extOf(du) { const m = /^data:image\/(\w+);/.exec(du || ''); let e = (m && m[1]) || 'jpg'; if (e === 'jpeg') e = 'jpg'; return ['jpg', 'png', 'webp', 'gif'].includes(e) ? e : 'jpg'; }
function _saveDataUrl(du, fp) { fs.mkdirSync(path.dirname(fp), {recursive: true}); fs.writeFileSync(fp, Buffer.from(String(du).replace(/^data:image\/\w+;base64,/, ''), 'base64')); return fp; }
function _fileDataUrl(fp) { try { const ext = (path.extname(fp).slice(1) || 'jpg').toLowerCase(); return `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,` + fs.readFileSync(fp).toString('base64'); } catch (e) { return ''; } }

// 抖音图文：用 Playwright 打开创作者发布页填单（不自动点发布，红线）
async function _fillDouyinImages(account, title, body, imgs) {
	const {getCtx} = await import('./core.mjs');
	const {platforms: pf} = await import('./platforms.mjs');
	if (!pf.douyin || !pf.douyin.fillArticle) throw new Error('无抖音图文适配器');
	const ctx = await getCtx(account || 'main');
	const page = await ctx.newPage();
	try { page.setDefaultTimeout(8000); } catch (e) {}
	await page.goto('https://creator.douyin.com/creator-micro/content/post/video', {waitUntil: 'domcontentloaded', timeout: 20000}).catch(() => {});
	await new Promise((r) => setTimeout(r, 2500));
	try {
		await Promise.race([
			pf.douyin.fillArticle(page, {title: title || '', body: body || ''}, {images: (imgs || []).slice(0, 9)}),
			new Promise((_, rej) => setTimeout(() => rej(new Error('抖音填单超时（可能未登录或页面改版），请在弹出的浏览器里手动完成')), 45000)),
		]);
	} catch (e) { try { await page.close(); } catch (_) {} throw e; }
	return {ok: true};
}

async function _fillXImages(account, text, imgs) {
	const {getCtx} = await import('./core.mjs');
	const {platforms: pf} = await import('./platforms.mjs');
	if (!pf.x || !pf.x.fillArticle) throw new Error('无 X 适配器');
	const ctx = await getCtx(account || 'main');
	const page = await ctx.newPage();
	try { page.setDefaultTimeout(10000); } catch (e) {}
	await page.goto('https://x.com/compose/post', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
	await new Promise((r) => setTimeout(r, 3000));
	await pf.x.fillArticle(page, {text: text || ''}, {images: (imgs || []).slice(0, 4)});
	return {ok: true};
}

// ─── job 存储（内存队列 + 事件回放） ───
const jobs = new Map(); // id -> {id, createdAt, plan:[{platform,account,mode}], status, events:[], results}
const sseClients = new Map(); // id -> Set<res>
let cancelRequested = false;  // 「停止」按钮开关
let currentAbortController = null; // 真正立即中止当前正在跑的脚本/子进程/活动页面

// ─── 历史落盘（服务重启后仍能看到最近发过什么） ───
function loadHistory() {
	try { const h = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); return Array.isArray(h) ? h : []; } catch { return []; }
}
function saveHistory(list) {
	try {
		fs.mkdirSync(path.dirname(HISTORY_FILE), {recursive: true});
		fs.writeFileSync(HISTORY_FILE, JSON.stringify(list.slice(-HISTORY_MAX), null, 2));
	} catch (e) { log.warn('任务历史落盘失败：' + e.message); }
}

function pushEvent(id, evt) {
	const job = jobs.get(id);
	if (!job) return;
	job.events.push(evt);
	for (const res of sseClients.get(id) || []) {
		try { res.write(`data: ${JSON.stringify(evt)}\n\n`); } catch {}
	}
}

// ─── 工具 ───
function sendJSON(res, code, obj) {
	const body = JSON.stringify(obj);
	res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': `http://${HOST}`});
	res.end(body);
}
function readJSON(req, limit = 50 * 1024 * 1024) {
	return new Promise((resolve, reject) => {
		let size = 0; const chunks = [];
		req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body 过大')); req.destroy(); } else chunks.push(c); });
		req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
		req.on('error', reject);
	});
}
function sanitizeName(n) { return path.basename(String(n || 'file')).replace(/[^\w.\u4e00-\u9fa5-]/g, '_').slice(0, 120) || 'file'; }
function slugSafe(s) { return String(s || '').trim().replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80); }
// 路径必须相对 ROOT 解析（不能用 process.cwd()——服务从别的目录启动时，校验路径与实际读取路径会错位）
function underRoot(p) {
	const r = fs.realpathSync(ROOT);
	try {
		const real = fs.realpathSync(path.resolve(ROOT, String(p || '')));
		return real === r || real.startsWith(r + path.sep);
	} catch { return false; }
}

// 按文字找「最内层」的可见元素，并点它**一个**。诊断用（/api/click-dump 与 /api/shot 共用）。
//
// 两个坑都在这里踩过：
//  ① 别把 pointer-events 当可见性 —— 视频号的操作栏、B站的上传按钮都带 `disabled`
//     （pointer-events:none），它们**要 hover 才可点**；按 pointer-events 过滤会一个都找不到。
//  ② 必须用**穿透 shadow root** 的遍历 —— 视频号的视频列表在 web component 的 shadow root 里，
//     `document.querySelectorAll` 看不见它（落盘能看见，是因为落盘走的是穿透版）。
//
// `hoverUp`：先 hover 候选元素的第 n 层**祖先**再点。
//   抖音封面区就是这么长的：「编辑封面」在 `div[class*=filter].hover-show` 里，
//   那个 div 的 box 是 **0x0**（没 hover 就没布局，会被可见性判断滤掉）；
//   而负责显形的 hover 挂在**槽位容器**上（`div[class*=coverControl]`），
//   所以要先 hover 祖先，等它显形，再点里面的「编辑封面」。
// `hoverText` / `hoverTextUp`：先 hover 另一个文字的容器（典型：hover「横封面」所在的槽位），
//   再找目标文字。因为目标在 hover 前根本没有布局，不先把它显形出来就永远「找不到」。
// `hoverOnly`：只 hover，不点（内部给前置步骤用）。
// `skipDisabled`：跳过带 `disabled` 的元素（含祖先）。视频号内容管理页的「修改描述和封面」
//   列表里，**40 个里有 4 个是 `div.opr-item-wrap.edit-cover-item.disabled`**（多半是审核中的作品），
//   它们的 `disabled` 挂在**外层包裹**上、不在文字节点上，所以必须连祖先一起查。
//   2026-09-13 实测：不跳过时，排最前的候选全落在 disabled 项里 → 点了没反应、弹窗不开，
//   还以为是「hover 没生效」，白排查一轮。
// `clsMatch`：只考虑 class 含该子串的元素。用来绕开「同一个文字有两层元素」的歧义——
//   视频号列表里「修改描述和封面」既有外层包裹 `div.opr-item-wrap.edit-cover-item`，
//   又有内层文字 `div.action-content.edit-cover-text`。默认排序是**最内层优先**，
//   于是只能拿到内层文字；但事件监听挂在外层包裹上，点内层文字没反应。
//   传 `clsMatch:"edit-cover-item"` 就能精确拿到外层那个。
// `clickSel`：**标记**用文字找（候选），**点击**却点它内部的某个后代。
//   视频号列表的「修改描述和封面」就是这个形态：外层包裹 `div.opr-item-wrap.edit-cover-item`
//   的 box 是 59x74（可见），但整条工具栏是 `pointer-events:none`，
//   **只有里面的图标 `div.opr-item` 能接事件**；文字标签 `div.action-content.edit-cover-text`
//   也不可点。于是「点中心」正好落在不可点的文字上 → 点了没反应、弹窗不开。
//   传 `clickSel:"div.opr-item"` 就对了。
// 返回 {tag, cls, text, depth}；找不到返回 {error}。
async function markAndClick(page, text, {nth = 0, hoverFirst = true, hoverUp = 0, hoverText = '', hoverTextUp = 1, hoverOnly = false, skipDisabled = false, clsMatch = '', clickSel = ''} = {}) {
	if (hoverText) {
		const pre = await markAndClick(page, String(hoverText), {hoverUp: hoverTextUp, hoverOnly: true, skipDisabled, clsMatch, clickSel});
		if (pre.error) return {error: `前置 hover「${hoverText}」失败：${pre.error}`};
		await new Promise((r) => setTimeout(r, 900));   // 等 hover-show 长出来
	}
	const marked = await page.evaluate(({want, up, skip, cls}) => {
		const q = (sel) => {
			const out = [];
			const walk = (root) => {
				try { for (const el of root.querySelectorAll(sel)) out.push(el); } catch {}
				let all = [];
				try { all = root.querySelectorAll('*'); } catch {}
				for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
			};
			walk(document);
			return out;
		};
		for (const old of q('[data-pp-hit]')) old.removeAttribute('data-pp-hit');
		for (const old of q('[data-pp-hover]')) old.removeAttribute('data-pp-hover');
		const depthOf = (el) => { let d = 0; for (let e = el; e; e = e.parentNode) d++; return d; };
		// 禁用判定：`disabled` 类名多半挂在外层包裹上，所以往上查 6 层
		const isDisabled = (el) => {
			for (let e = el, k = 0; e && k < 6; e = e.parentElement, k++) {
				const c = typeof e.className === 'string' ? e.className : '';
				if (/\bdisabled\b/i.test(c)) return true;
				try {
					if (e.hasAttribute && e.hasAttribute('disabled')) return true;
					if (e.getAttribute && e.getAttribute('aria-disabled') === 'true') return true;
				} catch {}
			}
			return false;
		};
		const cands = [];
		let skipped = 0;
		for (const el of q('div,span,button,a,label,p,li')) {
			const t = String(el.innerText || el.textContent || '').trim();
			if (!t || t.length > 40) continue;
			if (t !== want && !t.includes(want)) continue;
			const r = el.getBoundingClientRect();
			if (!(r.width > 0 && r.height > 0)) continue;   // 只排除真正没有布局的
			if (cls) {
				const c = typeof el.className === 'string' ? el.className.toLowerCase() : '';
				if (!c.includes(cls)) continue;
			}
			if (skip && isDisabled(el)) { skipped++; continue; }
			cands.push({el, t, d: depthOf(el)});
		}
		if (!cands.length) return {empty: true, skipped};
		// 先要文字完全相等的，再要**最内层**的（点外层容器容易顺带误触旁边的按钮）
		cands.sort((a, c) => (a.t === want ? 0 : 1) - (c.t === want ? 0 : 1) || c.d - a.d || a.t.length - c.t.length);
		const picked = cands.slice(0, 5);
		picked.forEach((c, i) => {
			c.el.setAttribute('data-pp-hit', String(i));
			if (up > 0) {
				let a = c.el;
				for (let k = 0; k < up && a.parentElement; k++) a = a.parentElement;
				a.setAttribute('data-pp-hover', String(i));
			}
		});
		return {picked: picked.map((c) => ({tag: c.el.tagName.toLowerCase(), cls: String(c.el.className || ''), text: c.t.slice(0, 40), depth: c.d})), skipped};
	}, {want: text, up: Number(hoverUp) || 0, skip: !!skipDisabled, cls: String(clsMatch || '').toLowerCase()}).catch((e) => ({error: e.message}));

	if (marked?.error) return {error: marked.error};
	if (!marked?.picked?.length) {
		return {error: `页面上找不到「${text}」${marked?.skipped ? `（跳过了 ${marked.skipped} 个 disabled 元素）` : ''}`, skippedDisabled: marked?.skipped || 0};
	}
	const picked = marked.picked;
	const skippedDisabled = marked.skipped || 0;

	const idx = Number(nth) >= 0 ? Number(nth) : 0;
	try {
		if (Number(hoverUp) > 0) {
			const h = page.locator(`[data-pp-hover="${idx}"]`).first();
			await h.scrollIntoViewIfNeeded({timeout: 4000}).catch(() => {});
			await h.hover({timeout: 4000}).catch(() => {});
			await new Promise((r) => setTimeout(r, 900));   // 等 hover-show 长出来
		}
		const loc = page.locator(`[data-pp-hit="${idx}"]`).first();
		await loc.scrollIntoViewIfNeeded({timeout: 4000}).catch(() => {});
		if (hoverFirst && Number(hoverUp) === 0) { await loc.hover({timeout: 4000}).catch(() => {}); await new Promise((r) => setTimeout(r, 600)); }
		if (hoverOnly) return {...(picked[idx] || picked[0]), candidates: picked, skippedDisabled, hoveredOnly: true};
		// 实际点击目标：默认就是标记的那个元素；给了 clickSel 就换成它内部的后代
		// （视频号：标记用「修改描述和封面」定位，但真正能点的是里面的图标 div.opr-item）
		let target = loc, usedSel = null;
		if (clickSel) {
			const inner = loc.locator(String(clickSel)).first();
			if (await inner.count().catch(() => 0)) { target = inner; usedSel = String(clickSel); }
		}
		try {
			await target.click({timeout: 6000});
		} catch {
			await target.click({force: true, timeout: 6000});   // pointer-events:none 时兜底
		}
		return {...(picked[idx] || picked[0]), candidates: picked, skippedDisabled, clickedSel: usedSel};
	} catch (e) {
		return {error: `找到「${text}」但点不动：${e.message}`, candidates: picked, skippedDisabled};
	}
}

// 按 host 找到某平台在当前浏览器里的那个标签页。
// `urlContains`：同一 host 下常有多个页面（管理页 + 上传页 + 编辑页），
// 不指定就会取到**第一个**——2026-09-13 实测踩过：B站同时开着专栏管理页和上传页，
// 结果「落盘看得见『继续编辑』、点它却说找不到」（点的是另一个页面）。
function pageForPlatform(ctx, cfg, pid, urlContains = '') {
	const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
	const pf = cfg.platforms?.[pid] || {};
	const host = hostOf(pf.manageUrl || pf.uploadUrl);
	if (!host) return null;
	const all = [...ctx.pages()].filter((pg) => !pg.isClosed() && hostOf(pg.url()) === host);
	if (!urlContains) return all[0] || null;
	const want = String(urlContains);
	return all.find((pg) => pg.url().includes(want)) || null;
}

// ─── 路由处理 ───
async function handle(req, res) {
	const u = new URL(req.url, `http://${HOST}`);
	const p = u.pathname;

	if (req.method === 'OPTIONS') { res.writeHead(204, {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT', 'Access-Control-Allow-Headers': 'Content-Type'}); return res.end(); }

	// 控制台页面
	if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
		const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'));
		// 必须禁缓存：前端零构建、改完即生效，但浏览器会启发式缓存 HTML，
		// 导致改了 index.html 之后刷新还是旧页面（2026-09-12 实测踩到：修了 favicon 用户仍看到旧的「发>」）
		res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate'});
		return res.end(html);
	}

	// 图文创作工作台（instant.html）
	if (req.method === 'GET' && (p === '/instant' || p === '/instant.html')) {
		try {
			const html = fs.readFileSync(path.join(WEB_DIR, 'instant.html'));
			res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate'});
			return res.end(html);
		} catch (e) { res.writeHead(500); return res.end('instant not found'); }
	}
	// 字体与头像等静态资源（仅限 web 目录内）
	if (req.method === 'GET' && (p.startsWith('/fonts/') || p === '/avatar.png')) {
		try {
			const abs = path.resolve(WEB_DIR, '.' + p);
			if (!abs.startsWith(WEB_DIR)) { res.writeHead(403); return res.end('forbidden'); }
			const buf = fs.readFileSync(abs);
			const ext = path.extname(abs).toLowerCase();
			const mime = ext === '.woff2' ? 'font/woff2' : ext === '.png' ? 'image/png' : ext === '.jpg' ? 'image/jpeg' : 'application/octet-stream';
			res.writeHead(200, {'Content-Type': mime, 'Cache-Control': 'public, max-age=86400'});
			return res.end(buf);
		} catch (e) { res.writeHead(404); return res.end('not found'); }
	}

	// 预览图片（仅允许工作区内文件，防目录穿越）
	if (req.method === 'GET' && p === '/api/thumbnail') {
		const fp = u.searchParams.get('path') || '';
		if (!underRoot(fp)) { res.writeHead(403); return res.end('forbidden'); }
		try {
			const abs = path.resolve(ROOT, fp);
			const buf = fs.readFileSync(abs);
			res.writeHead(200, {'Content-Type': /\.png$/i.test(fp) ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-cache'});
			return res.end(buf);
		} catch { res.writeHead(404); return res.end('not found'); }
	}

	if (req.method === 'GET' && p === '/api/state') {
		const cfg = loadConfig();
		return sendJSON(res, 200, {
			ok: true,
			version: '2',
			capabilities: { schedule: true, scheduleVersion: 2, cancelImmediate: true },
			bootMtime: BOOT_MTIME,
			port: actualPort,
			profiles: cfg.profiles || [],
			accounts: (cfg.accounts && cfg.accounts.length) ? cfg.accounts : [{key: 'main', label: '主号', profile: 'main', platforms: Object.keys(cfg.platforms)}],
			platforms: Object.entries(cfg.platforms).map(([id, pf]) => ({
				id, name: pf.name, enabled: !!pf.enabled, hasAdapter: !!platforms[id] || id === 'youtube',
				loginUrl: pf.loginUrl,
			})),
			limits: {title: TITLE_LIMIT, tags: TAG_LIMIT},
			youtubeApi: !!cfg.youtube_api?.enabled,
			articlePlatforms: ['wechat', 'xiaohongshu', 'douyin', 'x'],
			running: globalThis.__runLock || null,
			openAccounts: openAccountKeys(),
			recentJobs: loadHistory().slice(-8).reverse(),
			redline: '发布红线：系统只上传/填单/存草稿，最终【发布】必须人工点击。小红书官方风控，低频使用。',
		});
	}

	if (req.method === 'POST' && p === '/api/checkpath') {
		const b = await readJSON(req);
		const fp = String(b.path || '');
		const ok = fs.existsSync(fp) && fs.statSync(fp).isFile();
		return sendJSON(res, 200, {ok, path: fp, size: ok ? fs.statSync(fp).size : 0,
			ext: path.extname(fp).toLowerCase()});
	}

	// 拖拽上传（原始 PUT，无需 multipart 解析器；文件名走 query）
	if (req.method === 'PUT' && p === '/api/upload') {
		const name = sanitizeName(u.searchParams.get('name'));
		fs.mkdirSync(UPLOAD_DIR, {recursive: true});
		const dest = path.join(UPLOAD_DIR, `${Date.now()}-${name}`);
		const ws = fs.createWriteStream(dest);
		let size = 0; const limit = 20 * 1024 * 1024 * 1024;
		req.on('data', (c) => { size += c.length; if (size > limit) { ws.destroy(); fs.rmSync(dest, {force: true}); req.destroy(); } });
		req.pipe(ws);
		ws.on('finish', () => sendJSON(res, 200, {ok: true, path: dest, size}));
		ws.on('error', (e) => sendJSON(res, 500, {ok: false, error: e.message}));
		return;
	}

	// 生成各平台封面变体 → content/<slug>/covers/*.jpg
	if (req.method === 'POST' && p === '/api/covers') {
		const b = await readJSON(req);
		const {generateCoverVariants} = await import('./covers.mjs');
		const slug = slugSafe(b.slug || `covers-${Date.now()}`);
		const outDir = path.join(ROOT, 'content', slug, 'covers');
		try {
			const variants = await generateCoverVariants({r34: b.r34, r169: b.r169}, outDir);
			const rel = {};
			for (const [pid, v] of Object.entries(variants)) {
				// extras（抖音的横封面 4:3 等）也要带 rel，前端缩略图走 /api/thumbnail?path=rel
				const extras = (v.extras || []).map((e) => ({...e, rel: path.relative(ROOT, e.path)}));
				rel[pid] = {...v, extras, rel: path.relative(ROOT, v.path)};
			}
			return sendJSON(res, 200, {ok: true, slug, variants: rel});
		} catch (e) {
			return sendJSON(res, 400, {ok: false, error: e.message});
		}
	}

	// 文章解析预览（不发布）
	if (req.method === 'POST' && p === '/api/preview-article') {
		const b = await readJSON(req);
		const mdPath = String(b.mdPath || '');
		if (!mdPath || !fs.existsSync(mdPath)) return sendJSON(res, 400, {ok: false, error: `md 不存在：${mdPath}`});
		try {
			const spec = buildArticleSpec(mdPath);
			return sendJSON(res, 200, {ok: true, title: spec.title, digest: spec.digest,
				images: spec.images.map((x) => path.basename(x)), bodyChars: [...spec.bodyPlain].length,
				perPlatform: previewPlan(spec.perPlatform)});
		} catch (e) { return sendJSON(res, 400, {ok: false, error: e.message}); }
	}

	if (req.method === 'POST' && p === '/api/preview') {
		const b = await readJSON(req);
		return sendJSON(res, 200, {ok: true, preview: previewPlan(b.perPlatform || {})});
	}

	if (req.method === 'POST' && p === '/api/run') {
		if (globalThis.__runLock) return sendJSON(res, 409, {ok: false, error: '已有发布任务在执行中——同一登录态不可并发，请等当前任务跑完再发车。'});
		const b = await readJSON(req);
		const cfg = loadConfig();
		let perPlatform = b.perPlatform || {};
		let videoPath = b.videoPath;
		let mdPath = null;
		let selections = Array.isArray(b.selections) ? b.selections : [];
		if (b.type === 'article') {
			mdPath = String(b.mdPath || '');
			if (!mdPath || !fs.existsSync(mdPath)) return sendJSON(res, 400, {ok: false, error: `md 不存在：${mdPath}`});
			const spec = buildArticleSpec(mdPath);
			perPlatform = spec.perPlatform;
			videoPath = null;
			const allowed = new Set(['wechat', 'xiaohongshu', 'douyin', 'x']);
			const skipped = selections.filter((x) => !allowed.has(x.platform)).map((x) => x.platform);
			if (skipped.length) log.warn('文章模式忽略不支持的平台：' + skipped.join(','));
			selections = selections.filter((x) => allowed.has(x.platform));
		} else if (!videoPath || !fs.existsSync(videoPath)) {
			return sendJSON(res, 400, {ok: false, error: `视频不存在：${videoPath}`});
		}
		const jobs_ = buildPlan({videoPath, coverPath: b.coverPath || null, coverPaths: b.coverPaths || {}, perPlatform, selections, mdPath, schedule: b.schedule || null});
		if (jobs_.length === 0) return sendJSON(res, 400, {ok: false, error: '没有可执行任务（检查勾选/平台启用/文案）'});

		const id = crypto.randomUUID().slice(0, 8);
		const store = {id, createdAt: Date.now(), status: 'running',
			plan: jobs_.map((j) => ({platform: j.id, account: j.accountKey, mode: j.mode, kind: j.kind, name: j.pcfg.name, schedule: j.schedule || null})),
			events: [], results: null, meta: b};
		jobs.set(id, store);
		sseClients.set(id, new Set());
		globalThis.__runLock = id;   // 执行互斥：同一浏览器登录态不可并发
		cancelRequested = false;     // 每次发车重置「停止」开关
		const runAbort = new AbortController();
		currentAbortController = runAbort;

		(async () => {
			try {
				const results = await runJobs(jobs_, {
					onEvent: (e) => pushEvent(id, {type: 'event', ts: Date.now(), ...e}),
					shouldStop: () => cancelRequested,
					signal: runAbort.signal,
				});
				store.results = results.map((r) => ({platform: r.job.id, account: r.job.accountKey, mode: r.job.mode, ok: r.ok, cancelled: !!r.cancelled, error: r.error, detail: r.detail?.id, scheduled: r.schedule || null}));
				store.status = (cancelRequested || runAbort.signal.aborted) ? 'cancelled' : 'done';
			} catch (e) {
				store.status = (cancelRequested || runAbort.signal.aborted) ? 'cancelled' : 'done';
				store.results = store.results || [];
			} finally {
				if (currentAbortController === runAbort) currentAbortController = null;
				globalThis.__runLock = null;
				cancelRequested = false;
				// 落盘历史（重启后仍可回看），供 /api/state 的 recentJobs。
				// ⚠ 2026-09-13 前只存 plan+results——适配器的 warn（如「抖音横封面 4:3：没提供源图，跳过」）
				//   只在页面上一闪而过，重启后「封面到底传没传上」查无可查。warns 随任务留档。
				const warns = (store.events || []).filter((e) => e.step === 'warn')
					.map((e) => ({platform: e.platform || null, msg: e.msg || ''}));
				const hist = loadHistory();
				// 把「这次用的哪个视频 / 哪几张封面」也留档（2026-09-24 加）。
				// 排查 B站 那两次失败时才发现：jobs.json 里只有平台顺序和结果，**连视频路径都没有**
				// → 「是不是这次换了个更大的视频」「封面是哪个」这类最该先问的问题反而问不出来，只能靠猜。
				// 体积 + 修改时间一起记：一眼能认出是哪一版素材，不用去翻 uploads/。
				const vstat = (() => {
					if (!videoPath) return null;
					try {
						const s = fs.statSync(videoPath);
						return {path: videoPath, mb: +(s.size / 1048576).toFixed(1), mtime: s.mtimeMs};
					} catch { return {path: videoPath, missing: true}; }
				})();
				hist.push({id, createdAt: store.createdAt, finishedAt: Date.now(), status: store.status,
					slug: b.slug || null, plan: store.plan, results: store.results, warns,
					video: vstat, covers: b.coverPaths || b.coverPath || null,
					// 文案也留一份（2026-09-24 加）。起因：想替用户复现一次 B站 失败，
					// 结果**发现控制台里粘贴的文案只存在浏览器 localStorage**——磁盘上一个字都没有，
					// content/<slug>/ 里也没有（那个 slug 的目录只有 covers/）。于是「按他当时的输入
					// 原样跑一遍」这件事根本做不到。
					// 落盘后：失败时能看「当时到底想填什么」，重启后也能把文案捞回来。
					copy: b.perPlatform || null});
				saveHistory(hist);
				pushEvent(id, {type: 'done', ts: Date.now(), status: store.status, results: store.results});
			}
		})();

		return sendJSON(res, 200, {ok: true, jobId: id, plan: store.plan, perPlatform});
	}

	// 「停止」：默认立即中止当前正在跑的平台标签/ffmpeg/子进程并跳过剩余平台，立即释放 __runLock；
	// 传 { immediate: false } 则保留原有优雅模式（等当前平台跑完再停）。
	if (req.method === 'POST' && p === '/api/cancel') {
		const b = await readJSON(req);
		const immediate = b.immediate !== false;
		const runningId = globalThis.__runLock;
		if (!runningId) return sendJSON(res, 200, {ok: true, stopped: true, immediate, msg: '当前没有在跑的任务'});
		cancelRequested = true;
		if (immediate && currentAbortController) {
			pushEvent(runningId, {type: 'event', ts: Date.now(), platform: '—', account: '—', step: 'cancelled',
				msg: '收到立即停止指令：正在中止当前平台脚本/子进程并取消剩余平台…'});
			try { currentAbortController.abort(); } catch {}
			return sendJSON(res, 200, {ok: true, stopped: true, immediate: true, jobId: runningId, msg: '已立即中止发布脚本'});
		}
		pushEvent(runningId, {type: 'event', ts: Date.now(), platform: '—', account: '—', step: 'progress',
			msg: '已请求停止：当前平台跑完就收工，剩余平台不再执行'});
		return sendJSON(res, 200, {ok: true, stopped: false, immediate: false, jobId: runningId, msg: '已请求停止'});
	}

	// 关闭某账号的浏览器（人工发布完收工；下次用到会自动重开）
	if (req.method === 'POST' && p === '/api/close-browser') {
		const b = await readJSON(req);
		const key = String(b.account || 'main');
		const closed = await closeCtx(key);
		return sendJSON(res, 200, {ok: true, account: key, closed, openAccounts: openAccountKeys()});
	}

	// 安全退出（仅在无运行中任务时允许，供 dsh-pipeline 检测到旧版常驻进程时自动热重启）
	if (req.method === 'POST' && p === '/api/shutdown') {
		if (globalThis.__runLock) return sendJSON(res, 409, {ok: false, error: '当前有发布任务正在执行，不能重启'});
		sendJSON(res, 200, {ok: true, shuttingDown: true});
		setTimeout(async () => {
			try { for (const k of openAccountKeys()) await closeCtx(k); } catch {}
			process.exit(0);
		}, 120);
		return;
	}

	if (req.method === 'GET' && p === '/api/events') {
		const id = u.searchParams.get('job');
		if (!jobs.has(id)) { res.writeHead(404); return res.end('no job'); }
		res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
		for (const evt of jobs.get(id).events) res.write(`data: ${JSON.stringify(evt)}\n\n`);
		if (jobs.get(id).status === 'done' || jobs.get(id).status === 'cancelled') { res.end(); return; }
		sseClients.get(id).add(res);
		const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 15000);
		req.on('close', () => { clearInterval(hb); sseClients.get(id)?.delete(res); });
		return;
	}

	if (req.method === 'GET' && p === '/api/job') {
		const id = u.searchParams.get('job');
		const j = jobs.get(id);
		return j ? sendJSON(res, 200, j) : sendJSON(res, 404, {ok: false});
	}

	// 人工点发布后回填 published 锚点 → content/<slug>/content.json（喂 fetch-feedback 闭环）
	if (req.method === 'POST' && p === '/api/record') {
		const b = await readJSON(req);
		const slug = slugSafe(b.slug || (b.jobId && jobs.get(b.jobId)?.meta?.slug) || new Date().toISOString().slice(0, 10));
		if (!slug) return sendJSON(res, 400, {ok: false, error: 'slug 非法'});
		const dir = path.join(ROOT, 'content', slug);
		fs.mkdirSync(dir, {recursive: true});
		const f = path.join(dir, 'content.json');
		let cur = {};
		try { cur = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
		const merged = {
			...cur,
			video: b.videoPath || cur.video,
			cover: b.coverPath || cur.cover,
			platforms: {...(cur.platforms || {}), ...(b.perPlatform || {})},
			published: {...(cur.published || {}), ...(b.published || {})},
			updated_at: new Date().toISOString(),
		};
		fs.writeFileSync(f, JSON.stringify(merged, null, 2));
		return sendJSON(res, 200, {ok: true, file: f});
	}

	// 品牌系列管理（新增系列）
	if (req.method === 'POST' && p === '/api/profiles') {
		const b = await readJSON(req);
		const cfgF2 = path.join(ROOT, 'config.json');
		const cfg2 = JSON.parse(fs.readFileSync(cfgF2, 'utf8'));
		cfg2.profiles = cfg2.profiles || [];
		if (b.action === 'add') {
			const key = String(b.key || '').trim();
			if (!/^[a-zA-Z0-9_-]{2,24}$/.test(key)) return sendJSON(res, 400, {ok: false, error: '系列 key 非法'});
			if (cfg2.profiles.some((x) => x.key === key)) return sendJSON(res, 400, {ok: false, error: '系列已存在'});
			cfg2.profiles.push({key, label: String(b.label || key).slice(0, 30), aliases: Array.isArray(b.aliases) ? b.aliases : [String(b.label||key)]});
		} else return sendJSON(res, 400, {ok: false, error: 'action 需为 add'});
		fs.writeFileSync(cfgF2, JSON.stringify(cfg2, null, 2) + '\n');
		return sendJSON(res, 200, {ok: true, profiles: cfg2.profiles});
	}

	// 只读身份探测：某账号在某平台登录了谁（结果缓存，供 UI 常显）
	const identities = globalThis.__identities ||= {};
	if (req.method === 'POST' && p === '/api/whoami') {
		const b = await readJSON(req);
		const {whoami} = await import('./accountinfo.mjs');
		const key = `${b.account}:${b.platform}`;
		identities[key] = {status: 'probing', ts: Date.now()};
		try {
			const r = await whoami(b.account, b.platform);
			identities[key] = {...r, ts: Date.now()};
			if (r.status === 'logged') rememberIdentity(b.account, b.platform, r.name);   // 记住：持久化到 config.json
			return sendJSON(res, 200, {ok: true, account: b.account, platform: b.platform, ...r});
		} catch (e) {
			identities[key] = {status: 'error', msg: e.message, ts: Date.now()};
			return sendJSON(res, 200, {ok: false, error: e.message});
		}
	}
	if (req.method === 'GET' && p === '/api/identities') {
		return sendJSON(res, 200, {ok: true, identities});
	}

	// 账号管理：增/删（写回 config.json；main 不可删）
	if (req.method === 'POST' && p === '/api/accounts') {
		const b = await readJSON(req);
		const cfgF = path.join(ROOT, 'config.json');
		const cfg = JSON.parse(fs.readFileSync(cfgF, 'utf8'));
		cfg.accounts = cfg.accounts || [];
		if (b.action === 'add') {
			const key = String(b.key || '').trim();
			if (!/^[a-zA-Z0-9_-]{2,24}$/.test(key)) return sendJSON(res, 400, {ok: false, error: '账号 key 只允许字母数字-_，2-24 位'});
			if (cfg.accounts.some((a) => a.key === key)) return sendJSON(res, 400, {ok: false, error: 'key 已存在'});
			// 下划线开头的是注释键（`_说明`），不是平台——别写进新账号的 platforms 列表
			const plats = Array.isArray(b.platforms) && b.platforms.length
				? b.platforms
				: Object.keys(cfg.platforms).filter((k) => !k.startsWith('_'));
			cfg.accounts.push({key, label: String(b.label || key).slice(0, 30), profile: String(b.profile || ''), identity: {}, platforms: plats});
		} else if (b.action === 'remove') {
			if (b.key === 'main') return sendJSON(res, 400, {ok: false, error: 'main 不可删除'});
			const i = cfg.accounts.findIndex((a) => a.key === b.key);
			if (i < 0) return sendJSON(res, 400, {ok: false, error: '账号不存在'});
			cfg.accounts.splice(i, 1);
		} else return sendJSON(res, 400, {ok: false, error: 'action 需为 add/remove'});
		fs.writeFileSync(cfgF, JSON.stringify(cfg, null, 2) + '\n');
		return sendJSON(res, 200, {ok: true, accounts: cfg.accounts});
	}

	// 为某账号打开其绑定平台的登录页（有头浏览器，人工扫码）
	if (req.method === 'POST' && p === '/api/login') {
		const b = await readJSON(req);
		const cfg = loadConfig();
		const acc = (cfg.accounts || []).find((a) => a.key === b.account) || {key: b.account || 'main', platforms: Object.keys(cfg.platforms)};
		if (b.platform) acc.platforms = [b.platform];
		const ctx = await getCtx(acc.key);
		const opened = [];
		for (const pid of acc.platforms) {
			const pf = cfg.platforms?.[pid];
			if (!pf?.enabled || !pf.loginUrl) continue;
			const page = await ctx.newPage();
			await page.goto(pf.loginUrl, {waitUntil: 'domcontentloaded'}).catch(() => {});
			opened.push(pf.name);
		}
		return sendJSON(res, 200, {ok: true, account: acc.key, opened});
	}

	if (req.method === 'GET' && p === '/api/jobs') {
		return sendJSON(res, 200, {ok: true, jobs: [...jobs.values()].map((j) => ({id: j.id, createdAt: j.createdAt, status: j.status, plan: j.plan}))});
	}

	// 一次性「并行」打开多个平台的页面（用户要求：所有同时打开，不是挨个打开）。
	//   target=upload → 各平台上传页（重新传/重新填）
	//   target=manage → 各平台内容/草稿管理页（看草稿到底有没有留下来）
	// 必须并行：每个 goto 最慢能到 60s，5 个平台串行就是 5 分钟，用户会以为卡死。
	if (req.method === 'POST' && p === '/api/open-pages') {
		const b = await readJSON(req);
		const cfg = loadConfig();
		const accountKey = String(b.account || 'main');
		const target = b.target === 'manage' ? 'manage' : 'upload';
		const wanted = Array.isArray(b.platforms) && b.platforms.length ? b.platforms : Object.keys(cfg.platforms || {});
		const list = [];
		for (const pid of wanted) {
			const pf = cfg.platforms?.[pid];
			if (!pf?.enabled) continue;
			const url = target === 'manage' ? (pf.manageUrl || pf.uploadUrl) : pf.uploadUrl;
			if (!url) continue;
			list.push({pid, name: pf.name || pid, url});
		}
		if (!list.length) return sendJSON(res, 200, {ok: true, account: accountKey, target, opened: [], note: '没有可打开的平台（检查平台是否 enabled）'});
		const ctx = await getCtx(accountKey);
		// 清掉遗留空标签，避免标签越开越多
		for (const pg of [...ctx.pages()]) {
			if (pg.isClosed()) continue;
			try { if (pg.url() === 'about:blank') await pg.close(); } catch {}
		}
		const opened = await Promise.all(list.map(async (x) => {
			try {
				const page = await ctx.newPage();
				let navOk = true;
				await page.goto(x.url, {waitUntil: 'domcontentloaded', timeout: 60000}).catch(() => { navOk = false; });
				// 别把「没打开」报成「打开成功」——顺手把最终落地 URL 和标题带回去，
				// 一眼就能看出是跳到了登录页、还是压根没加载出来（实测 YouTube 上传页会卡满 30s+）。
				const finalUrl = page.url();
				const title = await page.title().catch(() => '');
				return {platform: x.pid, name: x.name, url: x.url, ok: navOk, finalUrl, title,
					loginWall: /login|signin|accounts\.google/i.test(finalUrl)};
			} catch (e) {
				return {platform: x.pid, name: x.name, url: x.url, ok: false, error: e.message};
			}
		}));
		// 同窗口内所有标签都在了；把窗口提到前台一次（逐个 bringToFront 会互相抢，没意义）
		const last = [...ctx.pages()].pop();
		if (last) await last.bringToFront().catch(() => {});
		return sendJSON(res, 200, {ok: true, account: accountKey, target, count: opened.length, opened});
	}

	// 落盘「浏览器里当前所有页面的结构」——诊断用，只读，不点任何按钮。
	//
	// 为什么需要它：封面/字段的选择器只能从**真实登录态**的页面上拿到。
	// 复制 .session 起副本浏览器这条路是死的——副本 profile 拿不到 Chrome Keychain 里的
	// cookie 解密密钥，B站/视频号/YouTube 会显示成未登录（2026-09-13 实测，只有抖音能渲染）。
	// 所以改成「跑完一次真实任务 → 点一下这个按钮 → 各平台真实 DOM 落盘」。
	if (req.method === 'POST' && p === '/api/dump') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'main');
		const ctx = peekCtx(accountKey);
		if (!ctx) return sendJSON(res, 400, {ok: false, error: '这个账号的浏览器还没开着——先跑一次任务（或点「打开全部上传页」）再落盘'});
		const cfg = loadConfig();
		const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
		const pids = Object.entries(cfg.platforms || {}).filter(([, v]) => v?.enabled);
		const out = [];
		for (const page of [...ctx.pages()]) {
			if (page.isClosed()) continue;
			const url = page.url();
			if (!url || url === 'about:blank') continue;
			const host = hostOf(url);
			// 用 host 反查是哪个平台——比按打开顺序猜可靠得多
			const pid = pids.find(([, v]) => hostOf(v.uploadUrl) === host)?.[0]
				|| pids.find(([, v]) => hostOf(v.manageUrl) === host)?.[0] || 'unknown';
			const title = await page.title().catch(() => '');
			const r = await dumpFieldCandidates(page, `console-${pid}`);
			// 顺手截一张图。结构 JSON 说明「有什么」，截图说明「长什么样 / 弹窗开没开」——
			// 修选择器时这两样缺一不可（实测：视频号封面入口点下去没报错、DOM 也不动，
			// 光看 JSON 只能猜，截图一眼就看出是 hover 没生效）。
			const shot = path.join(os.tmpdir(), `pp-shot-console-${pid}.png`);
			const shotOk = await page.screenshot({path: shot}).then(() => true).catch(() => false);
			out.push({
				platform: pid, url, title, file: r?.file || null, shot: shotOk ? shot : null,
				fields: r?.info?.fields?.length || 0,
				placeholders: r?.info?.placeholders?.length || 0,
				shadow: r?.info?.shadowHosts?.length || 0,
				frames: r?.info?.frames?.length || 0,
				coverAreas: r?.info?.coverAreas?.length || 0,
				coverHits: (r?.info?.hits || []).filter((h) => /封面|缩略图|cover|thumbnail/i.test(h.txt)).length,
				links: (r?.info?.links || []).length,
				state: (r?.info?.state || '').slice(0, 120),
			});
		}
		return sendJSON(res, 200, {
			ok: true, account: accountKey, count: out.length, pages: out,
			note: '结构写到 /tmp/pp-dom-console-<平台>.json，截图写到 /tmp/pp-shot-console-<平台>.png；把这些文件发给 AI 就能精确改选择器',
		});
	}

	// 按**选择器**抓任意子树的完整结构（诊断用，只读，**不看可见性**）。
	//
	// 为什么需要它：`/api/dump` 的 coverAreas 只收**有布局**的元素，而视频号的
	// 「原视频信息」弹窗（div.common-dialog.edit-info-dialog）是**预渲染但隐藏**的
	// （点开前 box 全是 0×0），于是被可见性判断整条滤掉。可它的 DOM 里明明写着「视频封面」。
	// 这个接口直接按选择器抓——**弹窗开没开都能看**。
	if (req.method === 'POST' && p === '/api/dom') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'main');
		const selector = String(b.selector || '').trim();
		if (!selector) return sendJSON(res, 400, {ok: false, error: '需要 selector'});
		const ctx = peekCtx(accountKey);
		if (!ctx) return sendJSON(res, 400, {ok: false, error: '这个账号的浏览器还没开着——先点「打开全部上传页」'});
		const cfg = loadConfig();
		let page = null;
		if (b.platform) {
			page = pageForPlatform(ctx, cfg, String(b.platform), b.urlContains);
		} else {
			page = [...ctx.pages()].filter((pg) => !pg.isClosed() && pg.url() !== 'about:blank')[0] || null;
		}
		if (!page) {
			const open = [...ctx.pages()].filter((pg) => !pg.isClosed()).map((pg) => pg.url());
			return sendJSON(res, 400, {ok: false, error: b.platform ? `没找到 ${b.platform} 的页面` : '浏览器里没有可用的页面', openPages: open});
		}
		const r = await dumpSubtree(page, selector, String(b.label || b.platform || 'page'), {maxDepth: b.depth, maxNodes: b.maxNodes});
		if (!r) return sendJSON(res, 500, {ok: false, error: '抓子树失败（看服务日志）'});
		return sendJSON(res, 200, {
			ok: true, account: accountKey, platform: b.platform || null, url: page.url(),
			selector, matched: r.matched, file: r.file,
			note: `命中 ${r.matched} 个；结构写在 ${r.file}（不看可见性，隐藏弹窗也能看到）`,
		});
	}

	// 诊断定时选择器（只做 dry-run 填时间 + 延迟回读，绝不点击发布/提交按钮！）
	if (req.method === 'POST' && p === '/api/probe-schedule') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'account-b');
		const pid = String(b.platform || 'shipinhao');
		const when = String(b.at || '');
		const cfg = loadConfig();
		const ctx = await getCtx(accountKey);
		const pf = cfg.platforms?.[pid];
		if (!pf || !pf.uploadUrl) return sendJSON(res, 400, {ok: false, error: '未知平台'});
		const page = await ctx.newPage();
		try {
			await page.goto(pf.uploadUrl, {waitUntil: 'domcontentloaded', timeout: 60000}).catch(() => {});
			await new Promise((r) => setTimeout(r, 4000));
			const {applySchedule} = await import('./schedule.mjs');
			const res1 = await applySchedule(page, pid, when, {auto: false});
			// 额外等 1200ms 再读一次 DOM，抓 Vue/React 异步回弹！
			await new Promise((r) => setTimeout(r, 1200));
			const afterWait = await page.evaluate(() => {
				function queryAllDeep(node, sel, out = []) {
					try { for (const el of node.querySelectorAll(sel)) out.push(el); } catch {}
					let all = [];
					try { all = node.querySelectorAll('*'); } catch {}
					for (const el of all) if (el.shadowRoot) queryAllDeep(el.shadowRoot, sel, out);
					return out;
				}
				const ins = queryAllDeep(document, 'div.post-time-wrap input, .time-switch-wrp p.date-show, [class*="schedule-part"] input')
					.map((el) => ({tag: el.tagName, ph: el.getAttribute('placeholder') || '', cls: String(el.className || ''), val: el.value !== undefined ? el.value : (el.innerText || '').trim()}));
				const selLis = queryAllDeep(document, 'div.post-time-wrap li[class*="selected"]')
					.map((el) => ({parent: String(el.parentElement && el.parentElement.className || ''), text: (el.innerText || '').trim()}));
				const dd = queryAllDeep(document, 'dl.weui-desktop-picker__date dd.weui-desktop-picker__dd')[0];
				const ddVis = dd ? (dd.getBoundingClientRect().height > 5) : false;
				// 读取 Vue 组件绑定值（只读诊断：确认界面显示 19:30 时，底层表单 model 是 19:30 还是 20:00）
				function readVueTime(el) {
					const found = [];
					let cur = el;
					for (let i = 0; i < 8 && cur; i++, cur = cur.parentElement) {
						const v2 = cur.__vue__;
						const v3 = cur.__vueParentComponent;
						if (v2 && v2.$data) {
							for (const [k, v] of Object.entries(v2.$data)) {
								if (/time|date|sched|post|effective|val/i.test(k)) {
									found.push({lvl: i, k, v: typeof v === 'object' ? JSON.stringify(v).slice(0, 120) : String(v)});
								}
							}
						}
						if (v3) {
							const st = v3.setupState || v3.data || {};
							for (const [k, v] of Object.entries(st)) {
								if (/time|date|sched|post|effective|val/i.test(k)) {
									const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
									found.push({lvl: i, k, v: typeof raw === 'object' ? JSON.stringify(raw).slice(0, 120) : String(raw)});
								}
							}
							if (v3.props) {
								for (const [k, v] of Object.entries(v3.props)) {
									if (/time|date|model|val/i.test(k)) found.push({lvl: i, prop: k, v: String(v).slice(0, 120)});
								}
							}
						}
					}
					return found.slice(0, 20);
				}
				const wrap = queryAllDeep(document, 'div.post-time-wrap')[0];
				const dl = queryAllDeep(document, 'dl.weui-desktop-picker__date')[0];
				return {ins, selLis, ddVis, vueWrap: wrap ? readVueTime(wrap) : [], vueDl: dl ? readVueTime(dl) : []};
			}).catch((e) => ({err: e.message}));
			return sendJSON(res, 200, {ok: true, result: res1, after1200ms: afterWait});
		} finally {
			await page.close().catch(() => {});
		}
	}

	// 按**指定 URL** 开页侦察（诊断用，只读）。
	//
	// 为什么需要它：各平台的上传表单都要「先选视频」才渲染封面区，而用户没重跑任务时页面上什么都没有。
	// 但**已有作品的编辑页**里就有封面区。编辑入口是 SPA 按钮、拿不到 href，
	// 所以流程是：先 /api/dump 落盘管理页 → 从 links 里认出编辑页地址 → 用这个接口挨个打开看结构。
	// 全程只做「打开 + 读取」，不点任何按钮、不改任何东西。
	if (req.method === 'POST' && p === '/api/probe') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'main');
		const urls = (Array.isArray(b.urls) ? b.urls : [b.url]).filter(Boolean).map(String).slice(0, 8);
		if (!urls.length) return sendJSON(res, 400, {ok: false, error: '没给 urls'});
		const ctx = peekCtx(accountKey);
		if (!ctx) return sendJSON(res, 400, {ok: false, error: '这个账号的浏览器还没开着——先点「打开全部上传页」'});
		const waitMs = Number(b.waitMs) > 0 ? Math.min(Number(b.waitMs), 30000) : 6000;
		const out = [];
		for (let i = 0; i < urls.length; i++) {
			const u = urls[i];
			const rec = {url: u, ok: false};
			let page = null;
			try {
				page = await ctx.newPage();
				await page.goto(u, {waitUntil: 'domcontentloaded', timeout: 60000}).catch(() => {});
				await new Promise((r) => setTimeout(r, waitMs));   // SPA 渲染要时间
				rec.finalUrl = page.url();
				rec.title = await page.title().catch(() => '');
				const r = await dumpFieldCandidates(page, `probe-${i}`);
				rec.file = r?.file || null;
				rec.fields = r?.info?.fields?.length || 0;
				rec.placeholders = r?.info?.placeholders?.length || 0;
				rec.coverHits = (r?.info?.hits || []).filter((h) => /封面|缩略图|cover|thumbnail/i.test(h.txt)).length;
				rec.links = (r?.info?.links || []).length;
				rec.state = (r?.info?.state || '').slice(0, 160);
				rec.ok = true;
			} catch (e) {
				rec.error = e.message;
				try { if (page && !page.isClosed()) await page.close(); } catch {}
			}
			out.push(rec);
		}
		return sendJSON(res, 200, {ok: true, account: accountKey, count: out.length, pages: out,
			note: '每个 URL 的结构落在 /tmp/pp-dom-probe-<序号>.json'});
	}

	// 「塞了文件之后，页面到底收没收到」——按**时间序列**采样。只读诊断。
	//
	// 为什么需要它：`input.files.length` 一直被我当成「唯一能在 1 秒内判定进没进的判据」。
	// 2026-10-08 的现场推翻了这个假设 —— 视频号收到文件后**立刻把 input.value 清空**
	// （`e.target.value=''`，让同一个文件能再选一次，是标准做法），于是回读**恒为 0**。
	// 「页面接收了并清空」与「页面压根没接收」在 files.length 上**完全不可区分**：
	// 这个判据对这类页面**没有区分能力**，只会把每一次成功都报成失败（假阴性）。
	// 要换判据，就得先知道**页面自己的反应**（封面区/上传进度/预览）在第几秒出现。
	// 这个接口就是干这个的：塞一次文件，按你给的时间点各采样一遍，看它怎么变。
	//
	// ⚠ 它会**真的把文件交给页面**（等于跑了一次上传），但**不点任何按钮、不发布**。
	if (req.method === 'POST' && p === '/api/probe-upload') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'main');
		const ctx = peekCtx(accountKey);
		if (!ctx) return sendJSON(res, 400, {ok: false, error: '这个账号的浏览器还没开着——先点「打开全部上传页」'});
		const url = String(b.url || '');
		const file = String(b.file || '');
		const sel = String(b.selector || 'input[type="file"]');
		if (!url || !file) return sendJSON(res, 400, {ok: false, error: '需要 url 和 file'});
		if (!fs.existsSync(file)) return sendJSON(res, 400, {ok: false, error: `文件不存在：${file}`});
		const settleMs = Number(b.waitMs) > 0 ? Math.min(Number(b.waitMs), 30000) : 6000;
		const samples = (Array.isArray(b.samples) ? b.samples : [0, 200, 500, 1000, 2000, 3000, 5000, 8000, 12000, 20000, 30000])
			.map(Number).filter((n) => Number.isFinite(n) && n >= 0).sort((a, c) => a - c).slice(0, 30);

		// 页面内的采样器：**每次现查**，不持有元素句柄（SPA 会把元素整个重建掉）。
		const snap = (s) => {
			const el = document.querySelector(s);
			const cover = document.querySelector('div.single-cover-uploader-wrap');
			const vis = (n) => !!n && !!(n.offsetWidth || n.offsetHeight || n.getClientRects().length);
			const txt = document.body ? (document.body.innerText || '') : '';
			return {
				elExists: !!el,
				files: el ? (el.files ? el.files.length : -1) : -2,
				value: el ? String(el.value || '').slice(0, 50) : null,
				coverExists: !!cover,
				coverVisible: vis(cover),
				videoCount: document.querySelectorAll('video').length,
				imgs: document.querySelectorAll('img[src^="blob:"]').length,
				progressHit: (txt.match(/.{0,10}(上传中|上传成功|处理中|转码|上传失败).{0,10}/g) || []).slice(0, 4),
				pctHit: (txt.match(/\d{1,3}%/g) || []).slice(0, 4),
			};
		};

		const page = await ctx.newPage();
		const rec = {url, file: path.basename(file), selector: sel, settleMs, samples: []};
		try {
			await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 60000}).catch(() => {});
			await new Promise((r) => setTimeout(r, settleMs));
			rec.finalUrl = page.url();
			rec.title = await page.title().catch(() => '');
			rec.before = await page.evaluate(snap, sel).catch((e) => ({error: e.message}));

			const t0 = Date.now();
			try {
				await page.locator(sel).first().setInputFiles(file, {timeout: 15000});
				rec.setInputFiles = 'ok';
			} catch (e) {
				rec.setInputFiles = 'throw: ' + e.message;
			}

			let prev = 0;
			for (const t of samples) {
				if (t > prev) { await new Promise((r) => setTimeout(r, t - prev)); prev = t; }
				const s = await page.evaluate(snap, sel).catch((e) => ({error: e.message}));
				rec.samples.push(Object.assign({t: Date.now() - t0}, s));
			}
			rec.shot = path.join(os.tmpdir(), 'pp-probe-upload.png');
			await page.screenshot({path: rec.shot}).catch(() => {});
			rec.ok = true;
		} catch (e) {
			rec.error = e.message;
		} finally {
			try { if (!page.isClosed()) await page.close(); } catch {}
		}
		const dump = path.join(os.tmpdir(), 'pp-probe-upload.json');
		try { fs.writeFileSync(dump, JSON.stringify(rec, null, 1)); } catch {}
		return sendJSON(res, 200, {ok: rec.ok === true, account: accountKey, dump, shot: rec.shot || null, rec,
			note: '看 t（相对塞入时刻的毫秒）下 files / coverVisible / progressHit 怎么变'});
	}

	// 「点一下再落盘」——只点**你指定的那一个文字**，然后读取页面结构。诊断用。
	//
	// 为什么需要它：各平台的封面区是**懒渲染**的——管理页上那个 `edit-info-dialog` 只是个空壳，
	// 点开「修改描述和封面」才会长出真正的结构。抖音的「编辑作品」同理（而且它的编辑页
	// 就是发布页那套组件，正好能验证 douyinCovers 写的槽位对不对）。
	//
	// 安全边界：只按文字找**可见**元素、只点它一个；不滚动搜索、不遍历点击、不按 Esc。
	// 想核对点了什么，看返回的 `clicked` 字段。
	if (req.method === 'POST' && p === '/api/click-dump') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'main');
		const pid = String(b.platform || '');
		const text = String(b.text || '').trim();
		if (!pid || !text) return sendJSON(res, 400, {ok: false, error: '需要 platform 和 text'});
		const ctx = peekCtx(accountKey);
		if (!ctx) return sendJSON(res, 400, {ok: false, error: '这个账号的浏览器还没开着——先点「打开全部上传页」'});
		const cfg = loadConfig();
		const page = pageForPlatform(ctx, cfg, pid, b.urlContains);
		if (!page) {
			// 把该 host 下**实际开着**的页面列出来——同一平台常有多个页面（管理/上传/编辑），
			// 只回一句「没有这个平台的页面」会让人白猜。
			const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
			const pf = cfg.platforms?.[pid] || {};
			const host = hostOf(pf.manageUrl || pf.uploadUrl);
			const open = [...ctx.pages()].filter((pg) => !pg.isClosed() && hostOf(pg.url()) === host).map((pg) => pg.url());
			return sendJSON(res, 400, {ok: false, platform: pid, host, urlContains: b.urlContains || null, openPages: open,
				error: open.length ? `${pid} 开着 ${open.length} 个页面，但没一个 URL 含「${b.urlContains}」——用 urlContains 指定` : `浏览器里没有 ${pid} 的页面——先点「打开全部上传页」`});
		}
		const waitMs = Number(b.waitMs) > 0 ? Math.min(Number(b.waitMs), 30000) : 3500;
		const before = new Set(ctx.pages());
		const clicked = await markAndClick(page, text, {nth: b.nth, hoverFirst: b.hoverFirst !== false, hoverUp: b.hoverUp, hoverText: b.hoverText, hoverTextUp: b.hoverTextUp, skipDisabled: b.skipDisabled === true, clsMatch: b.clsMatch, clickSel: b.clickSel});
		if (clicked.error) return sendJSON(res, 200, {ok: false, error: clicked.error, platform: pid, url: page.url(), candidates: clicked.candidates || []});
		await new Promise((r) => setTimeout(r, waitMs));

		const out = [];
		for (const pg of [...ctx.pages()]) {
			if (pg.isClosed()) continue;
			const u = pg.url();
			if (!u || u === 'about:blank') continue;
			if (pg !== page && before.has(pg)) continue;   // 只看被点的页 + 它新开的页
			const r = await dumpFieldCandidates(pg, `click-${pid}${pg === page ? '' : '-new'}`);
			out.push({
				isClickedPage: pg === page, url: u, title: await pg.title().catch(() => ''),
				file: r?.file || null,
				fields: r?.info?.fields?.length || 0,
				placeholders: r?.info?.placeholders?.length || 0,
				coverHits: (r?.info?.hits || []).filter((h) => /封面|缩略图|cover|thumbnail/i.test(h.txt)).length,
				fileInputs: (r?.info?.fileInputs || []).length,
				state: (r?.info?.state || '').slice(0, 160),
			});
		}
		return sendJSON(res, 200, {ok: true, account: accountKey, platform: pid, clicked, count: out.length, pages: out,
			note: '结构落在 /tmp/pp-dom-click-<平台>*.json'});
	}

	// 截图——诊断用，只读。
	//
	// 为什么需要它：落盘给的是「结构」，判断不了「弹窗到底开没开」「按钮是不是被遮住」。
	// 实测吃过这个亏：视频号的「修改描述和封面」点下去没报错、DOM 也纹丝不动，
	// 光看 JSON 只能猜；截图一眼就能看出是 hover 没生效还是那一条本身不可编辑。
	// 支持 `click`：先点一下再截（省一轮往返）。
	if (req.method === 'POST' && p === '/api/shot') {
		const b = await readJSON(req);
		const accountKey = String(b.account || 'main');
		const ctx = peekCtx(accountKey);
		if (!ctx) return sendJSON(res, 400, {ok: false, error: '这个账号的浏览器还没开着——先点「打开全部上传页」'});
		const cfg = loadConfig();
		const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
		const targets = [];
		for (const pg of [...ctx.pages()]) {
			if (pg.isClosed()) continue;
			const u = pg.url();
			if (!u || u === 'about:blank') continue;
			if (b.platform) { const t = pageForPlatform(ctx, cfg, String(b.platform), b.urlContains); if (pg !== t) continue; }
			const host = hostOf(u);
			const pid = Object.entries(cfg.platforms || {}).filter(([, v]) => v?.enabled)
				.find(([, v]) => hostOf(v.uploadUrl) === host || hostOf(v.manageUrl) === host)?.[0] || 'unknown';
			targets.push({pg, pid});
		}
		if (!targets.length) return sendJSON(res, 400, {ok: false, error: '浏览器里没有可截图的页面'});
		const out = [];
		for (const {pg, pid} of targets) {
			const rec = {platform: pid, url: pg.url()};
			if (b.click) {
				const c = await markAndClick(pg, String(b.click), {nth: b.nth, hoverFirst: b.hoverFirst !== false, hoverUp: b.hoverUp, hoverText: b.hoverText, hoverTextUp: b.hoverTextUp, skipDisabled: b.skipDisabled === true, clsMatch: b.clsMatch, clickSel: b.clickSel});
				rec.clicked = c.error ? {error: c.error} : {tag: c.tag, cls: c.cls, text: c.text, sel: c.clickedSel || null, skippedDisabled: c.skippedDisabled || 0};
				if (!c.error) await new Promise((r) => setTimeout(r, Number(b.waitMs) > 0 ? Math.min(Number(b.waitMs), 20000) : 2500));
			}
			const f = path.join(os.tmpdir(), `pp-shot-${pid}.png`);
			try {
				await pg.screenshot({path: f, fullPage: !!b.full});
				rec.file = f;
			} catch (e) { rec.error = e.message; }
			out.push(rec);
		}
		return sendJSON(res, 200, {ok: true, account: accountKey, count: out.length, shots: out});
	}

	// 当前公网出口 IP（公众号 IP 白名单排障）
	if (req.method === 'GET' && p === '/api/myip') {
		try { const r = await fetch('https://api.ipify.org', {signal: AbortSignal.timeout(6000)}); const ip = (await r.text()).trim(); return sendJSON(res, 200, {ok: true, ip}); }
		catch (e) { return sendJSON(res, 200, {ok: false, error: e.message}); }
	}

	// ── 图文创作 草稿箱 ──
	if (p === '/api/instant/drafts' && req.method === 'GET') {
		return sendJSON(res, 200, {ok: true, drafts: loadJsonArr(INSTANT_DRAFTS_FILE)});
	}
	if (p === '/api/instant/drafts' && req.method === 'POST') {
		const b = await readJSON(req);
		const arr = loadJsonArr(INSTANT_DRAFTS_FILE);
		if (b.action === 'delete') {
			const i = arr.findIndex((x) => x.id === b.id);
			if (i >= 0) arr.splice(i, 1);
			saveJsonArr(INSTANT_DRAFTS_FILE, arr);
			return sendJSON(res, 200, {ok: i >= 0});
		}
		const id = b.id || crypto.randomUUID().slice(0, 8);
		const obj = {id, updatedAt: Date.now(), title: b.title || '', content: b.content || '', style: b.style, font: b.font, ratio: b.ratio, textAlign: b.textAlign, activeIdentity: b.activeIdentity, brandPosition: b.brandPosition, showSerial: !!b.showSerial, showDate: !!b.showDate};
		const i = arr.findIndex((x) => x.id === id);
		if (i >= 0) arr[i] = obj; else arr.unshift(obj);
		saveJsonArr(INSTANT_DRAFTS_FILE, arr);
		return sendJSON(res, 200, {ok: true, draft: obj});
	}
	if (p === '/api/instant/drafts' && req.method === 'DELETE') {
		const id = u.searchParams.get('id');
		const arr = loadJsonArr(INSTANT_DRAFTS_FILE);
		const i = arr.findIndex((x) => x.id === id);
		if (i >= 0) arr.splice(i, 1);
		saveJsonArr(INSTANT_DRAFTS_FILE, arr);
		return sendJSON(res, 200, {ok: i >= 0});
	}

	// ── 图片贴图 本地草稿箱 ──
	if (p === '/api/imagepost/drafts' && req.method === 'GET') {
		const list = loadJsonArr(IMG_DRAFTS_FILE).map((d) => ({id: d.id, title: d.title || '', count: (d.files || []).length, createdAt: d.createdAt, thumb: (d.files && d.files[0]) ? _fileDataUrl(d.files[0]) : ''}));
		return sendJSON(res, 200, {ok: true, drafts: list});
	}
	if (p === '/api/imagepost/drafts' && req.method === 'POST') {
		const b = await readJSON(req);
		const imgs = (b.imagesDataUrl || []).filter((x) => x && x.startsWith('data:image/'));
		if (!imgs.length) return sendJSON(res, 400, {ok: false, error: '没有图片'});
		const id = 'imgdraft-' + Date.now() + '-' + crypto.randomUUID().slice(0, 6);
		const dir = path.join(IMG_DRAFTS_DIR, id);
		const files = imgs.map((du, i) => _saveDataUrl(du, path.join(dir, 'img-' + (i + 1) + '.' + _extOf(du))));
		const arr = loadJsonArr(IMG_DRAFTS_FILE);
		arr.unshift({id, title: b.title || '', body: b.body || '', createdAt: Date.now(), files});
		saveJsonArr(IMG_DRAFTS_FILE, arr);
		return sendJSON(res, 200, {ok: true, id});
	}
	if (p === '/api/imagepost/drafts/load' && req.method === 'GET') {
		const id = u.searchParams.get('id');
		const d = loadJsonArr(IMG_DRAFTS_FILE).find((x) => x.id === id);
		if (!d) return sendJSON(res, 404, {ok: false, error: '草稿不存在'});
		return sendJSON(res, 200, {ok: true, title: d.title || '', body: d.body || '', images: (d.files || []).map(_fileDataUrl).filter(Boolean)});
	}
	if (p === '/api/imagepost/drafts/delete' && req.method === 'POST') {
		const b = await readJSON(req);
		const arr = loadJsonArr(IMG_DRAFTS_FILE);
		const i = arr.findIndex((x) => x.id === b.id);
		if (i >= 0) { (arr[i].files || []).forEach((fp) => { try { fs.unlinkSync(fp); } catch (e) {} }); arr.splice(i, 1); }
		saveJsonArr(IMG_DRAFTS_FILE, arr);
		return sendJSON(res, 200, {ok: i >= 0});
	}

	// ── 图片贴图发布：粘贴图片 → 公众号贴图号(newspic) + X ──
	if (req.method === 'POST' && p === '/api/image-publish') {
		const b = await readJSON(req);
		const imgs = (b.imagesDataUrl || []).filter((x) => x && x.startsWith('data:image/'));
		if (!imgs.length) return sendJSON(res, 400, {ok: false, error: '没有收到图片'});
		const slug = slugSafe(String(b.title || '').trim() || ('imagepost-' + Date.now()));
		const dir = path.join(ROOT, 'content', slug);
		const paths = imgs.map((du, i) => _saveDataUrl(du, path.join(dir, `image-${i + 1}.${_extOf(du)}`)));
		const results = [];
		if ((b.platforms || []).includes('wechat')) {
			try {
				const {getAccessToken, uploadImageGetMediaId, createImageDraft} = await import('./wechat.mjs');
				const token = await getAccessToken();
				const ids = [];
				for (const fp of paths.slice(0, 20)) ids.push(await uploadImageGetMediaId(token, fp));
				const dr = await createImageDraft({title: b.title || '', content: b.body || '', imageMediaIds: ids});
				results.push({platform: 'wechat', ok: true, detail: dr?.media_id || '', note: '已进公众号草稿箱（贴图号），请到后台人工发布'});
			} catch (e) { let m = e.message || String(e); if (m.includes('40164') || m.includes('invalid ip')) m = '微信IP白名单未包含本机出口IP（40164），请到公众号后台加入当前公网IP后重试。原始：' + m; results.push({platform: 'wechat', ok: false, error: m}); }
		}
		if ((b.platforms || []).includes('x')) {
			const safe = paths.slice(0, 4).map((fp, i) => { const tp = path.join(UPLOAD_DIR, `xpost-${Date.now()}-${i}${path.extname(fp) || '.jpg'}`); try { fs.copyFileSync(fp, tp); return tp; } catch (e) { return fp; } });
			let xText = (b.body || b.title || '').trim(); if (xText.length > 2750) xText = xText.slice(0, 2745) + '…';
			try {
				const {execFile} = await import('node:child_process'); const {promisify} = await import('node:util'); const run = promisify(execFile);
				const args = ['twitter', 'post', xText, '-f', 'json'];
				if (safe.length) args.push('--images', safe.join(','));
				const {stdout} = await run('opencli', args, {timeout: 90000});
				let url = ''; try { const r = JSON.parse(stdout || '{}'); url = r.url || (r.id ? `https://x.com/i/status/${r.id}` : ''); } catch (e) {}
				results.push({platform: 'x', ok: true, detail: url});
			} catch (e) {
				const detail = String((e && (e.stderr || e.stdout)) || '').slice(0, 300);
				try {
					await _fillXImages(b.account || 'main', xText, paths);
					results.push({platform: 'x', ok: true, detail: 'opencli失败→已填入浏览器', note: '请在打开的 X 窗口人工点发布'});
				} catch (e2) {
					results.push({platform: 'x', ok: false, error: `opencli: ${e.message}${detail ? ' | ' + detail : ''}；浏览器兜底失败: ${e2.message}`});
				}
			}
		}
		if ((b.platforms || []).includes('douyin')) {
			try {
				await _fillDouyinImages(b.account || 'main', b.title || '', b.body || '', paths);
				results.push({platform: 'douyin', ok: true, detail: '已填入抖音浏览器', note: '抖音图文：浏览器已填单，请人工确认后发布'});
			} catch (e) {
				let m = e.message || String(e);
				if (/Executable doesn't exist|browser|install|lookup/i.test(m)) m = 'Playwright 浏览器未安装：请在 5-pushpublic 运行 npx playwright install chromium 后重试。原始：' + m;
				results.push({platform: 'douyin', ok: false, error: m});
			}
		}
		return sendJSON(res, 200, {ok: true, slug, count: paths.length, results});
	}

	// ── 图文创作 发布（instant.html → job + SSE）：公众号文章/贴图号/X ──
	if (req.method === 'POST' && p === '/api/instant-publish') {
		const b = await readJSON(req);
		const platforms = Array.isArray(b.platforms) ? b.platforms : [];
		if (!platforms.length) return sendJSON(res, 400, {ok: false, error: '没有勾选平台'});
		const title = b.title || '', content = b.content || '', mode = b.mode || 'quick';
		const slug = slugSafe(String(title || '').trim() || ('instant-' + Date.now()));
		const dir = path.join(ROOT, 'content', slug);
		const imgs = [];
		(b.imagesDataUrl && b.imagesDataUrl.length ? b.imagesDataUrl : (b.imageDataUrl ? [b.imageDataUrl] : [])).forEach((du, i) => { if (!du || !String(du).startsWith('data:image/')) return; imgs.push(_saveDataUrl(du, path.join(dir, `card-${i + 1}.${_extOf(du)}`))); });
		let coverPath = null;
		if (b.coverDataUrl && String(b.coverDataUrl).startsWith('data:image/')) coverPath = _saveDataUrl(b.coverDataUrl, path.join(dir, 'cover.' + _extOf(b.coverDataUrl)));
		const id = crypto.randomUUID().slice(0, 8);
		const store = {id, createdAt: Date.now(), status: 'running', plan: platforms.map((pid) => ({platform: pid, account: b.account || 'main', mode})), events: [], results: null, meta: {slug}};
		jobs.set(id, store); sseClients.set(id, new Set());
		(async () => {
			const results = [];
			for (const pid of platforms) {
				pushEvent(id, {type: 'event', platform: pid, step: 'start', msg: `准备分发到 ${pid}...`});
				try {
					if (pid === 'wechatpic') {
						const {getAccessToken, uploadImageGetMediaId, createImageDraft} = await import('./wechat.mjs');
						const token = await getAccessToken();
						const ids = [];
						for (const fp of imgs.slice(0, 20)) ids.push(await uploadImageGetMediaId(token, fp));
						if (!ids.length) throw new Error('没有可用的卡片图片');
						const dr = await createImageDraft({title: title || content.slice(0, 20), content, imageMediaIds: ids});
						results.push({platform: pid, ok: true, detail: dr?.media_id || ''});
						pushEvent(id, {type: 'event', platform: pid, step: 'done', msg: `公众号贴图号草稿已创建（${ids.length} 张），请后台人工发布`});
					} else if (pid === 'wechat') {
						const {getAccessToken, uploadImageGetMediaId, createDraft} = await import('./wechat.mjs');
						const token = await getAccessToken();
						const md = sanitizeMarkdown(stripWikilinks(content || ''));
						const html = wechatCompatibleHtml(markdownToHtml(md));
						const coverSrc = coverPath || imgs[0];
						let thumb = null; if (coverSrc) thumb = await uploadImageGetMediaId(token, coverSrc);
						const dr = await createDraft({title: title || '图文', content: html, digest: extractDigestFromBody(content || '').slice(0, 120), thumbMediaId: thumb});
						results.push({platform: pid, ok: true, detail: dr?.media_id || ''});
						pushEvent(id, {type: 'event', platform: pid, step: 'done', msg: '公众号文章草稿已创建，请后台人工发布'});
					} else if (pid === 'x') {
						const safe = imgs.slice(0, 4).map((fp, i) => { const tp = path.join(UPLOAD_DIR, `xpost-${Date.now()}-${i}${path.extname(fp) || '.jpg'}`); try { fs.copyFileSync(fp, tp); return tp; } catch (e) { return fp; } });
						let text = (content || title || '').trim(); if (text.length > 2750) text = text.slice(0, 2745) + '…';
						try {
							const {execFile} = await import('node:child_process'); const {promisify} = await import('node:util'); const run = promisify(execFile);
							const args = ['twitter', 'post', text, '-f', 'json'];
							if (safe.length) args.push('--images', safe.join(','));
							const {stdout} = await run('opencli', args, {timeout: 90000});
							let url = ''; try { const r = JSON.parse(stdout || '{}'); url = r.url || (r.id ? `https://x.com/i/status/${r.id}` : ''); } catch (e) {}
							results.push({platform: pid, ok: true, detail: url});
							pushEvent(id, {type: 'event', platform: pid, step: 'done', msg: `X 已发布${url ? '：' + url : ''}`});
						} catch (oe) {
							try {
								await _fillXImages(b.account || 'main', text, imgs);
								results.push({platform: pid, ok: true, detail: 'opencli失败→已填入浏览器'});
								pushEvent(id, {type: 'event', platform: pid, step: 'done', msg: 'X 已在浏览器填好，请人工点发布'});
							} catch (pe) {
								throw new Error(`opencli失败: ${oe.message}；浏览器兜底失败: ${pe.message}`);
							}
						}
					} else if (pid === 'douyin') {
						try {
							await _fillDouyinImages(b.account || 'main', title, content, imgs);
							results.push({platform: pid, ok: true, detail: '已填入抖音浏览器'});
							pushEvent(id, {type: 'event', platform: pid, step: 'done', msg: '抖音图文已填入浏览器，请人工确认后发布'});
						} catch (e) {
							let m = e.message || String(e);
							if (/Executable doesn't exist|browser|install|lookup/i.test(m)) m = 'Playwright 浏览器未安装：请运行 npx playwright install chromium 后重试。原始：' + m;
							results.push({platform: pid, ok: false, error: m});
							pushEvent(id, {type: 'event', platform: pid, step: 'fail', msg: `抖音失败：${m}`});
						}
					} else {
						pushEvent(id, {type: 'event', platform: pid, step: 'warn', msg: `${pid} 暂不支持从图文创作直发，请用「图片贴图」或人工发布`});
						results.push({platform: pid, ok: false, error: 'unsupported-in-instant'});
					}
				} catch (e) {
					let m = e.message || String(e); if (m.includes('40164') || m.includes('invalid ip')) m = '微信IP白名单未包含本机出口IP（40164），请到公众号后台加入当前公网IP后重试。原始：' + m;
					results.push({platform: pid, ok: false, error: m});
					pushEvent(id, {type: 'event', platform: pid, step: 'fail', msg: `${pid} 失败：${m}`});
				}
			}
			store.results = results; store.status = 'done';
			pushEvent(id, {type: 'done', status: 'done', results});
		})();
		return sendJSON(res, 200, {ok: true, jobId: id, plan: store.plan});
	}

	res.writeHead(404, {'Content-Type': 'application/json'});
	res.end(JSON.stringify({ok: false, error: 'not found'}));
}

// 把探测到的昵称持久化进 config.json 的 accounts[].identity（“记住我是谁”）
function rememberIdentity(accountKey, platform, name) {
	try {
		const cfgF = path.join(ROOT, 'config.json');
		const cfg = JSON.parse(fs.readFileSync(cfgF, 'utf8'));
		const acc = (cfg.accounts || []).find((a) => a.key === accountKey);
		if (!acc || !name) return;
		acc.identity = acc.identity || {};
		acc.identity[platform] = {name, ts: Date.now()};
		fs.writeFileSync(cfgF, JSON.stringify(cfg, null, 2) + '\n');
	} catch (e) { log.warn('identity 落盘失败：' + e.message); }
}

// ─── 启动自检：浏览器没装的话，登录/发布/身份检测全会失败——早点讲清楚，别让人跑到一半才发现 ───
function preflightBrowser() {
	try {
		const execPath = chromium.executablePath();
		if (!fs.existsSync(execPath)) {
			log.warn('Playwright 浏览器没装 —— 登录 / 发布 / 身份检测都会失败。');
			log.info('修法：在本文件夹跑  npx playwright install chromium  （或 npm run setup）');
		}
	} catch { /* 自检失败不阻塞启动 */ }
}

// ─── 启动（端口自动递增避让） ───
let actualPort = argPort;
function listen(attempt = 0) {
	const server = http.createServer((req, res) => {
		handle(req, res).catch((e) => { try { sendJSON(res, 500, {ok: false, error: e.message}); } catch {} });
	});
	server.on('error', (e) => {
		if (e.code === 'EADDRINUSE' && attempt < 20) { actualPort += 1; listen(attempt + 1); }
		else { console.error(e); process.exit(1); }
	});
	server.listen(actualPort, HOST, () => {
		log.step(`发布控制台已启动（仅本机可访问）`);
		console.log(`\n  \x1b[34mhttp://${HOST}:${actualPort}\x1b[0m\n`);
		preflightBrowser();
		if (!process.argv.includes('--no-open')) {
			spawnSync('open', [`http://${HOST}:${actualPort}`]);   // macOS：自动弹出页面
		}
	});
}
listen();

process.on('SIGINT', async () => { console.log('\n关闭中…'); process.exit(0); });
