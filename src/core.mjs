/**
 * 发布引擎（单一事实源）：CLI（publish.mjs / publish_draft.mjs）与 Web 控制台（server.mjs）共用。
 * 职责：标题/标签限长、Obsidian Markdown 文案解析、任务计划构建（buildPlan）、
 *       串行执行（runJobs）、按账号隔离的浏览器 Profile 池、YouTube API 路线分派。
 * 红线：fill（填单-人工发布）模式绝不代点「发布」——只把页面停在发布按钮前。
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {openBrowser, loadConfig, copyToClipboard, log, setLogSink, parseFrontmatter, extractFirstHeading, stripWikilinks, extractDigestFromBody, ROOT} from './lib.mjs';
import {platforms, fileGuard} from './platforms.mjs';
import {normalizeCoverObj} from './covers.mjs';

// ─── 平台文案限制（从 publish_draft.mjs 升入，供 CLI/UI 共用） ───
// ⚠ 上限一律以**平台自己显示的那个数字**为准（UI 会把这里原样显示成「标题≤N字」徽标）。
// ⚠ 2026-10-15：视频号 **20 → 16**。真机依据（2026-10-08 截图落档）：
//   视频号发布页的「短标题」框在标题 **18 字**时飘红「标题超过16字限制」。
//   而**我们点【发布】前不会知道** —— 字段本身接受了文字、`fillBestEffort` 回读也一字不差
//   → 校验其实没通过，但**没有任何告警** = 本项目最忌讳的「静默失败」。
//   ⚠ 这条以前被记成「属文案侧，不动代码」，其实是**代码侧**：`platformTitle()` 会按
//     `TITLE_LIMIT[id]` 截断后填进去 —— 常数写大了，等于我们**主动填一个平台会拦的标题**。
export const TITLE_LIMIT = {xiaohongshu: 20, shipinhao: 16, douyin: 30, bilibili: 80, youtube: 100};
export const TAG_LIMIT = {douyin: 5, xiaohongshu: 10, shipinhao: 10, bilibili: 10, youtube: 30};
export const SHORT_TITLE_PLATFORMS = new Set(['xiaohongshu', 'shipinhao', 'douyin']);

/** 把 ISO / Date 统一成本机时区的「YYYY-MM-DD HH:mm」显示文本（发布台事件与 UI 共用）。 */
export function formatLocalDateTime(value) {
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return String(value || '');
	const p = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function truncate(str, n) {
	// 无上限的平台（x / tiktok / instagram）TITLE_LIMIT 为 undefined——
	// 不能走下面的 slice(0, undefined)（那会原样返回却仍拼上「…」），直接原样返回。
	if (!n || n <= 0) return str;
	const chars = [...str];
	if (chars.length <= n) return str;
	// ⚠⚠ 2026-10-15 修一个**差一错误（off-by-one）**：原来写的是 `slice(0, n) + '…'`，
	//   结果是 **n+1 个字** —— 恰好**超出平台上限一个字**。也就是说「截断」这个动作
	//   本身制造了新的超限（视频号 16 字上限会被截成 17 字，照样飘红）。
	//   **省略号也是一个字符**，所以要给它留出一位：`slice(0, n-1) + '…'` → 正好 n 个字。
	//   `Math.max(0, …)` 兜住 n=1 的退化情况（只剩一个省略号，仍然是 1 个字）。
	return chars.slice(0, Math.max(0, n - 1)).join('') + '…';
}

/**
 * 视频号短标题清洗（2026-11-29 真机红字实测）：
 *   视频号官方报错原文：「标题包含特殊字符，符号仅支持书名号、引号、冒号、加号、问号、百分号、摄氏度，逗号可用空格代替」。
 *   同时限长 16 字且不允许省略号 `…`，并避免把英文单词拦腰截断（如 `Tummy Time` → `Tummy Tim`）。
 */
export function sanitizeShipinhaoShortTitle(raw, maxLen = TITLE_LIMIT.shipinhao || 16) {
	let s = String(raw || '').trim();
	if (!s) return '';
	// 逗号/顿号/感叹号/破折号/竖线/括号/省略号等统一改为空格
	s = s.replace(/[，,、！!；;—–\-|｜/\\·•…()（）【】[\]「」『』]/g, ' ');
	// 仅保留中英文、数字、空格与视频号白名单符号：《》“”"：:+?？%℃
	s = s.replace(/[^\p{L}\p{N}\s《》“”"：:+?？%℃]/gu, '');
	s = s.replace(/\s+/g, ' ').trim();
	const chars = [...s];
	if (chars.length <= maxLen) return s;
	let cut = chars.slice(0, maxLen).join('');
	// 如果截断落在英文单词中间，回退到上一个词边界（避免出现 "Tummy Tim"）
	const nextChar = chars[maxLen] || '';
	if (/[A-Za-z0-9]/.test(cut[cut.length - 1] || '') && /[A-Za-z0-9]/.test(nextChar)) {
		const trimmed = cut.replace(/[A-Za-z0-9]+$/, '').trim();
		if ([...trimmed].length >= 4) cut = trimmed;
	}
	return cut.trim();
}

export function platformTitle(id, {mainTitle, shortTitle}) {
	const raw = (SHORT_TITLE_PLATFORMS.has(id) && shortTitle) ? shortTitle : mainTitle;
	if (id === 'shipinhao') return sanitizeShipinhaoShortTitle(raw, TITLE_LIMIT.shipinhao);
	return truncate(raw, TITLE_LIMIT[id]);
}

export function platformTags(id, allTags) {
	const n = TAG_LIMIT[id];
	return n ? allTags.slice(0, n) : allTags;
}

// ─── 话题默认写入描述（2026-11-24 用户定：所有发布默认带 #话题） ───
// 根因：浏览器填单只认描述文本，tags 数组不会自己变成话题；站台上的「#话题」按钮
// 只是输入框提示，不代填文案。所以统一在计划构建阶段把 tags 追加到描述末尾。
// 规则：按平台上限截断（TAG_LIMIT）、去重、幂等；显式 spec.autoTags === false 可关。
function stripTrailingTagLines(text) {
	const lines = String(text || '').split('\n');
	while (lines.length) {
		const last = lines[lines.length - 1].trim();
		if (!last) { lines.pop(); continue; }
		if (/^(?:#[^\s#]+\s*)+$/.test(last)) { lines.pop(); continue; }
		break;
	}
	return lines.join('\n').trim();
}
// 描述字数上限（用户 2026-12-03 真机截图：视频号表单飘红「描述超过1000字限制」）。
// 视频号与抖音都是 1000；B站 2000；YouTube 5000；小红书正文 1000。
// ⚠ 必须在**构建计划**阶段就截断，不能等页面填进去后让平台报错——
//   平台虽然接受了文字、回读也一致，但红字校验不通过，等于静默失败。
export const DESC_LIMIT = { xiaohongshu: 1000, shipinhao: 1000, douyin: 1000, bilibili: 2000, youtube: 5000 };

/** 描述截断：保留开头与结尾（结尾常有免责声明/CTA），中间用省略号，总字数严格 ≤ limit。 */
export function truncateDescription(str, limit) {
	const chars = [...String(str || '')];
	if (!limit || chars.length <= limit) return String(str || '');
	if (limit <= 20) return chars.slice(0, limit).join('');
	const tail = Math.min(200, Math.floor(limit * 0.3));
	const head = Math.max(0, limit - tail - 1);
	return chars.slice(0, head).join('') + '…' + chars.slice(-tail).join('');
}

export function withDefaultTags(id, spec) {
	const s = { ...(spec || {}) };
	const limit = DESC_LIMIT[id] || 0;
	if (s.autoTags === false) {
		// 不追加话题也要限长：显式文案同样可能超过平台描述上限。
		if (limit) {
			for (const key of ['body', 'description', 'text']) {
				if (typeof s[key] === 'string' && [...s[key]].length > limit) s[key] = truncateDescription(s[key], limit);
			}
		}
		return s;
	}
	const body = stripTrailingTagLines(s.body || s.description || s.text || '');
	const fromBody = [...body.matchAll(/#([^\s#，。！!?？、,]+)/g)].map((m) => m[1].trim());
	const declared = Array.isArray(s.tags) ? s.tags.map((t) => String(t).replace(/^#/, '').trim()) : [];
	const tags = platformTags(id, [...new Set([...declared, ...fromBody].filter(Boolean))]);
	if (!tags.length) {
		if (limit && [...body].length > limit) {
			const cut = truncateDescription(body, limit);
			s.body = cut; s.description = cut; s.text = cut;
		}
		return s;
	}
	const hashLine = tags.map((t) => '#' + t).join(' ');
	let bodyOut = body;
	if (limit) {
		// 先给话题行留位置，再截正文，保证最终总字数 ≤ 平台上限且话题不丢。
		const hashLen = [...hashLine].length;
		const sepLen = body ? 2 : 0;
		const bodyBudget = Math.max(0, limit - hashLen - sepLen);
		if ([...body].length > bodyBudget) bodyOut = bodyBudget > 0 ? truncateDescription(body, bodyBudget) : '';
	}
	const withTags = (bodyOut ? bodyOut + '\n\n' : '') + hashLine;
	s.body = withTags;
	s.description = withTags;
	// X 的适配器读的是 s.text（见 platforms.mjs x.primaryText）——
	// 2026-11-24 之前这里漏了，导致 X 推文永远没有话题行。
	s.text = withTags;
	s.tags = tags;
	return s;
}

// ─── Obsidian markdown → 各平台文案（约定：H1=标题；---/## 之后为对内参考，不进描述） ───
export function parseMarkdownDraft(mdPath) {
	const text = fs.readFileSync(mdPath, 'utf8');
	const lines = text.split('\n');

	let mainTitle = '';
	for (const l of lines) {
		const m = l.match(/^#\s+(.+)$/);
		if (m) { mainTitle = m[1].trim(); break; }
	}

	const bodyLines = [];
	let inRef = false;
	for (const l of lines) {
		if (/^#\s+/.test(l)) continue;
		if (/^---+\s*$/.test(l)) { inRef = true; continue; }
		if (/^##\s+/.test(l)) { inRef = true; continue; }
		if (inRef) continue;
		bodyLines.push(l);
	}
	// 纯标签行（整行只有 #xxx 词）不进正文——标签统一走 tags 数组追加，避免双份
	const dedupTagLines = bodyLines
		.filter((l) => !/^\s*(#[^\s#，。！!?？、,]+\s*)+$/.test(l));
	const body = dedupTagLines.join('\n')
		.replace(/```[\s\S]*?```/g, '')
		.replace(/（科普解读，不构成税务或法律执业意见）/g, '')
		.trim();

	let shortTitle = '';
	let category = '';
	const shortM = text.match(/短标题[^\n]*?[:：]\s*([^\n]+)/);
	if (shortM) shortTitle = shortM[1].trim();
	const catM = text.match(/分区[^\n]*?[/／]?属性[^\n]*?[:：]\s*([^\n]+)/);
	if (catM) category = catM[1].trim();

	const tagSrc = text.replace(/^#\s+.*$/m, '');
	const tags = [];
	const tagRe = /#([^\s#，。！!?？、,]+)/g;
	let tm;
	while ((tm = tagRe.exec(tagSrc)) !== null) {
		const t = tm[1].trim();
		if (t && !tags.includes(t)) tags.push(t);
	}

	return {mainTitle, shortTitle, category, body, tags};
}

export function buildPerPlatformFromMarkdown(mdPath) {
	const d = parseMarkdownDraft(mdPath);
	const mk = (id) => {
		const tags = platformTags(id, d.tags);
		const bodyWithTags = (d.body + '\n\n' + tags.map((t) => '#' + t).join(' ')).trim();
		return {title: platformTitle(id, d), body: bodyWithTags};
	};
	return {
		xiaohongshu: mk('xiaohongshu'),
		douyin: mk('douyin'),
		shipinhao: mk('shipinhao'),
		bilibili: {...mk('bilibili'), category: d.category},
		youtube: {title: platformTitle('youtube', d), description: d.body, tags: platformTags('youtube', d.tags)},
	};
}

// ─── 账号级浏览器 Profile 池（main=现有 .session/，其他=.session/accounts/<key>/） ───
const ctxPool = new Map();

// ─── 死句柄自愈（2026-09-27 加，线上事故逼出来的）──────────────────────────────
//
// 事故：浏览器窗口被关掉（或它自己崩了 / 机器睡了一觉），**但控制台进程还活着**。
// `ctxPool` 里那个 `BrowserContext` 就永久留在池子里，此后每次点「运行」都在
// `freshTab()` → `ctx.newPage()` **立刻**抛：
//     browserContext.newPage: Target page, context or browser has been closed
// 三个平台全是这一条、**0 秒就失败**，而且**点多少次都一样**——只有重启控制台才能恢复。
// 用户原话：「今天怎么运行不了了？刚试了3次，都是失败。」
//
// 所以「缓存了浏览器句柄」这件事必须配一个验活，否则缓存会变成一个永远修不好的状态。
// 判据用 `isClosed()`（Playwright 1.61 有：Indicates that the browser context is in the
// process of closing or has already been closed），再补一个 `pages()` 兜底——
// 进程被强杀时 `isClosed()` 不一定来得及标记。
function ctxAlive(ctx) {
	try {
		if (typeof ctx.isClosed === 'function' && ctx.isClosed()) return false;
		ctx.pages();   // 已断开时这里会抛
		return true;
	} catch { return false; }
}

// 这个错误是不是「浏览器/上下文已经没了」
export function isCtxGone(e) {
	return /has been closed|Target (page|context|browser)|browser has been closed|Protocol error/i
		.test(String(e?.message || e || ''));
}

// 丢掉某账号的句柄（死活用都一样：先摘出池子，再尽力关一次）
async function dropCtx(accountKey = 'main') {
	const cur = ctxPool.get(accountKey);
	if (!cur) return false;
	ctxPool.delete(accountKey);
	await cur.close().catch(() => {});   // 已经死了的话 close 会失败，无所谓
	return true;
}

export async function getCtx(accountKey = 'main') {
	const cur = ctxPool.get(accountKey);
	if (cur && ctxAlive(cur)) return cur;
	if (cur) {
		// ⚠ 这行日志不能省：没有它，「浏览器被关了」在控制台上**完全不可见**，
		//    用户只会看到「运行不了」，而不知道为什么、也不知道点「关闭浏览器」就能修。
		log.warn(`账号「${accountKey}」的浏览器已经不在（窗口被关掉 / 进程退出）——`
			+ '已丢弃旧句柄，正在重新打开一个');
		await dropCtx(accountKey);
	}
	ctxPool.set(accountKey, await openBrowser(accountKey));
	return ctxPool.get(accountKey);
}

export function peekCtx(accountKey = 'main') {
	const cur = ctxPool.get(accountKey) || null;   // 只查看不开新会话（身份探测复用用）
	return cur && ctxAlive(cur) ? cur : null;      // 死的当没有——否则下游会拿到一个必然抛错的句柄
}

// 当前已开着的账号浏览器（供 UI 显示「浏览器开着的有哪些」）
export function openAccountKeys() {
	// 只报**还活着**的（2026-09-27）：死句柄留在池子里时，界面会显示「浏览器开着」，
	// 但一点运行就全平台 0 秒失败——**显示和事实不一致会把人误导到错的方向**。
	return [...ctxPool.entries()].filter(([, ctx]) => ctxAlive(ctx)).map(([k]) => k);
}

// 关闭单个账号的浏览器（人工发布完收工用）；没开过则静默返回 false
export async function closeCtx(accountKey = 'main') {
	return dropCtx(accountKey);
}

export async function closeAllCtx() {
	for (const ctx of ctxPool.values()) await ctx.close().catch(() => {});
	ctxPool.clear();
}

// 每个平台开一个全新标签页，且跑完「不关」。
// 旧行为（fill 模式复用 ctx.pages()[0]）是致命伤：后一个平台 goto 会把前一个平台顶掉，
// 5 个平台跑完只剩最后一个——前面几个已上传的视频、已填的文案全没了。
// 2026-09-13 用户「我上传完平台我都看不到」就是这个原因（抖音是第一个跑的，第一个被顶掉）。
// 顺手清掉遗留的 about:blank，免得每跑一次多攒一堆空标签。
async function freshTab(ctx) {
	for (const p of [...ctx.pages()]) {
		if (p.isClosed()) continue;
		try { if (p.url() === 'about:blank') await p.close(); } catch {}
	}
	return ctx.newPage();
}

// 页面导航超时（ms）。原来硬编码 30s：YouTube 上传页实测能卡满 30s 直接判失败，
// 于是「页面打开了但没填单」——视频传没传、文案填没填全不确定。放宽到 60s。
const NAV_TIMEOUT = 60000;

// ─── 定时发布配置解析 ───
/**
 * 把整体 schedule 配置解析成「某平台」的实际定时设置。
 * schedule = {enabled, at(ISO), mode:'fill'|'auto', perPlatform:{[id]:{at,mode}}}
 * 返回 null 表示这个平台不启用定时。
 */
export function resolveSchedule(schedule, platformId) {
	if (!schedule || schedule.enabled === false) return null;
	const per = (schedule.perPlatform && schedule.perPlatform[platformId]) || null;
	const at = (per && per.at) || schedule.at;
	if (!at) return null;
	const mode = ((per && per.mode) || schedule.mode || 'auto') === 'fill' ? 'fill' : 'auto';
	return {enabled: true, at, mode};
}


/** X 专用压缩：114MB/1080p 的成片在 X 上传/处理要 30–60 分钟，压成 720p 约 20–30MB，几分钟传完。
 *  只影响 X 平台上传副本，不改变原始成片与其它平台。带缓存（源文件不变则复用）；支持 signal 立即中止 ffmpeg。 */
async function makeXCompact(videoPath, signal = null) {
  try {
    if (!videoPath || !fs.existsSync(videoPath)) return videoPath;
    if (signal && signal.aborted) throw Object.assign(new Error('用户已立即停止'), { cancelled: true });
    const st = fs.statSync(videoPath);
    if (st.size < 40 * 1024 * 1024) return videoPath; // 小于 40MB 直接传
    const out = path.join(path.dirname(videoPath), path.basename(videoPath, path.extname(videoPath)) + '-x720.mp4');
    if (fs.existsSync(out) && fs.statSync(out).size > 1024 * 1024 && fs.statSync(out).mtimeMs >= st.mtimeMs) return out;
    const tmpOut = out + '.tmp.mp4';
    log.info('X 视频压缩中（720p，约 1–2 分钟）…');
    const code = await new Promise((resolveP, rejectP) => {
      const child = spawn('ffmpeg', ['-y', '-i', videoPath, '-vf', 'scale=-2:720', '-c:v', 'libx264', '-crf', '24', '-preset', 'fast', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmpOut], {stdio: 'ignore'});
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try { child.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1200);
        try { fs.rmSync(tmpOut, { force: true }); } catch {}
        rejectP(Object.assign(new Error('用户已立即停止（已终止 X 压缩进程）'), { cancelled: true }));
      };
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('close', (c) => {
        if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
        if (!aborted) resolveP(c);
      });
      child.on('error', (err) => {
        if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
        if (!aborted) rejectP(err);
      });
    });
    if (code === 0 && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 1024 * 1024) {
      fs.renameSync(tmpOut, out);
      log.ok('X 压缩完成：' + (fs.statSync(out).size / 1024 / 1024).toFixed(1) + ' MB');
      return out;
    }
    try { fs.rmSync(tmpOut, { force: true }); } catch {}
  } catch (e) {
    if (e && e.cancelled) throw e;
    log.warn('X 视频压缩失败，改用原片：' + e.message);
  }
  return videoPath;
}

// ─── 计划构建 ───
/**
 * buildPlan({videoPath, coverPath, perPlatform, selections})
 * selections: [{platform, account='main', mode='fill'|'draft'}]
 * 规则：平台未启用/无适配器/无文案 → 静默跳过（一切以勾选为准，未选中的完全不碰）。
 * 特殊路线：YouTube 在 draft 模式且 youtube_api.enabled 时走纯 API（private=草稿），不开浏览器页。
 */
export function buildPlan({videoPath, coverPath = null, coverPaths = {}, perPlatform, selections = [], mdPath = null, schedule = null}) {
	const cfg = loadConfig();
	const jobs = [];
	for (const sel of selections) {
		const id = sel.platform;
		const mode = sel.mode || 'fill';
		const accountKey = sel.account || 'main';
		// 文章模式：公众号走 CLI 子进程（publish_article.mjs → 微信 API 草稿箱），无浏览器参与
		if (id === 'wechat') {
			if (mode === 'article' && mdPath && cfg.wechat?.enabled) {
				jobs.push({id, kind: 'cli', pcfg: {name: '公众号'}, pspec: {}, accountKey, mode, mdPath,
					argv: [path.join(ROOT, 'src', 'publish_article.mjs'), mdPath]});
			}
			continue;
		}
		const pcfg = cfg.platforms?.[id];
		const rawSpec = perPlatform?.[id];
		if (!pcfg?.enabled || !rawSpec) continue;
		const pspec = withDefaultTags(id, rawSpec);
		// 封面来源归一化。coverPaths[id] 是对象 {main, extras:[{key,path}…]}（covers.mjs 生成，
		// 前端透传），但旧前端/旧 localStorage 里 extras 可能还是纯路径字符串——
		// normalizeCoverObj 统一成对象形状，否则 pickCovers 认不出 key='h'，
		// 抖音横封面 / B站首页推荐封面会静默跳过（2026-09-13 修的真 bug）。
		const covObj = normalizeCoverObj(coverPaths[id] || coverPath || null, id);
		const cover = covObj?.main || null;
		// YouTube API 路线：draft 模式，或「配置开启 useForScheduled + 定时且模式不是只填时间」时，
		// 走官方 Data API（private + publishAt 定时公开），不打开浏览器。
		const schedYt = resolveSchedule(schedule, id);
		const ytApiScheduled = !!(cfg.youtube_api?.enabled && cfg.youtube_api?.useForScheduled
			&& schedYt && schedYt.enabled !== false && schedYt.mode && schedYt.mode !== 'fill');
		if (id === 'youtube' && cfg.youtube_api?.enabled && (mode === 'draft' || ytApiScheduled)) {
			jobs.push({id, kind: 'api', pcfg: {...pcfg, name: cfg.youtube_api.name || 'YouTube'}, pspec,
				accountKey, mode, videoPath, coverPath: cover, schedule: schedYt});
			continue;
		}
		if (!platforms[id]) continue;
		if (mode === 'article' && !platforms[id].fillArticle) continue;
		jobs.push({id, kind: 'browser', pcfg, pspec, accountKey, mode, videoPath, coverPath: cover, covers: covObj, adapter: platforms[id], schedule: resolveSchedule(schedule, id)});
	}
	return jobs;
}

// ─── 执行（串行；顺序=selections 顺序） ───
/**
 * runJobs(jobs, {gate, onEvent, shouldStop})
 *  gate(job, {page, text})       fill 模式人工闸门：CLI 注入 waitEnter；Web 端传 null（不阻塞队列，靠 onEvent 推状态）
 *  shouldStop()                  返回 true 则不再启动下一个平台（Web 端「停止」按钮用）。
 *                                注意：只能拦在平台边界——正在上传/填单中的那一个平台不会被中途掐断。
 *  onEvent({platform,account,step,msg})  step: start|filled|warn|draft_saved|await_human|done|fail|cancelled
 * 返回 results[]：{job, ok, cancelled?, error?}
 */
export async function runJobs(jobs, {gate = null, onEvent = null, shouldStop = null, signal = null} = {}) {
	const emit = (e) => { try { onEvent?.(e); } catch {} };
	const stop = () => { try { return !!shouldStop?.() || !!(signal && signal.aborted); } catch { return !!(signal && signal.aborted); } };
	const isAborted = () => !!(signal && signal.aborted);
	const abortErr = () => Object.assign(new Error('用户已立即停止'), { cancelled: true });
	const raceAbort = (promise) => {
		if (!signal) return promise;
		if (signal.aborted) return Promise.reject(abortErr());
		return new Promise((resolveP, rejectP) => {
			const onAbort = () => rejectP(abortErr());
			signal.addEventListener('abort', onAbort, { once: true });
			Promise.resolve(promise).then(
				(v) => { try { signal.removeEventListener('abort', onAbort); } catch {} resolveP(v); },
				(e) => { try { signal.removeEventListener('abort', onAbort); } catch {} rejectP(e); },
			);
		});
	};
	const results = [];

	// 标签页堆太多会拖慢一切（每个平台都是重型 SPA，还各自挂着几十 MB 的视频）。
	// 2026-09-24 实测教训：排查时留下的 5 个 B站 标签页 + 3 个任务标签 = 8 个，
	// 当次 B站 上传就出现了「文件进了 input、页面却毫无反应」——疑似资源被榨干。
	//
	// ⚠ 这里必须用 `peekCtx`（只查看、**不开浏览器**），不能用 `getCtx`（2026-09-27 改）：
	//   ① `getCtx` 会**为了数标签页先把浏览器打开**——被动检查不该有这种副作用；
	//   ② 更要命：`getCtx` 会在**日志出口接上之前**发现「句柄已死」，于是那句
	//      「浏览器已经不在」的告警只打到服务端终端、**控制台网页上完全看不见**
	//      （2026-09-27 被 `verify-ctx` 逮到：告警确实发生了，但没进任务事件流）。
	//      改用 peekCtx 后，检测推迟到循环内，告警就能冒泡到对应平台的卡片上。
	// 只**提醒**、绝不自动关：用户可能正开着某个平台的填单页等着人工点发布。
	// （事件必须挂在具体平台上——控制台前端按 platform 找卡片，给 null 会找不到。）
	let tabCountHint = 0;
	try {
		const ctx0 = peekCtx(jobs[0].accountKey);   // 没开着就是 null，别顺手开一个
		if (ctx0) {
			const n = [...ctx0.pages()].filter((p) => !p.isClosed()).length;
			if (n >= 8) tabCountHint = n;
		}
	} catch {}

	for (const job of jobs) {
		if (tabCountHint) {
			emit({platform: job.id, account: job.accountKey, step: 'warn',
				msg: `⚠ 浏览器里已经开着 ${tabCountHint} 个标签页——标签太多会拖慢上传（可能卡住不启动）。`
					+ '建议先关掉不用的标签页（尤其同一平台的历史上传页/管理页）再跑。'});
			tabCountHint = 0;   // 只提示一次
		}
		if (stop()) {
			results.push({job, ok: false, cancelled: true, error: '已取消'});
			emit({platform: job.id, account: job.accountKey, step: 'cancelled', msg: '已取消（未执行）'});
			continue;
		}
		emit({platform: job.id, account: job.accountKey, step: 'start',
			msg: job.mode === 'draft' ? '草稿模式' : '填单-人工发布'});
		// 适配器（platforms.mjs）里的 log.* 必须冒泡成「这个平台」的任务事件。
		// 否则它在下层喊「文案没填上」，网页上完全看不见，界面照样报「已填单」——
		// 用户就以为成功了（2026-09-13 X 空推文正是这个盲区）。
		setLogSink((level, msg) => emit({platform: job.id, account: job.accountKey,
			step: level === 'warn' ? 'warn' : 'progress',
			msg: level === 'warn' ? '⚠ ' + msg : msg}));
		try {
			if (job.kind === 'api') {
				const detail = await raceAbort(runApiJob(job));
				if (isAborted()) throw abortErr();
				const sched = (job.schedule && job.schedule.enabled !== false && job.schedule.mode !== 'fill')
					? { ok: true, supported: true, applied: true, clicked: true, scheduledAt: formatLocalDateTime(job.schedule.at), reason: 'YouTube 官方 API 定时发布（private → publishAt 到点自动公开）' }
					: null;
				results.push({job, ok: true, detail, schedule: sched});
				emit({platform: job.id, account: job.accountKey, step: 'done', msg: `API 完成 ${detail?.id || ''}` + (sched ? '（已定时 ' + sched.scheduledAt + '）' : '')});
				continue;
			}

			if (job.kind === 'cli') {
				const child = spawn(process.execPath, job.argv, {cwd: ROOT});
				const ok = await new Promise((resolve) => {
					let killedByAbort = false;
					const onAbort = () => {
						killedByAbort = true;
						try { child.kill('SIGTERM'); } catch {}
						setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1200);
						resolve('aborted');
					};
					if (signal) {
						if (signal.aborted) { onAbort(); return; }
						signal.addEventListener('abort', onAbort, { once: true });
					}
					const done = (val) => {
						if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
						if (!killedByAbort) resolve(val);
					};
					child.stdout.on('data', (d) => { for (const line of String(d).split('\n')) if (line.trim()) emit({platform: job.id, account: job.accountKey, step: 'progress', msg: line.trim()}); });
					child.stderr.on('data', (d) => { for (const line of String(d).split('\n')) if (line.trim()) emit({platform: job.id, account: job.accountKey, step: 'progress', msg: line.trim()}); });
					child.on('close', (code) => done(code === 0));
					child.on('error', (e) => { emit({platform: job.id, account: job.accountKey, step: 'progress', msg: 'spawn 失败：' + e.message}); done(false); });
				});
				if (ok === 'aborted' || isAborted()) throw abortErr();
				if (ok) { results.push({job, ok: true}); emit({platform: job.id, account: job.accountKey, step: 'done', msg: '公众号草稿已创建（去后台人工发布）'}); }
				else { results.push({job, ok: false, error: 'publish-article 退出非零'}); emit({platform: job.id, account: job.accountKey, step: 'fail', msg: '公众号发布失败（看进度日志）'}); }
				continue;
			}

			// ⚠ 发车前先验「视频文件在不在」（2026-10-08 加，一处覆盖所有平台）。
			//   现场：视频号连续 14 次失败里有 5 次引用的视频文件**根本不在磁盘上**
			//   （含 1 次 videoPath 为空）。这类失败最坑的是**报错指向错的方向**：
			//   setInputFiles 抛的 ENOENT 被适配器的兜底 catch 吞掉，日志只剩
			//   「filechooser 超时 15s」，看着像页面改版/选择器失效 → 人会去改完全无关的地方（§B）。
			//   `uploads/console/` 是控制台拖拽落盘目录、会被清理（走回收站），
			//   所以「表单里选过视频」≠「文件还在」——必须每次发车前现问一次。
			//   注意：这里只**告警不拦**——没视频照样值得开页填文案，用户手动补一个就行。
			if (job.mode !== 'article') {
				const vg = fileGuard(job.videoPath, {what: '视频文件'});
				if (!vg.ok) {
					emit({platform: job.id, account: job.accountKey, step: 'warn',
						msg: `⚠ ${vg.reason}——本次仍会打开页面并填好文案，但**视频不会被上传**，请在浏览器里手动选一个。`});
				}
			}

			if (isAborted()) throw abortErr();
			let ctx = await raceAbort(getCtx(job.accountKey));
			// 一律「每平台独立标签、跑完保留」：这样跑完你能同时看到所有平台的待发布页面，
			// 逐个核对后自己点【发布】。（draft/article 也是同样行为，不再区分。）
			//
			// ⚠ 开标签这一步要能**自愈**（2026-09-27 加）：浏览器可能在「刚验活」和「真的开页」
			//   之间被关掉（用户手滑关窗口、进程崩、机器睡）。不重试的话这一次任务整条失败，
			//   而用户完全不知道发生了什么——线上就是这样连点了 3 次、3 次 0 秒全灭。
			let page;
			try {
				page = await raceAbort(freshTab(ctx));
			} catch (e) {
				if (e && e.cancelled) throw e;
				if (!isCtxGone(e)) throw e;
				log.warn('浏览器中途不见了（窗口被关掉 / 进程退出）——已丢弃旧句柄、重新打开后再试一次');
				await dropCtx(job.accountKey);
				ctx = await raceAbort(getCtx(job.accountKey));
				page = await raceAbort(freshTab(ctx));
			}
			// 立即中止监听：若用户在当前平台上传/填单过程中点「立即停止」，只关闭当前正在跑的这一张标签页，
			// 让 Playwright 卡住的 goto/fill/schedule 立刻退出，且不影响前面已经填好保留着的平台标签页！
			const closeActivePageOnAbort = () => {
				try { if (page && !page.isClosed()) page.close().catch(() => {}); } catch {}
			};
			if (signal) {
				if (signal.aborted) { closeActivePageOnAbort(); throw abortErr(); }
				signal.addEventListener('abort', closeActivePageOnAbort, { once: true });
			}
			try {
				// 把当前平台的标签提到前台（2026-09-24 加）。两个作用：
				//   ① 用户能实时看到正在填哪个平台（半自动流程里「看得见」本身就是需求）；
				//   ② 后台标签会被 Chromium 节流（定时器/渲染降频），而不少平台的上传进度
				//      依赖前端定时器上报——放前台能避开这一整类「传不上去」的玄学问题。
				await page.bringToFront().catch(() => {});
				const text = job.adapter.primaryText(job.pspec);
				if (text) {
					// 别无条件说「已复制」——剪贴板在非 GUI 会话里会静默失败（见 lib.mjs copyToClipboard）
					const copied = copyToClipboard(text);
					log.info(copied ? '文案已复制到剪贴板（填不上时 Cmd+V 即可）' : '剪贴板不可用，文案没复制成功——请在页面里手动复制');
				}

				let fillError = null;
				// 导航超时不再直接判死：页面可能只是加载慢。放行到 fill，让适配器自己去等选择器——
				// 成功就成功，失败再报真正的错（比「因为导航慢所以整条跳过」有用得多）。
				const navWarn = await raceAbort(page.goto(job.pcfg.uploadUrl, {waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT})).then(() => null, (e) => {
					if (e && e.cancelled) throw e;
					return e;
				});
				if (isAborted()) throw abortErr();
				if (navWarn) emit({platform: job.id, account: job.accountKey, step: 'progress',
					msg: `上传页打开超时（${NAV_TIMEOUT / 1000}s），仍继续尝试填单`});
				try {
					if (job.mode === 'article') await raceAbort(job.adapter.fillArticle(page, job.pspec, {images: job.pspec.images || []}));
					else {
						if (job.id === 'x') job.videoPath = await makeXCompact(job.videoPath, signal);
						if (isAborted()) throw abortErr();
						await raceAbort(job.adapter.fill(page, job.pspec, {video: job.videoPath, cover: job.coverPath, covers: job.covers, draft: job.mode === 'draft', schedule: job.schedule || null}));
					}
				}
				catch (e) {
					if ((e && e.cancelled) || isAborted()) throw abortErr();
					fillError = e;
				}
				if (isAborted()) throw abortErr();
				if (fillError) {
					const hint = navWarn
						? ' —— 上传页可能没打开成功（网络/代理），标签页已保留，可手动刷新重试'
						: ' —— 视频通常已上传、文案在剪贴板，可手动补齐';
					emit({platform: job.id, account: job.accountKey, step: 'warn', msg: fillError.message + hint});
					log.warn('自动填充中断：' + fillError.message);
					log.info('别慌——标签页留在浏览器里没关，可手动补齐。');
				} else {
					emit({platform: job.id, account: job.accountKey, step: 'filled', msg: '已填单（标签页已保留，等你点发布）'});
				}

				// 定时发布：填单成功后按需设置（验证不过就交回人工，绝不盲点）
				let scheduleInfo = null;
				if (!fillError && job.schedule && job.mode !== 'draft') {
					try {
						const {applySchedule} = await import('./schedule.mjs');
						scheduleInfo = await raceAbort(applySchedule(page, job.id, job.schedule.at, {auto: job.schedule.mode !== 'fill'}));
						if (isAborted()) throw abortErr();
						if (scheduleInfo.skipped) {
							emit({platform: job.id, account: job.accountKey, step: 'skip',
								msg: scheduleInfo.reason || '该平台不支持定时发布，已跳过'});
						} else if (scheduleInfo.ok) {
							emit({platform: job.id, account: job.accountKey, step: 'scheduled',
								msg: `已定时 ${scheduleInfo.scheduledAt}` + (scheduleInfo.clicked ? '（已替你点「定时发布」）' : '（发布按钮留给你点）')
									+ (scheduleInfo.reason ? ' · ' + scheduleInfo.reason : '')});
						} else {
							emit({platform: job.id, account: job.accountKey, step: 'warn',
								msg: '定时发布没设置成功：' + (scheduleInfo.reason || '未知原因') + '——请在页面里手动设置'});
						}
					} catch (e) {
						if ((e && e.cancelled) || isAborted()) throw abortErr();
						scheduleInfo = {ok: false, reason: e.message};
						emit({platform: job.id, account: job.accountKey, step: 'warn', msg: '定时发布异常：' + e.message});
					}
				}

				if (job.mode === 'draft') {
					emit({platform: job.id, account: job.accountKey, step: 'draft_saved', msg: '草稿已保存（标签页保持打开）'});
				} else if (gate && !(scheduleInfo && (scheduleInfo.clicked || scheduleInfo.draftSaved))) {
					emit({platform: job.id, account: job.accountKey, step: 'await_human', msg: '等待人工核对并点击发布'});
					await raceAbort(gate(job, {page, text}));
				}

				results.push({job, ok: !fillError, error: fillError?.message, schedule: scheduleInfo});
				emit({platform: job.id, account: job.accountKey, step: 'done', msg: '完成'});
			} finally {
				if (signal) try { signal.removeEventListener('abort', closeActivePageOnAbort); } catch {}
			}
		} catch (e) {
			if ((e && e.cancelled) || isAborted()) {
				results.push({job, ok: false, cancelled: true, error: e?.message || '用户已立即停止'});
				emit({platform: job.id, account: job.accountKey, step: 'cancelled', msg: '已立即中止当前平台执行'});
			} else {
				results.push({job, ok: false, error: e.message});
				emit({platform: job.id, account: job.accountKey, step: 'fail', msg: e.message});
			}
		} finally {
			setLogSink(null);   // 每个平台跑完就摘掉，别让日志串到下一个平台
		}
	}
	return results;
}

async function runApiJob(job) {
	if (job.id === 'youtube') {
		const youtube = await import('./youtube_api.mjs');
		const s = job.pspec;
		const cfg = loadConfig();
		const ya = cfg.youtube_api || {};
		const publishAt = (job.schedule && job.schedule.enabled !== false && job.schedule.mode !== 'fill') ? job.schedule.at : null;
		const res = await youtube.uploadVideo(job.videoPath, {
			title: s.title || '',
			description: s.description || s.body || '',
			tags: s.tags || [],
			privacyStatus: 'private',
			publishAt,
			categoryId: (ya.categoryByAccount && ya.categoryByAccount[job.accountKey]) || ya.categoryId || '22',
			madeForKids: !!ya.madeForKids,
			defaultLanguage: ya.defaultLanguage || 'zh-Hans',
		});
		if (job.coverPath) {
			try { await youtube.setThumbnail(res.id, job.coverPath); }
			catch (e) { log.warn('YouTube 缩略图设置失败（可手动设置）：' + e.message); }
		}
		return { ...res, scheduledAt: publishAt ? formatLocalDateTime(publishAt) : null };
	}
	throw new Error(`未知 API 平台：${job.id}`);
}

// ─── 预览（等价 CLI --dry：返回截断后的逐平台 payload） ───
export function previewPlan(perPlatform) {
	return Object.fromEntries(Object.entries(perPlatform).map(([id, rawSpec]) => {
		const spec = withDefaultTags(id, rawSpec);
		return [id, {
			title: spec.title || '',
			titleChars: [...(spec.title || '')].length,
			titleLimit: TITLE_LIMIT[id] || null,
			body: spec.body || spec.description || spec.text || '',
			tags: spec.tags || [],
		}];
	}));
}

// ─── 文章模式（2026-09-12）：一条 md → 公众号API草稿 + 小红书长文/图文 + 抖音图文 + X ───
export const ARTICLE_PLATFORMS = ['wechat', 'xiaohongshu', 'douyin', 'x'];

export function buildArticleSpec(mdPath) {
	const raw = fs.readFileSync(mdPath, 'utf8');
	const { frontmatter, body } = parseFrontmatter(raw);
	const title = String(frontmatter.title || extractFirstHeading(raw) || path.basename(mdPath, path.extname(mdPath))).trim();
	const digest = extractDigestFromBody(stripWikilinks(body));
	const bodyPlain = stripWikilinks(body)
		.replace(/!\[[^\]]*\]\(([^)]+)\)/g, '')
		.replace(/!\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, '')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/\*([^*]+)\*/g, '$1')
		.replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	const mdDir = path.dirname(mdPath);
	const images = [];
	for (const m of raw.matchAll(/!\[[^\]]*\]\(([^)]+)\)|!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
		const p2 = (m[1] || m[2] || '').trim();
		if (!p2 || /^https?:/.test(p2)) continue;
		const abs = path.isAbsolute(p2) ? p2 : path.join(mdDir, p2);
		if (fs.existsSync(abs) && fs.statSync(abs).isFile()) images.push(abs);
	}
	const imgs = images.slice(0, 9);
	const xText = title + '\n\n' + (bodyPlain.length > 2800 ? bodyPlain.slice(0, 2800) + '…（全文见公众号）' : bodyPlain);
	// NOTE: 图片必须挂到「每个平台自己的 spec」上——runJobs 取的是 job.pspec.images，
	// 只放顶层 spec.images 的话小红书/抖音会拿到 0 张图（图文发不出去）。
	return {
		title, digest, bodyPlain, images: imgs,
		perPlatform: {
			wechat: { title },
			xiaohongshu: { title: truncate(title, 20), body: bodyPlain, images: imgs },
			douyin: { title: truncate(title, 30), body: bodyPlain, images: imgs },
			x: { text: xText, images: imgs.slice(0, 1) },
		},
	};
}
