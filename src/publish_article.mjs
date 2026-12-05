/**
 * 发布文章到公众号草稿箱。
 *
 * 流程：read markdown → parse frontmatter → sanitize → markdown→HTML →
 *       上传正文图片 → 上传封面（thumb_media_id 必填）→ createDraft()
 *
 * ⚠ thumb_media_id 强制要求：微信 draft/add 接口自 2024-2025 年起必须传封面。
 *   无封面时自动 fallback 到 assets/default_cover.png，否则 API 报 errcode 40007。
 */
import path from 'node:path';
import fs from 'node:fs';
import {loadConfig, log, parseFrontmatter, markdownToHtml, extractImageRefs, replaceImageSrcs, extractFirstHeading, stripWikilinks, sanitizeMarkdown, extractDigestFromBody, checkMarkdownLeak, wechatCompatibleHtml, ROOT} from './lib.mjs';
import {getAccessToken, uploadImageGetMediaId, uploadImage, createDraft, publishArticleBrowser} from './wechat.mjs';

const args = process.argv.slice(2);
const getFlag = (name) => {
	const hit = args.find((a) => a.startsWith(`--${name}=`));
	if (hit) return hit.split('=').slice(1).join('=');
	const i = args.indexOf(`--${name}`);
	if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
	return null;
};
const positional = args.filter((a) => !a.startsWith('--'));
const inputPath = positional[0];
const dryRun = args.includes('--dry-run');
const forceRefresh = args.includes('--force-refresh');
const TOKEN_FILE = path.join(process.cwd(), '.session', 'wechat_token.json');

// --force-refresh：清除缓存的 token，强制重新获取
if (forceRefresh && fs.existsSync(TOKEN_FILE)) {
	fs.unlinkSync(TOKEN_FILE);
	console.log('[push] 已清除缓存的微信 token');
}

if (!inputPath) {
	console.error('用法: npm run publish-article -- <markdown文件路径> [--title "标题"] [--desc "摘要"] [--cover /path/to/cover.png] [--dry-run] [--force-refresh]');
	process.exit(1);
}

const abs = path.isAbsolute(inputPath) ? inputPath : path.resolve(process.cwd(), inputPath);
if (!fs.existsSync(abs)) {
	console.error(`找不到文件：${abs}`);
	process.exit(1);
}

const mdDir = path.dirname(abs);
const vaultRoot = path.resolve(mdDir, '..');
const raw = fs.readFileSync(abs, 'utf8');
const {frontmatter, body: rawBody} = parseFrontmatter(raw);
const body = sanitizeMarkdown(stripWikilinks(rawBody));
const cfg = loadConfig();

const title = getFlag('title') || frontmatter.title || extractFirstHeading(body) || '';
const desc = getFlag('desc') || frontmatter.digest || frontmatter.description || extractDigestFromBody(body) || '';
const author = frontmatter.author || cfg.wechat?.accountName || '';
const coverFlag = getFlag('cover');
const bannerPath = coverFlag || frontmatter.banner_path || frontmatter.cover || frontmatter.thumbnail || '';

async function main() {
	if (dryRun) {
		console.log('\n\x1b[33m--- DRY RUN 模式（不会调用任何 API）---\x1b[0m');
		console.log(`文章文件：${abs}`);
		console.log(`标题：${title || '(未设置)'}`);
		console.log(`摘要：${desc || '(未设置)'}`);
		console.log(`作者：${author || '(未设置)'}`);
		console.log(`封面：${bannerPath || '(未设置)'}`);
		const imageRefs = extractImageRefs(body);
		console.log(`内联图片：${imageRefs.length} 张`);
		imageRefs.forEach((ref) => console.log(`  - ${ref.src}`));
		const bodyWithRemoteImages = replaceImageSrcs(body, {});
		const html = markdownToHtml(bodyWithRemoteImages, {highlight: true});
		const wechatHtml = wechatCompatibleHtml(html);
		console.log(`HTML 长度：${html.length} 字符（微信兼容处理后：${wechatHtml.length} 字符）`);
		const leaks = checkMarkdownLeak(html);
		if (leaks.length) {
			console.log('\n\x1b[33m⚠ 检测到以下 Markdown 渲染问题：\x1b[0m');
			leaks.forEach(w => console.log(`  \x1b[33m⚠ ${w}\x1b[0m`));
		}
		console.log('\n\x1b[33m--- 以上为 dry-run 预览，实际运行请去掉 --dry-run ---\x1b[0m\n');
		return;
	}

	const wechatCfg = cfg.wechat || {};
	if (!wechatCfg.enabled) {
		console.error('WeChat 发布未启用，请在 config.json 中设置 wechat.enabled = true 并填写 appid/secret');
		process.exit(1);
	}

	if (!wechatCfg.appid || !wechatCfg.secret) {
		console.error('WeChat config 中缺少 appid 或 secret，请在 config.json 中填写');
		process.exit(1);
	}

	console.log(`\n\x1b[36m文章：\x1b[0m ${abs}`);
	console.log(`\x1b[36m标题：\x1b[0m ${title || '(未设置)'}`);
	console.log(`\x1b[36m摘要：\x1b[0m ${desc || '(未设置)'}`);
	console.log(`\x1b[36m作者：\x1b[0m ${author || '(未设置)'}`);
	console.log('\n正在处理图片并创建草稿…\n');

	const accessToken = await getAccessToken();

	const imageRefs = extractImageRefs(body);
	const urlMap = {};

	for (const ref of imageRefs) {
		const src = ref.src;
		if (src.startsWith('http')) {
			urlMap[src] = src;
			continue;
		}
		const absImg = path.isAbsolute(src) ? src : path.resolve(mdDir, src);
		try {
			const imgUrl = await uploadImage(accessToken, absImg);
			urlMap[src] = imgUrl;
			log.ok(`图片已上传：${src}`);
		} catch (e) {
			log.warn(`图片上传失败 ${src}：${e.message}`);
		}
	}

	const bodyWithRemoteImages = replaceImageSrcs(body, urlMap);
	const finalHtml = markdownToHtml(bodyWithRemoteImages, {highlight: true});

	const leaks = checkMarkdownLeak(finalHtml);
	if (leaks.length) {
		console.log('\n\x1b[33m⚠ 检测到以下 Markdown 渲染问题：\x1b[0m');
		leaks.forEach(w => console.log(`  \x1b[33m⚠ ${w}\x1b[0m`));
	}

		// 上传封面（微信 draft/add 强制要求 thumb_media_id）
	// 封面优先级：--cover 参数 > 文章 frontmatter > config defaultCover > assets/default_cover.png
	let thumbMediaId = '';
	const systemDefaultCover = path.join(ROOT, 'assets', 'default_cover.png');

	// 确定封面路径
	let coverPath = '';

	if (coverFlag) {
		// --cover 参数：相对 cwd 或绝对路径
		coverPath = path.isAbsolute(coverFlag) ? coverFlag : path.resolve(process.cwd(), coverFlag);
	} else if (bannerPath) {
		// frontmatter：相对 vaultRoot
		coverPath = path.isAbsolute(bannerPath) ? bannerPath : path.resolve(vaultRoot, bannerPath);
	} else if (cfg.wechat?.defaultCover) {
		// config defaultCover：相对 vaultRoot（通常是 Obsidian 附件路径）
		coverPath = path.isAbsolute(cfg.wechat.defaultCover) ? cfg.wechat.defaultCover : path.resolve(vaultRoot, cfg.wechat.defaultCover);
	}

	if (!coverPath || !fs.existsSync(coverPath)) {
		if (fs.existsSync(systemDefaultCover)) {
			coverPath = systemDefaultCover;
		} else {
			coverPath = '';
		}
	}

	if (coverPath) {
		try {
			thumbMediaId = await uploadImageGetMediaId(accessToken, coverPath);
			const coverLabel = coverFlag || bannerPath || cfg.wechat?.defaultCover || '';
			log.ok(`封面已上传：${path.basename(coverPath)}`);
		} catch (e) {
			log.warn(`封面上传失败：${e.message}`);
		}
	}

	if (!thumbMediaId) {
		throw new Error('缺少封面图片（thumb_media_id），微信 draft/add 接口强制要求封面。请设置 --cover 参数或在 frontmatter 中配置 banner_path');
	}

	const article = {
		title,
		author,
		digest: desc,
		content: wechatCompatibleHtml(finalHtml),
		contentSourceUrl: frontmatter.content_source_url || frontmatter.source_url || '',
		thumbMediaId,
		needOpenComment: frontmatter.need_open_comment ?? 0,
		onlyFansCanComment: frontmatter.only_fans_can_comment ?? 0,
	};

	let result;
	try {
		result = await createDraft(article);
	} catch (e) {
		const errMsg = e.message || '';
		// API 不可用时（IP 白名单未生效 / appid 权限不足），回退到浏览器自动化
		// 与 obsidian 插件共用同一浏览器会话，无需额外配置
		log.warn(`API 方式不可用（${errMsg.split('\n')[0]}），切换浏览器方式…`);
		await publishArticleBrowser(article, mdDir);
		return;
	}

	log.ok(`草稿创建成功！media_id: ${result.media_id || '未知'}`);
	console.log(`\n\x1b[32m文章已推送到公众号草稿箱，请登录 mp.weixin.qq.com 检查并发布。\x1b[0m\n`);
}

main().catch((e) => {
	const msg = e.message || '';
	if (msg.includes('40164') || msg.includes('invalid ip') || msg.includes('not in whitelist')) {
		const ipMatch = msg.match(/invalid ip\s+(\S+)/);
		const ip = ipMatch ? ipMatch[1] : '(未识别)';
		console.error(`\n\x1b[31m发布失败：微信 API IP 白名单未生效。\x1b[0m`);
		console.error(`\x1b[33m微信 API 看到的请求 IP：\x1b[0m ${ip}`);
		console.error(`\x1b[33m请确认：\x1b[0m`);
		console.error(`  1. 登录 mp.weixin.qq.com → 设置 → 开发者中心 → 开发者 IP 白名单`);
		console.error(`  2. 把上面这个 IP（${ip}）加到白名单中`);
		console.error(`  3. 添加后等待 5-10 分钟生效`);
		console.error(`  4. 生效后重新运行此命令\x1b[0m\n`);
	} else if (msg.includes('获取 access_token 失败') || msg.includes('获取 token 失败')) {
		console.error(`\n\x1b[31m发布失败：获取微信 access_token 失败。\x1b[0m`);
		console.error(`\x1b[33m可能原因：\x1b[0m`);
		console.error(`  1. ${msg.split('：').pop()?.trim() || 'API 返回异常'}`);
		console.error(`  2. config.json 中的 appid / secret 是否正确`);
		console.error(`  3. 试试 npm run publish-article -- <路径> --force-refresh 强制刷新 token\x1b[0m\n`);
	} else {
		console.error(`\n\x1b[31m发布失败：${msg}\x1b[0m`);
	}
	process.exit(1);
});