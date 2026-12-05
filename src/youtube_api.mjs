/**
 * YouTube Data API v3 — 视频草稿上传模块
 *
 * 使用 OAuth 2.0 (Desktop app 流程) 授权 + resumable upload 上传视频。
 * 上传完成后视频为 private（仅在 YouTube Studio 可见），相当于草稿。
 *
 * 首次使用：npm run youtube-login    （打开浏览器授权，获取 token）
 * 之后：    npm run publish-draft     （自动使用缓存的 token 上传）
 *
 * Token 缓存位置：.session/youtube_token.json
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {loadConfig, log, ROOT} from './lib.mjs';

const TOKEN_PATH = path.join(ROOT, '.session', 'youtube_token.json');
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube'];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_BASE = 'https://www.googleapis.com/upload/youtube/v3/videos';
const API_BASE = 'https://www.googleapis.com/youtube/v3/videos';

// ─── 工具函数 ──────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 网络瞬断重试：2026-12-05 发布现场第一次 YouTube 上传直接 `fetch failed`，
 * 老板点「继续发布」重试后同一文件秒过——属于 Node fetch 的瞬态网络错误，
 * 不该让整条发布退回人工。只重试网络层异常；HTTP 4xx/5xx 仍按原逻辑抛错。
 */
async function fetchWithRetry(url, opts = {}, { retries = 2, baseDelayMs = 1500, label = 'YouTube 请求' } = {}) {
	let lastErr;
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			return await fetch(url, opts);
		} catch (e) {
			lastErr = e;
			const msg = String(e && e.message || e);
			const retriable = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network/i.test(msg);
			if (!retriable || attempt === retries) throw e;
			log.warn(`${label}网络异常（${msg}），${Math.round(baseDelayMs / 1000)}s 后重试 ${attempt + 1}/${retries}`);
			await sleep(baseDelayMs * (attempt + 1));
		}
	}
	throw lastErr;
}

function getConfig() {
	const cfg = loadConfig();
	if (!cfg.youtube_api?.client_id || !cfg.youtube_api?.client_secret) {
		throw new Error('请在 config.json 中配置 youtube_api.client_id 和 youtube_api.client_secret');
	}
	if (cfg.youtube_api.client_id === 'your_google_oauth_client_id') {
		throw new Error('config.json 中的 youtube_api.client_id 仍是默认值，请替换为真实值');
	}
	return cfg.youtube_api;
}

function loadToken() {
	try { return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')); } catch { return null; }
}

function saveToken(token) {
	fs.mkdirSync(path.dirname(TOKEN_PATH), {recursive: true});
	fs.writeFileSync(TOKEN_PATH, JSON.stringify(token, null, 2));
}

// ─── OAuth 2.0 授权流程 ──────────────────────────────

/**
 * 交互式 OAuth 登录（Desktop app 流程）
 * 1. 打印授权 URL，打开浏览器
 * 2. 用户授权后粘贴 code
 * 3. 交换 code 为 access_token + refresh_token
 * 4. 保存到 .session/
 */
export async function login() {
	const {client_id, client_secret} = getConfig();

	// 本机回环（loopback）授权：Google 已废弃 oob，loopback 是当前标准方式，
	// 且对「已安装应用」类型的 OAuth client 自动允许，无需在 Console 注册回调地址。
	const server = http.createServer();
	const codePromise = new Promise((resolve, reject) => {
		server.on('request', (req, res) => {
			const u = new URL(req.url, 'http://127.0.0.1');
			const err = u.searchParams.get('error');
			const code = u.searchParams.get('code');
			if (err) {
				res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
				res.end('<h2>授权被拒绝（' + err + '），请关闭页面后重试。</h2>');
				reject(new Error('用户拒绝授权: ' + err));
				return;
			}
			if (code) {
				res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
				res.end('<h2>✅ 授权成功！可以关闭此页面了。</h2>');
				resolve(code);
				return;
			}
			res.writeHead(200);
			res.end('ok');
		});
	});

	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	const redirect_uri = `http://127.0.0.1:${port}`;

	const params = new URLSearchParams({
		client_id,
		redirect_uri,
		response_type: 'code',
		scope: SCOPES.join(' '),
		access_type: 'offline',  // 获取 refresh_token
		prompt: 'consent',       // 每次都显示授权页，确保拿到 refresh_token
	});
	const authUrl = `${AUTH_URL}?${params.toString()}`;

	console.log('\n\x1b[36m▸ YouTube 授权\x1b[0m');
	console.log('将在浏览器打开以下链接，用 Google 账号授权（无需手动复制粘贴）：');
	console.log(`\n  \x1b[34m${authUrl}\x1b[0m\n`);

	// 尝试自动打开浏览器
	try {
		const {execSync} = await import('node:child_process');
		execSync(`open "${authUrl}"`);
		console.log('（已尝试自动打开浏览器）\n');
	} catch { /* 用户手动打开也行 */ }

	let code;
	try {
		code = await codePromise;
	} finally {
		server.close();
	}

	if (!code) {
		throw new Error('未获取到授权码');
	}

	// 交换 code 为 token
	const resp = await fetch(TOKEN_URL, {
		method: 'POST',
		headers: {'Content-Type': 'application/x-www-form-urlencoded'},
		body: new URLSearchParams({
			code,
			client_id,
			client_secret,
			redirect_uri,
			grant_type: 'authorization_code',
		}),
	});

	const token = await resp.json();
	if (!resp.ok) {
		throw new Error(`OAuth 授权失败：${token.error_description || token.error || resp.status}`);
	}

	token.expires_at = Date.now() + (token.expires_in || 3600) * 1000;
	saveToken(token);
	log.ok('YouTube OAuth token 已保存到 .session/youtube_token.json');
	return token;
}

/**
 * 获取有效的 access_token（自动刷新）
 */
async function getAccessToken() {
	let token = loadToken();
	if (!token) {
		throw new Error('未找到 YouTube token，请先运行 npm run youtube-login');
	}

	// 检查是否过期（提前 5 分钟刷新）
	if (token.expires_at && Date.now() > token.expires_at - 300000) {
		if (!token.refresh_token) {
			throw new Error('access_token 已过期且没有 refresh_token，请重新运行 npm run youtube-login（确保授权时包含 offline 权限）');
		}

		const {client_id, client_secret} = getConfig();
		const resp = await fetchWithRetry(TOKEN_URL, {
			method: 'POST',
			headers: {'Content-Type': 'application/x-www-form-urlencoded'},
			body: new URLSearchParams({
				refresh_token: token.refresh_token,
				client_id,
				client_secret,
				grant_type: 'refresh_token',
			}),
		}, {label: 'YouTube token 刷新'});

		const newToken = await resp.json();
		if (!resp.ok) {
			throw new Error(`Token 刷新失败：${newToken.error_description || newToken.error || resp.status}`);
		}

		// 保留旧的 refresh_token（刷新响应可能不返回 refresh_token）
		token.access_token = newToken.access_token;
		token.expires_at = Date.now() + (newToken.expires_in || 3600) * 1000;
		if (newToken.refresh_token) token.refresh_token = newToken.refresh_token;
		saveToken(token);
	}

	return token.access_token;
}

// ─── 视频上传（resumable upload）────────────────────────

/**
 * 上传视频到 YouTube（private 可见性 = 草稿）
 *
 * @param {string} videoPath - 视频文件路径
 * @param {object} meta - 元数据
 * @param {string} meta.title - 标题
 * @param {string} meta.description - 简介
 * @param {string[]} meta.tags - 标签
 * @param {string} [meta.privacyStatus='private'] - 可见性（private=草稿）
 * @returns {Promise<{id: string}>} 返回视频 ID
 */
export async function uploadVideo(videoPath, {title, description, tags = [], privacyStatus = 'private', publishAt = null, categoryId = '22', madeForKids = false, defaultLanguage = ''} = {}) {
	const accessToken = await getAccessToken();
	const fileSize = fs.statSync(videoPath).size;
	const fileName = path.basename(videoPath);

	log.info(`上传到 YouTube：${fileName}（${(fileSize / 1024 / 1024).toFixed(1)}MB）`);

	// Step 1: 发起 resumable upload session
	// 定时发布：YouTube Data API 用 status.publishAt（RFC3339）+ privacyStatus=private，
	// 到点由平台自动转为 public。要求频道已验证（手机号/身份证），否则 API 会拒绝。
	const status = {
		privacyStatus: publishAt ? 'private' : privacyStatus,   // publishAt 时必须 private
		selfDeclaredMadeForKids: !!madeForKids,
	};
	if (publishAt) {
		const dt = publishAt instanceof Date ? publishAt : new Date(publishAt);
		if (!Number.isFinite(dt.getTime())) throw new Error('YouTube publishAt 时间不合法：' + publishAt);
		if (dt.getTime() < Date.now() + 5 * 60 * 1000) throw new Error('YouTube 定时发布时间必须晚于当前至少 5 分钟');
		status.publishAt = dt.toISOString();
	}
	const snippet = {
		title: title || fileName,
		description: description || '',
		tags,
		categoryId: String(categoryId || '22'),
	};
	if (defaultLanguage) {
		snippet.defaultLanguage = defaultLanguage;
		snippet.defaultAudioLanguage = defaultLanguage;
	}
	const metadata = JSON.stringify({ snippet, status });

	const initResp = await fetchWithRetry(`${UPLOAD_BASE}?uploadType=resumable&part=snippet,status`, {
		method: 'POST',
		headers: {
			'Authorization': `Bearer ${accessToken}`,
			'Content-Type': 'application/json; charset=UTF-8',
			'X-Upload-Content-Type': 'video/mp4',
			'X-Upload-Content-Length': String(fileSize),
		},
		body: metadata,
	}, {label: 'YouTube 上传初始化'});

	if (!initResp.ok) {
		const err = await initResp.text().catch(() => '');
		throw new Error(`YouTube 上传初始化失败 (${initResp.status})：${err.slice(0, 500)}`);
	}

	const uploadUrl = initResp.headers.get('Location');
	if (!uploadUrl) {
		throw new Error('YouTube 未返回上传 URL（Location header 缺失）');
	}

	// Step 2: 上传视频文件（PUT 到 upload URL）
	const fd = fs.openSync(videoPath, 'r');
	const CHUNK_SIZE = 8 * 1024 * 1024; // 8MB chunks

	try {
		if (fileSize <= CHUNK_SIZE) {
			// 小文件：一次性上传
			const buf = fs.readFileSync(videoPath);
			const uploadResp = await fetch(uploadUrl, {
				method: 'PUT',
				headers: {
					'Content-Length': String(fileSize),
					'Content-Range': `bytes 0-${fileSize - 1}/${fileSize}`,
				},
				body: buf,
			});

			if (!uploadResp.ok) {
				const err = await uploadResp.text().catch(() => '');
				throw new Error(`YouTube 上传失败 (${uploadResp.status})：${err.slice(0, 500)}`);
			}

			const result = await uploadResp.json();
			log.ok(`YouTube 视频上传完成！ID: ${result.id}`);
			return {id: result.id};
		} else {
			// 大文件：分片上传
			let offset = 0;
			let lastResp = null;
			const buf = Buffer.alloc(CHUNK_SIZE);

			while (offset < fileSize) {
				const bytesRead = fs.readSync(fd, buf, 0, CHUNK_SIZE, offset);
				const chunk = bytesRead < CHUNK_SIZE ? buf.subarray(0, bytesRead) : buf;
				const isLast = offset + bytesRead >= fileSize;
				const contentRange = isLast
					? `bytes ${offset}-${offset + bytesRead - 1}/${fileSize}`
					: `bytes ${offset}-${offset + bytesRead - 1}/*`;

				log.info(`  上传进度：${(offset / fileSize * 100).toFixed(0)}%（${(offset / 1024 / 1024).toFixed(0)}MB / ${(fileSize / 1024 / 1024).toFixed(0)}MB）`);

				const chunkResp = await fetch(uploadUrl, {
					method: 'PUT',
					headers: {
						'Content-Length': String(bytesRead),
						'Content-Range': contentRange,
					},
					body: chunk,
				});

				if (chunkResp.status === 308) {
					// 308 Resume Incomplete — 继续上传
					lastResp = chunkResp;
				} else if (chunkResp.ok) {
					lastResp = chunkResp;
					break; // 全部完成
				} else {
					const err = await chunkResp.text().catch(() => '');
					throw new Error(`YouTube 分片上传失败 (${chunkResp.status})：${err.slice(0, 500)}`);
				}

				offset += bytesRead;
			}

			if (!lastResp || !lastResp.ok) {
				throw new Error('YouTube 分片上传未完成');
			}

			const result = await lastResp.json();
			log.ok(`YouTube 视频上传完成！ID: ${result.id}`);
			return {id: result.id};
		}
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * 立即公开发布：privacyStatus=public，并清空 publishAt
 */
export async function publishNow(videoId) {
	if (!videoId) throw new Error('publishNow 缺少 videoId');
	const accessToken = await getAccessToken();
	const resp = await fetch(`${API_BASE}?part=status`, {
		method: 'PUT',
		headers: {
			'Authorization': `Bearer ${accessToken}`,
			'Content-Type': 'application/json; charset=UTF-8',
		},
		body: JSON.stringify({
			id: videoId,
			status: { privacyStatus: 'public', selfDeclaredMadeForKids: false, publishAt: null },
		}),
	});
	if (!resp.ok) {
		const err = await resp.text().catch(() => '');
		throw new Error(`立即发布失败 (${resp.status})：${err.slice(0, 400)}`);
	}
	log.ok('YouTube 视频已设为立即公开：' + videoId);
	return resp.json().catch(() => ({}));
}

/**
 * 读取视频信息（snippet/status），用于核对定时与字段
 */
export async function getVideo(videoId) {
	const accessToken = await getAccessToken();
	const u = new URL(API_BASE);
	u.searchParams.set('part', 'snippet,status');
	u.searchParams.set('id', videoId);
	const resp = await fetch(u, { headers: { 'Authorization': `Bearer ${accessToken}` } });
	if (!resp.ok) {
		const err = await resp.text().catch(() => '');
		throw new Error(`读取视频失败 (${resp.status})：${err.slice(0, 300)}`);
	}
	const j = await resp.json();
	return (j.items || [])[0] || null;
}

/**
 * 搜索我自己的视频（用于找旧稿/测试稿）
 */
export async function searchMyVideos(query = '', maxResults = 10) {
	const accessToken = await getAccessToken();
	const u = new URL('https://www.googleapis.com/youtube/v3/search');
	u.searchParams.set('part', 'snippet');
	u.searchParams.set('forMine', 'true');
	u.searchParams.set('type', 'video');
	u.searchParams.set('maxResults', String(maxResults));
	if (query) u.searchParams.set('q', query);
	const resp = await fetch(u, { headers: { 'Authorization': `Bearer ${accessToken}` } });
	if (!resp.ok) {
		const err = await resp.text().catch(() => '');
		throw new Error(`搜索视频失败 (${resp.status})：${err.slice(0, 300)}`);
	}
	const j = await resp.json();
	return (j.items || []).map((i) => ({ id: i.id && i.id.videoId, title: i.snippet && i.snippet.title, publishedAt: i.snippet && i.snippet.publishedAt }));
}

/**
 * 删除视频（用于清理测试稿/旧私享稿）
 * @param {string} videoId
 */
export async function deleteVideo(videoId) {
	if (!videoId) throw new Error('deleteVideo 缺少 videoId');
	const accessToken = await getAccessToken();
	const resp = await fetch(`${API_BASE}?id=${encodeURIComponent(videoId)}`, {
		method: 'DELETE',
		headers: { 'Authorization': `Bearer ${accessToken}` },
	});
	if (!resp.ok) {
		const err = await resp.text().catch(() => '');
		throw new Error(`删除视频失败 (${resp.status})：${err.slice(0, 300)}`);
	}
	log.ok('YouTube 视频已删除：' + videoId);
	return true;
}

/**
 * 设置自定义缩略图（频道需已验证；scope youtube.upload 即可）
 * @param {string} videoId
 * @param {string} imagePath - jpg/png
 */
export async function setThumbnail(videoId, imagePath) {
	if (!videoId || !imagePath || !fs.existsSync(imagePath)) {
		throw new Error('setThumbnail 缺少 videoId 或图片文件不存在');
	}
	const accessToken = await getAccessToken();
	const buf = fs.readFileSync(imagePath);
	const ext = path.extname(imagePath).toLowerCase();
	const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
	const resp = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`, {
		method: 'POST',
		headers: {
			'Authorization': `Bearer ${accessToken}`,
			'Content-Type': mime,
			'Content-Length': String(buf.length),
		},
		body: buf,
	});
	if (!resp.ok) {
		const err = await resp.text().catch(() => '');
		throw new Error(`设置缩略图失败 (${resp.status})：${err.slice(0, 400)}`);
	}
	log.ok('YouTube 自定义缩略图已设置');
	return resp.json().catch(() => ({}));
}

/**
 * 更新视频可见性（设为 private = 草稿）
 */
export async function setVideoPrivacy(videoId, privacy = 'private') {
	const accessToken = await getAccessToken();

	const resp = await fetch(`${API_BASE}?part=status`, {
		method: 'PUT',
		headers: {
			'Authorization': `Bearer ${accessToken}`,
			'Content-Type': 'application/json; charset=UTF-8',
		},
		body: JSON.stringify({
			id: videoId,
			status: { privacyStatus: privacy },
		}),
	});

	if (!resp.ok) {
		const err = await resp.text().catch(() => '');
		throw new Error(`设置可见性失败 (${resp.status})：${err.slice(0, 500)}`);
	}

	log.ok(`视频 ${videoId} 可见性已设为 ${privacy}`);
	return resp.json();
}

// ─── CLI 入口 ──────────────────────────────────────────

// 当直接运行时（node src/youtube_api.mjs --auth），执行登录流程
const isMain = process.argv[1] && (
	process.argv[1].endsWith('youtube_api.mjs') ||
	process.argv[1].endsWith('youtube_api')
);
if (isMain && process.argv.includes('--auth')) {
	login().catch((e) => {
		console.error(`\n\x1b[31m错误：${e.message}\x1b[0m`);
		process.exit(1);
	});
}
