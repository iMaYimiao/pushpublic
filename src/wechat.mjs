/**
 * 微信公众平台 API 封装
 * 导出：getAccessToken(), uploadImage(), uploadImageGetMediaId(), createDraft()
 * 依赖：config.json 中 wechat.appid + wechat.secret
 * token 自动缓存到 .session/wechat_token.json，过期自动刷新
 *
 * ⚠ 已知问题：
 *   - draft/add 接口强制要求 thumb_media_id（封面），不传报 errcode 40007
 *   - 封面图片需 200×200 以上，否则报 errcode 53402（封面裁剪失败）
 *   - access_token 有效期 2h，代码自动刷新；--force-refresh 可强制重置
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {waitEnter, log, fillBestEffort, openBrowser} from './lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TOKEN_FILE = path.join(ROOT, '.session', 'wechat_token.json');

export function loadWechatConfig() {
	const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
	return cfg.wechat || {};
}

function saveToken(tokenData) {
	fs.mkdirSync(path.dirname(TOKEN_FILE), {recursive: true});
	fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokenData, null, 2));
}

function loadToken() {
	if (!fs.existsSync(TOKEN_FILE)) return null;
	try {
		const data = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
		if (data.access_token && data.expires_at && Date.now() < data.expires_at - 60000) {
			return data.access_token;
		}
	} catch { /* expired or corrupt */ }
	return null;
}

export async function getAccessToken() {
	const cached = loadToken();
	if (cached) return cached;

	const obsidianToken = loadObsidianToken();
	if (obsidianToken) {
		saveToken({
			access_token: obsidianToken,
			expires_at: Date.now() + 7200 * 1000,
		});
		return obsidianToken;
	}

	const cfg = loadWechatConfig();
	if (!cfg.appid || !cfg.secret) {
		throw new Error('WeChat config 中缺少 appid 或 secret，请在 config.json 中填写');
	}

	const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${cfg.appid}&secret=${cfg.secret}`;
	const res = await fetch(url);
	const data = await res.json();

	if (!data.access_token) {
		throw new Error(`获取 access_token 失败: ${JSON.stringify(data)}`);
	}

	saveToken({
		access_token: data.access_token,
		expires_at: Date.now() + (data.expires_in || 7200) * 1000,
	});

	return data.access_token;
}

function loadObsidianToken() {
	const obsidianDataPath = path.join(
		os.homedir(),
		'Library/Mobile Documents/iCloud~md~obsidian/Documents/公司 Mac 笔记/.obsidian/plugins/wechat-public-platform-plus/data.json'
	);
	if (!fs.existsSync(obsidianDataPath)) return null;
	try {
		const data = JSON.parse(fs.readFileSync(obsidianDataPath, 'utf8'));
		// isTokenValid 由插件自己管理；2 小时内认为可信（插件会主动续期）
		if (data.accessToken && data.isTokenValid && Date.now() - data.lastAccessKeyTime < 7200 * 1000) {
			return data.accessToken;
		}
	} catch { /* invalid or expired */ }
	return null;
}

export async function uploadImage(accessToken, imagePath) {
	const abs = path.isAbsolute(imagePath) ? imagePath : path.resolve(ROOT, imagePath);
	if (!fs.existsSync(abs)) {
		throw new Error(`图片文件不存在: ${abs}`);
	}

	const url = `https://api.weixin.qq.com/cgi-bin/media/uploadimg?access_token=${accessToken}`;
	const form = new FormData();
	form.append('media', new Blob([fs.readFileSync(abs)]), path.basename(abs));

	const res = await fetch(url, {
		method: 'POST',
		body: form,
	});
	const data = await res.json();

	if (data.errcode) {
		throw new Error(`上传图片失败: ${data.errmsg} (errcode: ${data.errcode})`);
	}

	return data.url;
}

export async function uploadImageGetMediaId(accessToken, imagePath) {
	const url = `https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=${accessToken}&type=image`;
	const abs = path.isAbsolute(imagePath) ? imagePath : path.resolve(ROOT, imagePath);
	if (!fs.existsSync(abs)) {
		throw new Error(`图片文件不存在: ${abs}`);
	}

	const form = new FormData();
	form.append('media', new Blob([fs.readFileSync(abs)]), path.basename(abs));

	const res = await fetch(url, {
		method: 'POST',
		body: form,
	});
	const data = await res.json();

	if (data.errcode) {
		throw new Error(`上传图片失败: ${data.errmsg} (errcode: ${data.errcode})`);
	}

	return data.media_id;
}

export async function createDraft(article) {
	const accessToken = await getAccessToken();
	const url = `https://api.weixin.qq.com/cgi-bin/draft/add?access_token=${accessToken}`;

	const payload = {
		articles: [
			{
				title: article.title || '',
				author: article.author || '',
				digest: article.digest || '',
				content: article.content || '',
				content_source_url: article.contentSourceUrl || '',
				need_open_comment: article.needOpenComment ?? 0,
				only_fans_can_comment: article.onlyFansCanComment ?? 0,
			},
		],
	};
	if (article.thumbMediaId) {
		payload.articles[0].thumb_media_id = article.thumbMediaId;
	}

	const res = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
		body: JSON.stringify(payload),
	});
	const data = await res.json();

	if (data.errcode) {
		throw new Error(`创建草稿失败: ${data.errmsg} (errcode: ${data.errcode})`);
	}

	return data;
}

/**
 * 创建「图片消息 / 贴图号」草稿（article_type: newspic）。
 * imageMediaIds：图片经 uploadImageGetMediaId 得到的 media_id 列表。建后需后台人工发布。
 */
export async function createImageDraft(article) {
	const accessToken = await getAccessToken();
	const url = `https://api.weixin.qq.com/cgi-bin/draft/add?access_token=${accessToken}`;
	const imageList = (article.imageMediaIds || []).map((id) => ({image_media_id: id}));
	const payload = {
		articles: [{
			article_type: 'newspic',
			title: article.title || '',
			content: article.content || '',
			image_info: {image_list: imageList},
			need_open_comment: article.needOpenComment ?? 0,
			only_fans_can_comment: article.onlyFansCanComment ?? 0,
		}],
	};
	const res = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json; charset=utf-8'}, body: JSON.stringify(payload)});
	const data = await res.json();
	if (data.errcode) throw new Error(`创建图片消息草稿失败: ${data.errmsg} (errcode: ${data.errcode})`);
	return data;
}

// ─── 浏览器自动化回退：打开公众号编辑器 → 填内容 → 保存草稿 ──
export async function publishArticleBrowser(article, mdDir) {
	const ctx = await openBrowser('main');   // 启动参数统一在 lib.mjs（含 viewport:null 的坑，别在这里另起一套）
	const page = ctx.pages()[0] || await ctx.newPage();

	log.info('打开公众号编辑器…');
	await page.goto('https://mp.weixin.qq.com/', {waitUntil: 'domcontentloaded'});
	await page.waitForTimeout(3000);

	// 检查是否已登录
	const currentUrl = page.url();
	if (currentUrl.includes('/login') || !currentUrl.includes('mp.weixin.qq.com')) {
		log.info('请在浏览器中登录公众号平台，登录后回终端按回车继续');
		await waitEnter('登录完成后按回车继续');
	}

	// 导航到图文消息编辑页
	const tokenMatch = currentUrl.match(/token=([a-f0-9]+)/);
	const token = tokenMatch ? tokenMatch[1] : '';
	const editUrl = `https://mp.weixin.qq.com/cgi-bin/appmsg?action=create&type=10&token=${token}&lang=zh_CN`;
	await page.goto(editUrl, {waitUntil: 'domcontentloaded'});
	await page.waitForTimeout(3000);

	// 填写标题
	if (article.title) {
		await fillBestEffort(page, ['#title', 'input[name="title"]', 'input[placeholder*="标题"]', '.editor_title input'], article.title, {label: '标题'});
	}

	// 切换到 HTML 模式并粘贴内容
	log.info('切换到 HTML 模式并粘贴内容…');
	const htmlTab = page.locator('.editor_tab_html, .tab-html, [data-tab="html"]').first();
	const htmlTabCount = await htmlTab.count();
	if (htmlTabCount > 0) {
		await htmlTab.click();
		await page.waitForTimeout(1000);
	}

	const contentArea = page.locator('#editor_area, .editor_area textarea, [contenteditable="true"]').first();
	const contentAreaCount = await contentArea.count();
	if (contentAreaCount > 0) {
		await contentArea.click();
		await page.keyboard.press('ControlOrMeta+a');
		await page.keyboard.press('Backspace');
		await page.keyboard.type(article.content, {delay: 2});
		log.ok('内容已粘贴');
	} else {
		log.warn('未找到编辑器区域，请手动粘贴内容');
	}

	// 上传封面图
	if (article.thumbMediaId && mdDir) {
		const bannerPath = article.bannerPath || '';
		if (bannerPath && fs.existsSync(path.isAbsolute(bannerPath) ? bannerPath : path.resolve(mdDir, bannerPath))) {
			log.info('上传封面图…');
			const coverInput = page.locator('input[type="file"][accept*="image"]').first();
			const coverCount = await coverInput.count();
			if (coverCount > 0) {
				const absBanner = path.isAbsolute(bannerPath) ? bannerPath : path.resolve(mdDir, bannerPath);
				await coverInput.setInputFiles(absBanner);
				await page.waitForTimeout(2000);
				log.ok('封面已上传');
			} else {
				log.warn('未找到封面上传入口，请手动设置');
			}
		}
	}

	// 保存草稿
	log.info('保存草稿…');
	const saveBtn = page.locator('.btn_save, .js_save_btn, [id*="save"]').first();
	const saveCount = await saveBtn.count();
	if (saveCount > 0) {
		await saveBtn.click();
		await page.waitForTimeout(2000);
		log.ok('草稿已保存');
	} else {
		log.warn('未找到保存按钮，请手动保存草稿');
	}

	console.log('\n\x1b[32m草稿已保存到公众号编辑器，请检查并发布。\x1b[0m\n');
	await waitEnter('按回车关闭浏览器');
	await ctx.close();
}