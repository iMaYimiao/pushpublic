/**
 * 账号身份只读探测（whoami）：某账号在某平台到底登没登录、昵称是谁。
 * 原则：①只读——导航+读接口/cookie，绝不点任何按钮；②不新登录态时用临时无头持久会话（复用 profile 目录），
 *       已在发布池里的账号则复用其 ctx（避免同一 userDataDir 双开锁冲突）。
 * 思路参考 MultiPost-Extension（Apache-2.0, (c) leaperone）src/sync/account/*。
 */
import {openBrowser} from './lib.mjs';
import {peekCtx} from './core.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withProbeCtx(accountKey, fn) {
	const pooled = peekCtx(accountKey);
	if (pooled) {
		const page = await pooled.newPage();
		try { return await fn(page, pooled); } finally { await page.close().catch(() => {}); }
	}
	// 临时无头会话（openBrowser 内部解析 profile 目录）；用完即关
	const ctx = await openBrowser(accountKey, {headless: true});
	try { return await fn(await ctx.newPage(), ctx); }
	finally { await ctx.close().catch(() => {}); }
}

const json = async (page, url, opts) => page.evaluate(async ({url, opts}) => {
	const r = await fetch(url, {credentials: 'include', ...opts});
	return await r.json();
}, {url, opts: opts || {}});

async function hasCookie(ctx, name, domainHint) {
	const cookies = await ctx.cookies();
	return cookies.some((c) => c.name === name && (!domainHint || c.domain.includes(domainHint)));
}

export const PROBERS = {
	// 抖音：官方创作者接口（MultiPost 同款）
	douyin: async (page) => {
		await page.goto('https://creator.douyin.com/', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
		const d = await json(page, 'https://creator.douyin.com/web/api/media/user/info/').catch(() => null);
		const n = d?.user?.nickname;
		return n ? {status: 'logged', name: n, avatar: d.user.avatar_larger?.url_list?.[0]} : {status: 'out'};
	},
	// B站：nav 接口（isLogin 权威）
	bilibili: async (page) => {
		await page.goto('https://www.bilibili.com/', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
		const d = await json(page, 'https://api.bilibili.com/x/web-interface/nav').catch(() => null);
		return d?.data?.isLogin ? {status: 'logged', name: d.data.uname, mid: d.data.mid} : {status: 'out'};
	},
	// 小红书：explore 页 __INITIAL_STATE__ 里的昵称（不碰创作者后台 UI）
	xiaohongshu: async (page, ctx) => {
		if (!(await hasCookie(ctx, 'web_session', 'xiaohongshu'))) return {status: 'out'};
		await page.goto('https://www.xiaohongshu.com/explore', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
		await sleep(1500);
		const n = await page.evaluate(() => {
			const s = window.__INITIAL_STATE__;
			return s?.user?.userInfo?.nickname || s?.user?.loggedIn?.userInfo?.nickname || null;
		}).catch(() => null);
		return n ? {status: 'logged', name: n} : {status: 'unknown', msg: '有 cookie 但没读到昵称（页面改版？）'};
	},
	// 视频号：sessionid cookie + 页面是否被踢回登录
	shipinhao: async (page, ctx) => {
		if (!(await hasCookie(ctx, 'sessionid', 'weixin.qq.com'))) return {status: 'out'};
		await page.goto('https://channels.weixin.qq.com/platform', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
		await sleep(2000);
		if (page.url().includes('login')) return {status: 'out'};
		const n = await page.evaluate(() => document.querySelector('.home_header_user_name .name, .name, [class*="nickname"]')?.textContent?.trim() || null).catch(() => null);
		return {status: 'logged', name: n || '（已登录，昵称未读到）'};
	},
	// YouTube：无 cookie 捷径（LOGIN_INFO 是二进制 token）→ 从页面数据里读频道身份
	youtube: async (page, ctx) => {
		const cookies = await ctx.cookies('https://www.youtube.com');
		if (!cookies.some((c) => c.name === '__Secure-1PSID' || c.name === 'SID')) return {status: 'out'};
		let loaded = true;
		await page.goto('https://www.youtube.com/', {waitUntil: 'domcontentloaded', timeout: 20000}).catch(() => { loaded = false; });
		await sleep(1500);
		const html = await page.content().catch(() => '');
		if (!loaded || html.length < 5000) return {status: 'unknown', msg: 'youtube.com 不可达（本机需代理），cookie 存在但无法在线确认'};
		if (!/"signedIn":true/.test(html)) return {status: 'out', msg: '页面在线但判定未登录（cookie 可能已失效）'};
		const m = html.match(/"myChannelData":\{"channelId":"([^"]+)","title":"([^"]+)"/);
		return {status: 'logged', name: m ? m[2] : '（已登录，昵称未读到）', channelId: m?.[1]};
	},
	// X：auth_token cookie 判登录；昵称尽力读
	x: async (page, ctx) => {
		if (!(await hasCookie(ctx, 'auth_token'))) return {status: 'out'};
		await page.goto('https://x.com/home', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
		await sleep(2500);
		const n = await page.evaluate(() => document.querySelector('[data-testid="AppTopBar"] [dir="ltr"]')?.textContent?.trim() || null).catch(() => null);
		return {status: 'logged', name: n || '（已登录）'};
	},
	// TikTok：session cookie
	tiktok: async (page, ctx) => {
		if (!(await hasCookie(ctx, 'sessionid', 'tiktok.com'))) return {status: 'out'};
		await page.goto('https://www.tiktok.com/tiktokstudio', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
		if (page.url().includes('login')) return {status: 'out'};
		return {status: 'logged', name: '（已登录）'};
	},
	// Instagram：sessionid cookie
	instagram: async (page, ctx) => {
		if (!(await hasCookie(ctx, 'sessionid', 'instagram'))) return {status: 'out'};
		return {status: 'logged', name: '（已登录）'};
	},
};

export async function whoami(accountKey, platform) {
	const prober = PROBERS[platform];
	if (!prober) return {status: 'unknown', msg: '无该平台探测规则'};
	return withProbeCtx(accountKey, (page, ctx) => prober(page, ctx));
}
