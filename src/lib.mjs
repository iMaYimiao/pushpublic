/**
 * 共享库：Playwright 持久浏览器、剪贴板、CSS 样式合并、Markdown→HTML 流水线
 *
 * 核心导出：
 *   浏览器相关 — copyToClipboard, waitEnter, log, fileExists, ROOT
 *   Markdown 处理 — stripWikilinks, sanitizeMarkdown, markdownToHtml, extractDigestFromBody
 *   HTML 后处理 — checkMarkdownLeak, simpleHighlight, fixUnrenderedMarkup
 *   图片处理 — extractImageRefs, replaceImageSrcs
 *   公众号 — loadConfig, parseFrontmatter, extractFirstHeading
 */
import {chromium} from 'playwright';
import {spawnSync} from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {marked} from 'marked';
import juice from 'juice';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig() {
	const f = path.join(ROOT, 'config.json');
	if (!fs.existsSync(f)) {
		throw new Error('找不到 config.json —— 把同目录的 config.example.json 复制一份、改名为 config.json，填上你自己的凭据即可。');
	}
	try {
		const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
		// config.json 惯例是用 `_说明` / `_manageUrl说明` 这类下划线开头的键写注释。
		// 这些是**元数据不是平台**，必须在这里统一剔掉——否则 Object.entries(cfg.platforms)
		// 会把它们当成平台：控制台里凭空多出一行「_manageUrl说明」的禁用平台
		// （2026-09-13 踩到，UI 回归脚本抓出来的）。在 loadConfig 里剥一次，所有调用方都干净。
		// config.local.json 深合并（凭据只进 local，local 覆盖 config.json）。
		// 2026-11-24 补：此前这里只读 config.json，导致 AGENTS.md 承诺的
		// 「凭据迁到 config.local.json」实际不生效——YouTube API 草稿报
		// 「请配置 youtube_api.client_id」而失败。
		const local = path.join(ROOT, 'config.local.json');
		if (fs.existsSync(local)) {
			const merge = (base, extra) => {
				for (const [k, v] of Object.entries(extra)) {
					if (v && typeof v === 'object' && !Array.isArray(v)
						&& base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) merge(base[k], v);
					else base[k] = v;
				}
				return base;
			};
			merge(cfg, JSON.parse(fs.readFileSync(local, 'utf8')));
		}
		if (cfg.platforms && typeof cfg.platforms === 'object') {
			for (const k of Object.keys(cfg.platforms)) if (k.startsWith('_')) delete cfg.platforms[k];
		}
		return cfg;
	} catch (e) {
		throw new Error(`config.json 不是合法 JSON（多半是少了个逗号或引号）：${e.message}`);
	}
}

// ─── 持久化浏览器（登录态保存在 .session，登录一次长期有效）──
// 多账号：accountKey='main' 使用现有 .session/ 根目录（老登录态零迁移）；
//         其他账号使用 .session/accounts/<key>/ 独立 profile，互不串号。
export function profileDirFor(accountKey = 'main') {
	const cfg = loadConfig();
	const base = path.join(ROOT, cfg.profileDir || '.session');
	return accountKey === 'main' ? base : path.join(base, 'accounts', accountKey);
}

// ─── 清掉 profile 里残留的「站点级缩放」──
//
// 2026-09-24 用户报「你打开的浏览器和我正常打开的后台不一样：YouTube 没有发布按钮、
// B站页面滑不动」。查 `.session/Default/Preferences` 发现 `partition.per_host_zoom_levels`
// 给四个平台站点各存了一个**缩小**级别（Chrome 用 log(zoom)/log(1.2) 存储）：
//     studio.youtube.com       75%      ← YouTube Studio 是 100vh 布局
//     member.bilibili.com      66.67%   ← B站投稿页，缩得最狠
//     creator.douyin.com       80%
//     channels.weixin.qq.com   80%
// 后果有两层，第二层才是「按钮不见了」的真凶：
//   ① 页面字号比用户自己的浏览器小一圈 → 一眼就觉得「不一样」；
//   ② 100vh 布局的 app 会按**错的视口高度**算尺寸：实测 YouTube Studio 的根节点只占
//      视口高度的 75%，下面 25% 是死白，而「下一步/发布」正落在底部 footer →
//      等于**按钮被渲染到了窗口外/空白区**，怎么滚都看不见。
// 这些值是早期「固定 viewport + deviceScaleFactor」强制视口时，Chromium 为适配设备缩放
// 写下的补偿值。现在改用 viewport:null 后不再产生，但旧值会一直留着 → 必须主动清。
// 只在**确实存在**时才写回文件；且 profile 被别的 Chrome 占用时跳过（别覆盖运行中的配置）。
function resetStaleZoom(userDataDir) {
	const f = path.join(userDataDir, 'Default', 'Preferences');
	try {
		if (fs.existsSync(path.join(userDataDir, 'SingletonLock'))) return null;   // 正被占用，不碰
		if (!fs.existsSync(f)) return null;
		const d = JSON.parse(fs.readFileSync(f, 'utf8'));
		const z = d?.partition?.per_host_zoom_levels;
		if (!z || !Object.keys(z).length) return null;
		// ⚠ 结构是**两层**的：per_host_zoom_levels = { <分区>: { <host>: {zoom_level, last_modified} } }
		//   默认分区在 Chrome 里就叫 `"x"`。所以不能只取一层 key —— 那会拿到 "x"，
		//   再读 .zoom_level 就是 undefined（第一版写成 `${host}(${NaN}%)`，实测打出来了）。
		const hosts = [];
		for (const bucket of Object.values(z)) {
			if (!bucket || typeof bucket !== 'object') continue;
			for (const [host, rec] of Object.entries(bucket)) {
				if (rec && typeof rec.zoom_level === 'number') hosts.push(`${host}(${(1.2 ** rec.zoom_level * 100).toFixed(0)}%)`);
			}
		}
		delete d.partition.per_host_zoom_levels;
		if (!Object.keys(d.partition).length) delete d.partition;
		fs.writeFileSync(f, JSON.stringify(d));
		return hosts;
	} catch {
		return null;   // 清理失败不阻塞启动（只是页面可能仍偏小）
	}
}
export {resetStaleZoom};   // 导出给 src/verify_viewport.mjs 做单元断言

// ⚠⚠ 绝对不要写死 `viewport: {width, height}` —— 2026-09-24 用户报「YouTube 没有发布按钮、
//   B站页面滑不动、和我自己打开的后台不一样」，两个根因之一就是这一行。
//
//   实测（1440×900 的屏幕，`src/verify_viewport.mjs`）：
//     固定 viewport 1440×900 + --start-maximized
//       → 布局视口 1440×900，**真实窗口只有 1200×762**，devicePixelRatio 被压成 **1**
//     改为 viewport:null + --start-maximized
//       → 窗口真的最大化 1440×807，布局视口跟随窗口内容区 1440×718，dpr 恢复 **2**
//
//   为什么这会导致「按钮消失 + 滑不动」：
//   Playwright 给固定 viewport 走的是 CDP `Emulation.setDeviceMetricsOverride`，
//   它把**布局视口**钉死在 1440×900，而窗口实际只有 1200×762 →
//     ① 右侧 ~240px、底部 ~180px 被窗口裁掉；
//     ② 页面自己认为「我 900 高、没有溢出」，于是**不产生滚动条**，被裁掉的部分永久不可达
//        （发布/投稿按钮恰好都在底部 footer，YouTube Studio 弹窗和 B站投稿页都是 100vh 布局）；
//     ③ dpr 被压成 1 → 在 Retina 屏上文字发虚，用户一眼就觉得「和我自己打开的不一样」。
//   → `viewport: null` = 不做 device metrics override，视口随真实窗口走，一切恢复正常。
export async function openBrowser(accountKey = 'main', {headless = false} = {}) {
	const userDataDir = profileDirFor(accountKey);
	fs.mkdirSync(userDataDir, {recursive: true});
	const cleared = resetStaleZoom(userDataDir);
	if (cleared?.length) log.warn(`已清除残留的站点缩放：${cleared.join('、')}（否则页面比正常浏览器小一圈、底部按钮会落到窗口外）`);
	const ctx = await chromium.launchPersistentContext(userDataDir, {
		channel: 'chrome',                     // 用本机 Google Chrome，避免 Playwright 自带 Chromium 未安装
		headless,                              // 有头：你能看到并点【发布】；whoami 探测用无头省资源
		viewport: null,                        // ← 见上方长注释：必须为 null，别再写死尺寸
		locale: 'zh-CN',                       // 与用户日常浏览器一致，避免站点弹英文界面
		timezoneId: 'Asia/Shanghai',
		acceptDownloads: true,
		// 去掉「Chrome 正受到自动测试软件的控制」那条提示栏：它会整体下移 ~30px 的布局，
		// 是「和我正常打开的页面不一样」的观感来源之一。
		ignoreDefaultArgs: ['--enable-automation'],
		args: [
			// 无头模式下没有「窗口」，--start-maximized 无意义 → 给个桌面尺寸，
			// 否则 headless 默认 800×600，whoami 探到的页面可能是窄屏布局。
			headless ? '--window-size=1440,900' : '--start-maximized',
			'--disable-blink-features=AutomationControlled',
			'--no-first-run',
			'--no-default-browser-check',
			'--hide-crash-restore-bubble',
		],
	});
	return ctx;
}

// ─── 把文本复制到 macOS 剪贴板（兜底：填不上就 Cmd+V）──
// ⚠ 为什么不用 pbcopy：在**非 GUI 会话**（守护进程、从脚本/后台启动的服务）里 pbcopy 会
//   **静默失败**——退出码 0，但剪贴板其实是空的。而代码只看退出码，于是日志照样打
//   「文案已复制到剪贴板」，用户去 Cmd+V 却发现什么都没有（2026-09-13 实测到）。
//   改走 AppleScript（能读到 GUI 的 pasteboard），并且**读回校验**之后才敢说成功。
export function copyToClipboard(text) {
	if (!text) return false;
	try {
		const tmp = path.join(os.tmpdir(), `pp-clip-${process.pid}.txt`);
		fs.writeFileSync(tmp, text, 'utf8');   // 走临时文件，避开引号/换行的转义地狱
		const r = spawnSync('osascript', ['-e', `set the clipboard to (read (POSIX file "${tmp}") as «class utf8»)`]);
		fs.rmSync(tmp, {force: true});
		if (r.status !== 0) throw new Error(String(r.stderr || '').trim() || 'osascript 失败');
		const back = spawnSync('osascript', ['-e', 'the clipboard as text']);
		if (back.status !== 0) return true;    // 读不回不代表没写成功（部分环境禁读），按成功算
		return String(back.stdout || '').trim().length > 0;
	} catch {
		try { return spawnSync('pbcopy', {input: text}).status === 0; } catch { return false; }
	}
}

// ─── 终端等你按回车 ─────────────────────────────────────
export function waitEnter(message) {
	return new Promise((resolve) => {
		const rl = readline.createInterface({input: process.stdin, output: process.stdout});
		rl.question(`\n${message}\n（检查无误后，回到这里按【回车】继续）> `, () => {
			rl.close();
			resolve();
		});
	});
}

// log 是适配器（platforms.mjs）**唯一**的输出通道。
// CLI 下直接打终端就够了；但控制台里必须**冒泡成任务事件**——否则适配器在底下喊
// 「文案没填上」，用户在网页上根本看不见，界面照样显示「已填单」，人就以为成功了。
// （2026-09-13：X 推文是空的，用户完全不知道填单那步失败了，就是这个盲区。）
let logSink = null;
export function setLogSink(fn) { logSink = fn; }
const sink = (level, m) => { try { logSink?.(level, m); } catch {} };

export const log = {
	step: (m) => { console.log(`\n\x1b[36m▸ ${m}\x1b[0m`); sink('step', m); },
	ok: (m) => { console.log(`  \x1b[32m✓ ${m}\x1b[0m`); sink('ok', m); },
	warn: (m) => { console.log(`  \x1b[33m⚠ ${m}\x1b[0m`); sink('warn', m); },
	info: (m) => { console.log(`  ${m}`); sink('info', m); },
};

// ─── 跨 frame 找元素 ──────────
// 为什么需要：B站用 micro-app、视频号用 wujie 这类微前端，表单**有时**会渲染进 iframe。
// `page.locator()` 只搜主 frame —— 表单在 iframe 里时所有选择器都「找不到」，
// 而且不报错，表现就是「填单静默失败」。
// 策略：先搜主 frame（快路径，99% 的情况），没命中再遍历其他 frame。
// 返回 Locator 或 null。
async function firstMatch(page, sel) {
	const main = page.mainFrame();
	const c = main.locator(sel).first();
	if (await c.count().catch(() => 0) && await c.isVisible().catch(() => false)) return c;
	let frames = [];
	try { frames = page.frames(); } catch { return null; }
	for (const f of frames) {
		if (f === main) continue;
		try {
			const cf = f.locator(sel).first();
			if (!(await cf.count().catch(() => 0))) continue;
			if (await cf.isVisible().catch(() => false)) return cf;
		} catch { /* frame 可能在遍历途中被销毁 */ }
	}
	return null;
}

// ─── 上传文件：找可用的 file input 并塞进去 ──────────
// prefer：优先试这些选择器。有些页面有多个 file input（头像 / 封面 / 正文附件），
// 盲目取 .first() 可能塞错框——X 的 composer 就是这种（见 platforms.mjs 的 x 适配器）。
// 元素级回读：这个 input 到底收没收到文件。
// `setInputFiles` **返回成功只代表文件对象交给了那个元素**，不代表页面接收了它——
// 塞到诱饵 input 上照样返回成功、页面纹丝不动（2026-09-24 B站 事故）。
// 读 `input.files.length` 是**元素级事实**，不依赖页面渲染快慢，也不受标签页前后台影响。
//
// ⚠ 但它**不是**「到底进没进」的判据（2026-10-08 更正，原注释在这里断言它是「唯一」的判据，
//   那个断言是错的）。它只在**一个方向**上有信息量：
//     · `files.length > 0` → 元素**确实**收到了文件（页面可能还没处理）；
//     · `files.length === 0` → **什么都说明不了** —— 页面读完就清空 input.value 是标准做法
//       （让同一个文件能再选一次），此时「接收了并清空」与「压根没接收」**完全不可区分**。
//   所以：`>0` 可以当成功信号用；`===0` **绝不能**当失败信号用（那是假阴性，会骗代码去做
//   多余的动作，比假阳性更坏）。「是否真被页面接收」只能靠**接收层判据**（页面的反应）。
async function readFilesCount(el, budgetMs = 2000) {
	const deadline = Date.now() + budgetMs;
	let n = 0;
	while (Date.now() < deadline) {
		n = await el.evaluate((e) => (e.files ? e.files.length : 0)).catch(() => 0);
		if (n) return n;
		await sleep(100);
	}
	return n;
}

export async function uploadFile(page, filePath, {timeout = 20000, prefer = [], strict = false} = {}) {
	// ⚠ 必须在**预算内轮询**等精确入口出现，不能「查一次没有就 continue」。
	//   平台全是 SPA，上传区是**异步挂载**的；查一次就放弃 = 「只要页面还没渲染完，就永远送不进去」。
	//   fillBestEffort 在 2026-09-13 修过**同一个坑**（那里的注释原文：「原来先 count()===0 就 continue，
	//   等于只要页面还没渲染完就永远填不上」），这里当时漏了 ——
	//   视频号 2026-09-24 16:16 起连续 13 次运行全部「上传失败 + 回读 files=0」，根因就是它。
	const deadline = Date.now() + timeout;
	let el = null, usedSel = null, lastErr = null;
	while (prefer.length && !el && Date.now() < deadline) {
		for (const sel of prefer) {
			const found = await firstAttached(page, sel);   // 不能要求可见：input 是 display:none
			if (!found) continue;
			try {
				await found.setInputFiles(filePath);
			} catch (e) {
				// 元素在「查到」和「塞入」之间被 SPA 重建 → 记下原因，下一轮重新查
				lastErr = e;
				continue;
			}
			// ⚠⚠ `files.length === 0` **不能**判失败 —— 2026-10-08 现场推翻了这个判据。
			//   视频号收到文件后**立刻把 input.value 清空**（`e.target.value=''`，让同一个文件
			//   能再选一次，是业界标准做法），于是回读**恒为 0**。
			//   现场证据（落盘 DOM + 截图，见 memory/2026-10-08.md §9）：页面上视频预览已经
			//   出来了（有缩略图、有「删除」按钮），而那个 input 的 `files` 就是 0 ——
			//   **页面明明接收了**。
			//   → 「接收了并清空」与「压根没接收」在 files.length 上**完全不可区分**：
			//     这个判据对这类页面**没有区分能力**，只会把每一次成功都报成失败（假阴性）。
			//   假阴性比假阳性更坏：代码会**接着去做多余的动作**。这里以前 throw → 调用方走
			//   「filechooser 兜底」→ **在上传进行中去点上传区** → 把正在正常上传的视频打断
			//   （用户看到的现象：视频和封面「全部上传失败」）。
			//   → 改成：如实记录回读值，**是否真被页面接收交给调用方的接收层判据**
			//     （见 platforms.mjs 视频号适配器的「等封面区出现」）。
			const n = await readFilesCount(found);
			el = found; usedSel = sel;
			if (n) log.info(`文件已送入（精确选择器 ${sel}，回读 files=${n}）`);
			else log.info(`文件已交给「${sel}」（回读 files=0 —— 页面读完即清空 input.value 属正常；是否真接收由接收层判据确认）`);
			break;
		}
		if (!el) await sleep(300);
	}
	if (el) return el;
	// prefer 命中过、但一直回读为 0 → 直接抛（宁可报错，也不要退到宽选择器塞错元素）
	if (lastErr) throw lastErr;
	// ⚠ prefer 全部未命中 = 目标区域**还没渲染出来**。这时绝不能退到 `.first()`：
	//   B站 上传页上有个 micro-app 外壳渲染的**同 accept 诱饵 input**，`.first()` 会命中它
	//   → setInputFiles 返回成功、页面纹丝不动 → 整条任务白跑（2026-09-24 事故根因之一）。
	//   传了 strict 的调用方要的是「宁可报错也不要塞错」，所以这里直接抛。
	if (strict) throw new Error(`页面上还没有精确的上传入口（prefer 全未命中，已等 ${Math.round(timeout / 1000)}s）：${prefer.join(' | ')}`);
	const all = page.locator('input[type="file"]');
	const input = all.first();
	await input.waitFor({state: 'attached', timeout});
	// 兜底路径有风险，必须说清楚用了兜底、页面上有几个候选。
	const n = await all.count().catch(() => 1);
	log.info(`文件已送入（兜底选择器 input[type=file] 的第 1 个；页面上共 ${n} 个候选）`);
	await input.setInputFiles(filePath);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 读字段当前文本；**读不到时返回 `null`，绝不返回空串** ──────────
// input/textarea 用 inputValue()，contenteditable 用 innerText()。
// 坑（2026-09-13 修）：原来一律 innerText()——`<input>` 的 innerText **恒为空字符串**，
// 于是每个 input 型字段都会被误判成「填了但页面里是空的」。
// ⚠ 2026-10-08 加 `timeout`：locator 不再命中时（元素被框架重建 / 选择器失配），
//   Playwright 会**静默等满默认的 30 秒**才抛错——白等半分钟，日志里还看不出来。
// ⚠⚠ 2026-10-09 修**我自己引入的回归**：加了 `timeout` 之后，读超时会走 `.catch(()=>'')`
//   返回**空串**，而 `clearField` 正是拿「读到的内容是不是空」判断「清空成没成功」——
//   于是**「读不到」被当成了「已经清空」**：清空没成功也报成功，接着把新文案**追加**到旧内容上。
//   （超时从 30 秒缩到 1.5 秒，等于把这条的触发概率放大了。）
//   → 「读不到」和「读到空」必须用**返回值**区分开：读不到 = `null`。
//     判「清空成功」只认**明确读到空**，`null` 一律算「没验成」。
// 导出给 src/verify_fill.mjs 直接断言这条区分（同 `resetStaleZoom` 的做法）。
export async function fieldText(el, timeout = 1500) {
	const editable = await el.getAttribute('contenteditable', {timeout}).catch(() => null);
	if (editable === 'true' || editable === '') {
		try { return String((await el.innerText({timeout})) || ''); } catch { return null; }
	}
	try { return String((await el.inputValue({timeout})) || ''); } catch { return null; }
}

// ─── 回读字段内容：**必须区分「读不到」和「读到空」** ──────────
//
// 起因（2026-10-08 真机，抖音）：**两次任务**都报
//   「简介：填了但页面里是空的（编辑器可能重建过）——请手动 Cmd+V」，
//   可落盘一看内容**完整无缺**（116/1000 字、正文一字不差、话题 span 都在）。
//   → **动作成功、告警是假的**。假告警比不告警更坏：用户白忙一场，还会学会忽略告警（§B）。
//
// 真因（真机证实，不是推断）：抖音简介候选的第 1 条是
//   `div[data-placeholder*="添加作品简介"]`，而**编辑器一有内容就把 data-placeholder 摘掉**
//   → 回读时那条选择器**不再命中** → `innerText()` 等满超时抛错 → 被 `.catch(()=>'')`
//   吞成空字符串 → 判成「空」。实测填入内容后：
//     `div[data-placeholder]` → 命中 **0** 个；`div.zone-container.editor-kit-container` → 命中 1 个。
//   （候选第 2 条本来就能读到，只是回读时没有再去试它。）
//
// 所以「读不到」绝不能当成「空」，它只是「这一次没读到」。做法：
//   ① 先用原 locator 读（快）；
//   ② 读不到 → **按候选列表重新找一个**再读（选择器失配就靠这条救回来）；
//   ③ 读到空 → **短轮询再看几眼**（富文本编辑器会重建 DOM，回读可能正好落在空档里）。
//   只有「元素确实在、且持续为空」才算真的没填上。
// 返回 `{text, why}`——`why` 用来让告警说清是**哪一种**（否则又变成「事后只能猜」）。
async function readFieldText(page, candidates, el, isEditable) {
	const read = async (l) => (isEditable
		? String((await l.innerText({timeout: 1500})) || '')
		: String((await l.inputValue({timeout: 1500})) || ''));
	let why = '元素在、但内容为空';
	for (let round = 0; round < 4; round++) {
		let txt = null;
		try { txt = await read(el); } catch { txt = null; }
		if (txt === null) {
			why = '读不到（元素已不在页面上 / 选择器不再命中）';
			for (const sel of candidates) {          // ② 换候选重找
				const again = await firstMatch(page, sel);
				if (!again) continue;
				try { txt = await read(again); why = `原元素读不到，改用候选「${sel}」才读到`; break; } catch {}
			}
		}
		if (txt !== null && txt.trim()) return {text: txt.trim(), why};
		if (round < 3) await sleep(400);             // ③ 短轮询：等编辑器重建完
	}
	return {text: '', why};
}

// ─── 比较文本前**必须先归一化**：去掉零宽字符与空白 ──────────
//
// 起因（2026-10-08 真机，抖音；紧跟在上面「读不到 vs 读到空」之后）：
//   修好回读之后，告警**换了张脸**又出现一次——
//     「简介」疑似没清干净：写入 116 字、回读 **128** 字
//   而**平台自己的计数器写着 `116 / 1000`**，和写入**一字不差**（落盘 DOM 的 state 里能看到）。
//   → 又是**假告警**，还是同一个病根：**判据没有区分能力**。
//
// 真因：抖音的富文本编辑器会把 `#话题` 变成话题芯片，并在芯片前后**插入 U+200B 零宽空格**
//   （落盘子树里量到：正文尾部 `全通了！\u200b \u200b \u200b #美股投资 \u200b #商业认知 ...`，
//   每个零宽空格各占一个 `<span>`）。这些字符肉眼不可见，却会被 `innerText()` 数进长度里。
//   另外 `\n\n` 这类空白在不同平台上也会被 `innerText` 归一化（1 个或 2 个不定）。
//
// 所以「写入 N 字、回读 M 字」这种**裸比长度**的写法不能用：M 比 N 大**不一定是残留**，
//   很可能只是编辑器插了不可见字符 / 空白表示法不同。必须先两边都归一化再比。
//   ⚠ 归一化**不会**放过真正的残留：残留（如文件名时间戳前缀 `1789279085519-...`）是实打实的
//     可见字符，归一化后依然比目标长，照样会被抓出来。
const INVISIBLE = /[\u200b-\u200f\u2028-\u202f\u2060\ufeff]/g;
// 导出给 src/verify_fill.mjs 直接断言——测试里**不许自己再抄一份**归一化逻辑，
// 否则 lib 改了口径、测试还照着旧口径判，就是「假绿」。
export function normTxt(s) {
	// 去掉零宽/方向控制/字节序标记等不可见字符，再把所有空白折叠掉
	return String(s || '').replace(INVISIBLE, '').replace(/\s+/g, '');
}

// 判「是不是**明确读到空**」——清空成功的唯一判据。
// `null`（读不到 / 没验成）**不算**空。抽成纯函数是为了能直接单测：
// 端到端很难稳定复现「fill 成功、但随后读不到」，而这个判断错了就是**假成功**。
// 导出给 src/verify_fill.mjs 断言。
export function isProvenEmpty(t) {
	return t !== null && !String(t).trim();
}

// ─── 清空字段：**填之前必须先清干净** ──────────
// 坑（2026-09-13 修）：原来只 `click + type`，那是**追加**不是替换。
// 各平台上传视频后会用文件名预填标题（YouTube / B站 的文件名还带上传时间戳，
// 如 `1757000000000-20260907-示例公司.mp4`），于是标题变成「一堆数字 + 我们的标题」。
// 用户反馈的「YouTube 标题前面加一堆数字」就是这个原因。
async function clearField(page, el) {
	// ① Playwright 原生 fill('')：对 input / textarea / [contenteditable] 都是「全选 + 覆盖」
	try {
		await el.fill('');
		// ⚠ 只有**明确读到空**才算清空成功；`null`（读不到）是「没验成」，**不能算成功**
		//   —— 否则「清空失败」会被判成成功，新文案追加到旧内容上（见 `fieldText` 上面的说明）。
		if (isProvenEmpty(await fieldText(el))) return true;
	} catch {}
	// ② 兜底：聚焦 → 全选 → 删除
	try {
		await el.click({timeout: 3000});
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
		await page.keyboard.press('Backspace');
		return isProvenEmpty(await fieldText(el));
	} catch { return false; }
}

// ─── 兜底填充：依次尝试多个候选选择器，填第一个能填的 ─────
// candidates: 选择器字符串数组。返回是否成功。
// waitMs: 等输入框出现的总预算——页面都是 SPA，控件异步渲染。
// clear: 填之前是否先清空（默认 true）。页面预填了文件名的平台必须清，否则标题会被污染。
export async function fillBestEffort(page, candidates, text, {label = '字段', waitMs = 15000, clear = true} = {}) {
	if (!text) { log.info(`「${label}」没有内容可填，跳过`); return true; }
	// 坑（2026-09-13 修）：原来先 `count()===0` 就 continue，等于「只要页面还没渲染完就永远填不上」；
	// 而且失败只 log.warn，界面照样报「已填单」。现在改成在预算内轮询等「任意一个候选」出现。
	const deadline = Date.now() + waitMs;
	let el = null, usedSel = null;
	while (!el && Date.now() < deadline) {
		for (const sel of candidates) {
			el = await firstMatch(page, sel);
			if (el) { usedSel = sel; break; }
		}
		if (!el) await sleep(350);
	}
	if (!el) {
		// 顺手把页面上的表单字段结构落盘——下次照它改选择器，不用再靠猜。
		await dumpFieldCandidates(page, `field-${label}`);
		log.warn(`「${label}」输入框等了 ${Math.round(waitMs / 1000)}s 仍没出现——文案已在剪贴板，请手动 Cmd+V`);
		return false;
	}
	try {
		await el.scrollIntoViewIfNeeded().catch(() => {});
		const editable = await el.getAttribute('contenteditable').catch(() => null);
		const isEditable = editable === 'true' || editable === '';
		const want = text.slice(0, 4000);

		if (clear) await clearField(page, el);

		// contenteditable 用 fill() 不可靠（React / Draft.js 不认），改点击 + 键入
		if (isEditable) {
			await el.click({timeout: 3000}).catch(() => {});
			await page.keyboard.type(want, {delay: 4});
		} else {
			await el.fill(want);
		}

		// 填完**必须回读校验**：Draft.js 这类编辑器在附加媒体后会重建，输入可能被吞掉。
		// 不校验就会「以为填上了」——X 空推文就是这么发生的。
		// ⚠ 2026-10-08：回读改用 `readFieldText` —— 它会区分「读不到」和「读到空」。
		//   旧写法直接 `fieldText(el)`，读不到就被 `.catch(()=>'')` 吞成空串 →
		//   抖音简介**两次**被误报成「填了但页面里是空的」，而真机落盘里内容完整无缺。
		const got = await readFieldText(page, candidates, el, isEditable);
		if (!got.text) {
			log.warn(`「${label}」没填上：${got.why}——请手动 Cmd+V`);
			return false;
		}
		// 没清干净的信号：回读比写入长出一截（典型：残留的文件名 / 时间戳前缀）。
		// ⚠ 2026-10-08：**先归一化再比长度**——抖音编辑器会给话题芯片插 U+200B 零宽空格，
		//   裸比长度会把 116 字读成 128 字，误报成「没清干净」（平台计数器当时写着 116/1000）。
		//   见 `normTxt` 上面那段。
		const nGot = normTxt(got.text), nWant = normTxt(want);
		if (nGot.length > nWant.length + 4) {
			log.warn(`「${label}」疑似没清干净：写入 ${nWant.length} 字、回读 ${nGot.length} 字（页面开头：${got.text.slice(0, 40)}）——请人工核对`);
			return false;
		}
		// 回读时换过候选 = 选中的那条选择器在填完之后失配了（抖音简介就是这种）。
		// 不是错误，但值得记一笔——下次有人改候选列表时能看出「哪条已经不可靠」。
		// 报**归一化后**的字数：它和平台计数器的口径一致（不可见字符不算），
		//   报原始长度会出现「页面写 128 字、平台显示 116/1000」这种自相矛盾的数字。
		log.ok(`已填「${label}」（${nGot.length} 字${got.why === '元素在、但内容为空' ? '' : '；' + got.why}）`);
		return true;
	} catch (e) {
		log.warn(`「${label}」填充出错：${e.message}——文案已在剪贴板，请手动 Cmd+V`);
		return false;
	}
}

// ─── 封面：把图片真正送进平台的封面上传入口 ──────────
// 2026-09-13 重写。旧的 tryCover 三宗罪（用户反馈「封面根本没上传上去，还得我自己重传」）：
//   ① 盲取 `input[accept*=image].last()`——抖音编辑页有 4 个隐藏 input（都在**没打开的弹窗**里），
//      setInputFiles 会「报成功」，但页面上的封面纹丝不动，全程不报错。
//   ② 不等弹窗渲染完就找 input。
//   ③ 收尾无条件按 Escape——把刚打开的弹窗又关掉了。
//
// ⚠ 2026-09-13 晚修正一个错误结论：当时以为「塞隐藏 input 无效」——**不是的**。
//   真相是**弹窗还没开就塞了**。抖音封面弹窗里 `input.semi-upload-hidden-input`
//   （accept=image/png,image/jpeg,…，祖先链含 div.selectArea）是**最好用的一条路**：
//   不依赖 filechooser 事件、不怕按钮被遮挡、不受 hover 影响。
//   所以现在的分工是：**调用方负责把弹窗点开，这里负责把文件塞进去**（preferInput）。
//
// 流程：
//   0) preferInput：直接塞弹窗里的隐藏 input（最可靠，调用方已把弹窗点开时用）
//   1) triggers 按顺序点，**每次点击都同时监听 filechooser 事件**：
//        · 命中 filechooser → 直接送文件
//        · 没命中 → 说明这一步只是「打开封面弹窗」，继续点下一个 trigger
//   2) triggers 全点完还没弹框 → 兜底找页面上的图片 input（少数平台就是隐藏 input 直传）
//   3) 最后点 confirms（「完成」「确定」…）收尾，**绝不按 Escape**
export async function uploadCover(page, {file, triggers = [], confirms = [], label = '封面', perTriggerMs = 5000, settleMs = 2500, preferInput = [], preferInputMs = 4000} = {}) {
	if (!file) { log.info(`${label}：没提供封面文件，跳过`); return false; }
	if (!fs.existsSync(file)) { log.warn(`${label}：文件不存在，跳过 ${file}`); return false; }
	let clickedAny = false;
	try {
		// 0) 直接塞弹窗内的隐藏 input（最可靠，调用方已把弹窗点开时用）
		//
		// ⚠ 这里也要**在预算内轮询**（2026-10-08 修）。弹窗是**异步渲染**的，
		//   「查一次没有就换下一条路」= 只要弹窗还没渲染完，这条**最可靠**的路就永远用不上
		//   —— 和 `fillBestEffort`（09-13）、`uploadFile`（10-08）是**同一个坑，本项目第三次**。
		//   实测依据：视频号上传页进入后 1.5 秒时整页是空壳、5 秒才渲染完（见 memory/2026-10-08.md §6.2）。
		if (preferInput.length) {
			const deadline = Date.now() + preferInputMs;
			let seen = false;
			while (!seen && Date.now() < deadline) {
				for (const sel of preferInput) {
					if (await firstAttached(page, sel)) { seen = true; break; }
				}
				if (!seen) await sleep(300);
			}
		}
		for (const sel of preferInput) {
			const el = await firstAttached(page, sel);   // 不能要求可见：input 是 display:none
			if (!el) continue;
			try {
				await el.setInputFiles(file, {timeout: 10000});
			} catch (e) {
				log.warn(`${label}：塞入 ${sel} 失败（${e.message}），继续试别的方式`);
				continue;
			}
			// ⚠ 回读（动作层）：元素**真的收到**文件了吗？
			//   以前这里塞完直接 log.ok 就返回。可 `setInputFiles` 只要元素还在就报成功——
			//   元素若已被 SPA 重建、或属于一个**没打开的弹窗**，文件其实落在空气里，
			//   日志却写着「已送入文件」，用户看到的是「封面没变」（§B 静默失败的标准形态）。
			// ⚠⚠ 但**不能**因此把 `files.length===0` 当失败（2026-10-08 现场推翻，理由见
			//   uploadFile 里的长注释）：页面读完文件就清空 input.value 是标准做法，回读恒为 0。
			//   以前这里据此 `continue` —— 等于**把最可靠的那条路自己否掉了**。
			//   现在如实记录回读值；「到底有没有落空」交给下面的接收层/人工核对。
			const n = await readFilesCount(el);
			await sleep(settleMs);
			const confirmed = await confirmCover(page, confirms);
			log.ok(`${label}：已送入文件（弹窗内隐藏 input，回读 files=${n}${n ? '' : '（页面读完即清空，属正常）'}）`);
			// ⚠ 2026-10-09：「文件送进去了」≠「封面生效了」。没点到「完成」时封面**不会生效**，
			//   旧代码在这里直接 return true、一句 warn 都没有 —— 用户看到的就是「封面还得我自己重传」。
			// ⚠ 判 `!== true`：`confirmCover` 失败时返回的是**原因字符串**（truthy），写 `!confirmed` 会当成功。
			if (confirmed !== true) log.warn(`${label}：文件已送入，但**没点到「完成/确认」**——封面不会生效，请手动点确认：${file}`
				+ `（文件走的是「弹窗内隐藏 input」这条路；原因：${confirmed}）`);
			return true;
		}
		for (const t of triggers) {
			const el = await firstVisibleInFrames(page, t);
			if (!el) continue;
			await el.scrollIntoViewIfNeeded().catch(() => {});
			// 监听必须先挂上再点，否则 filechooser 事件会漏
			const fcP = page.waitForEvent('filechooser', {timeout: perTriggerMs}).catch(() => null);
			await el.click({timeout: 5000}).catch(() => {});
			clickedAny = true;
			const fc = await fcP;
			if (fc) {
				await fc.setFiles(file);
				await sleep(settleMs);
				const confirmed = await confirmCover(page, confirms);
				log.ok(`${label}：已送入文件（系统文件框）`);
				if (confirmed !== true) log.warn(`${label}：文件已送入，但**没点到「完成/确认」**——封面不会生效，请手动点确认：${file}`
					+ `（文件走的是「系统文件框」这条路；原因：${confirmed}）`);
				return true;
			}
			await sleep(900);   // 没弹框 → 大概率是「打开封面弹窗」，给弹窗一点渲染时间再试下一个 trigger
		}
		if (clickedAny) {
			// 兜底：页面上的图片 input（少数平台就是隐藏 input 直传）。
			// 放在 triggers 之后是有意的：这个选择器太宽（抖音那 4 个 input 都能命中），
			// 盲取容易抓到「不在当前弹窗里」的那个，setInputFiles 报成功但封面没变。
			// 已知要用的平台请走 preferInput 精确指定，别指望这里。
			const imgInput = await lastMatchInFrames(page, 'input[type="file"][accept*="image"]');
			if (imgInput) {
				try {
					await imgInput.setInputFiles(file, {timeout: 10000});
				} catch (e) {
					log.warn(`${label}：兜底 input 塞入失败（${e.message}），请手动选择：${file}`);
					return false;
				}
				// ⚠ 兜底路径**更要**回读（2026-10-08 补）。上面这段注释自己就写着
				//   「setInputFiles 报成功但封面没变」——那正是 §B 静默失败的标准形态，
				//   可这里以前塞完直接 log.ok。不读就等于把「文件落在空气里」报成「已送入」。
				// ⚠⚠ 但同样**不能**因 `files.length===0` 就 return false
				//   （页面读完即清空 input.value，回读恒为 0，见 uploadFile 里的长注释）。
				//   所以：如实记下回读值 + 明确请人工核对，而不是谎报失败。
				const n = await readFilesCount(imgInput);
				await sleep(settleMs);
				const confirmed = await confirmCover(page, confirms);
				log.ok(`${label}：已送入文件（隐藏 input，兜底路径，回读 files=${n}${n ? '' : '（页面读完即清空，属正常）'}——请人工核对封面是否真的换了）`);
				// ⚠ 2026-10-14：**必须标出是哪条路径**。三条路径（preferInput / 系统文件框 / 兜底）
				//   原来的告警文案**一字不差**，线上排查时根本分不出走了哪条——
				//   而兜底路径的危害完全不同：它的选择器太宽（`input[accept*=image]`），
				//   弹窗没开时会抓到**页面上别的**图片输入框（真机：div.cropUploadWrapper 里那个），
				//   `setInputFiles` 照样**报成功** → 于是「文件已送入」是**假的**。
				if (confirmed !== true) log.warn(`${label}：文件已送入，但**没点到「完成/确认」**——封面不会生效，请手动点确认：${file}`
					+ `（⚠ 文件走的是**兜底** input——它可能是页面上**别的**图片输入框、不是弹窗里那个，请务必核对封面到底换没换；原因：${confirmed}）`);
				return true;
			}
		}
		await dumpFieldCandidates(page, label);
		log.warn(`${label}：没找到上传入口，请手动选择：${file}`);
		return false;
	} catch (e) {
		await dumpFieldCandidates(page, label);
		log.warn(`${label}：自动上传失败（${e.message}），请手动选择：${file}`);
		return false;
	}
}

// 跨 frame 找第一个**已挂载**的匹配元素（不管可见性）。
//
// 为什么不能要求可见：**file input 基本都是 display:none 的**——
// 要求可见会让「明明挂着 input」被判成「找不到」，然后悄悄退到更宽的兜底选择器上，
// 于是塞错了 input、封面没变、还不报错。（2026-09-13 回归测试逮到的真 bug：
// preferInput 明明配了 `div[class*=selectArea] input[type=file]`，日志却显示走了「兜底路径」。）
async function firstAttached(page, sel) {
	const pick = async (root) => {
		const c = root.locator(sel).first();
		return (await c.count().catch(() => 0)) ? c : null;
	};
	const a = await pick(page.mainFrame());
	if (a) return a;
	let frames = [];
	try { frames = page.frames(); } catch { return null; }
	for (const f of frames) {
		if (f === page.mainFrame()) continue;
		try { const b = await pick(f); if (b) return b; } catch {}
	}
	return null;
}

// 跨 frame 找第一个**可见**的匹配元素（微前端把弹窗渲染进 iframe 时也能找到）。
async function firstVisibleInFrames(page, sel) {
	const pick = async (root) => {
		const els = root.locator(sel);
		const n = await els.count().catch(() => 0);
		for (let i = 0; i < n; i++) {
			const c = els.nth(i);
			if (await c.isVisible().catch(() => false)) return c;
		}
		return null;
	};
	const main = page.mainFrame();
	const a = await pick(main);
	if (a) return a;
	let frames = [];
	try { frames = page.frames(); } catch { return null; }
	for (const f of frames) {
		if (f === main) continue;
		try { const b = await pick(f); if (b) return b; } catch {}
	}
	return null;
}

// 跨 frame 找**最后一个**匹配元素（用于「兜底 input」——取最后一个通常最贴近弹窗里的那个）
async function lastMatchInFrames(page, sel) {
	let out = null;
	const pick = async (root) => {
		const els = root.locator(sel);
		if (await els.count().catch(() => 0)) return els.last();
		return null;
	};
	out = await pick(page.mainFrame());
	let frames = [];
	try { frames = page.frames(); } catch { return out; }
	for (const f of frames) {
		if (f === page.mainFrame()) continue;
		try { const b = await pick(f); if (b) out = b; } catch {}
	}
	return out;
}

// 从 Playwright 的 click 超时消息里**挑出真正的原因行**。
// ⚠⚠ 2026-10-14 实测（探针跑了「disabled / 被遮挡 / 不可见 / 元素迟到」四种情况，结论和直觉相反）：
//   `String(e.message).split('\n')[0]` 只得到 `locator.click: Timeout 4000ms exceeded.` —— **零信息量**。
//   真原因全在**后面的行**里：
//     按钮 disabled → `element is not enabled`
//     被浮层遮挡   → `<div class="..."> intercepts pointer events`（连**遮挡者是谁**都写出来了）
//     不可见       → `element is not visible`
//   也就是说：「加了原因」≠「原因可读」——上一版就栽在这（告警末尾写「最后一条：locator.click: Timeout…」）。
//   → 必须**按信息量挑行**，不能取第一行。
//   顺带：`locator resolved to <button …>` 能确认**命中的是哪个元素**（选择器写宽时会命中错的那个），
//   放在兜底位（比「Timeout」强）。
// ⚠ 导出给 `platforms.mjs` 的 `clickFirstVisible` 用（同一条线上的第二、第三处）。
export function whyFromClickError(e) {
	// ⚠⚠ 2026-10-15 实测踩到：**必须先剥掉 ANSI 转义**。
	//   Playwright 的错误消息**每一行都包着 `\u001b[2m … \u001b[22m`（暗色）**，于是：
	//     `l.trim()` 去不掉行首（转义码**不是空白字符**）；
	//     `replace(/^[-•]\s*/, '')` 也匹配不到（行首是转义码，不是 `-`）。
	//   → 提取出来的是 `'\u001b[2m      - element is not enabled\u001b[22m'`，
	//     终端里显示成「      - element is not enabled」——**看着像没清理干净，其实是没清理到**。
	//   （这是同一个坑的第三次：修完要**看返回值本身**，不能只看「有原因」这个断言过没过。）
	const msg = String((e && e.message) || e).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
	const lines = msg.split('\n').map((l) => l.trim()).filter(Boolean);
	const pick = (re) => lines.find((l) => re.test(l));
	const hit = pick(/intercepts pointer events/)      // 最具体：还告诉你被谁挡住
		|| pick(/element is not enabled/)              // 按钮 disabled（多半是图还没传完）
		|| pick(/element is not visible/)
		|| pick(/element is not stable/)
		|| pick(/locator resolved to/)                 // 至少说清命中了哪个元素
		|| lines[0] || msg;
	// 去掉 Playwright 的行内装饰（`- ` 前缀、`5 × ` 重试计数），再限长
	return hit.replace(/^[-•]\s*/, '').replace(/^\d+\s*×\s*/, '').slice(0, 160);
}

// 点封面弹窗里的「完成 / 确定 / 保存」——只点**可见**的那个，点完等它关。
// ⚠ 不要在这里按 Escape：旧代码就是按了 Escape，把刚打开的封面弹窗又关掉了。
//
// `confirms` 的每一项可以是**纯文字**（"完成"），也可以是**CSS 选择器**——
// 判断规则很简单：**含空格或 `. # [ > :` 就当选择器**（"完成"这种纯中文文案不会有这些字符）。
// 为什么要留选择器这条路：视频号上传封面后会再弹一个「裁剪封面图」小弹窗，
// 里面是「取消/确定」；而**外层还有个大弹窗**，直接用文字找「确定」很容易点到外层那个。
// 传 `div.finder-common-dialog button:has-text("确定")` 就能把它限定在裁剪弹窗里。
//
// ⚠⚠ 2026-10-09 全仓审计修（与 `platforms.mjs` 的 `clickFirstVisible` **同族、同两行**）：
//   旧代码 `if (el) { await el.click({timeout: 4000}).catch(() => {}); await sleep(1500); return true; }`
//   —— **点击失败被吞掉、却返回 true**。
//   返回值以前在三个调用点**全被丢弃**，所以它没造成「跳过告警」；
//   但造成了**「没点到『完成』也无声无息」**：文件已送进 input、`log.ok('已送入文件')` 照打，
//   而封面**不会生效**（`完成` 没点到）—— 这正是用户最初投诉的「封面还得我自己重传」。
//   现在：① 点击失败不吞（换下一个候选试）；② 加**总预算**兜底；③ 全败 → `uploadCover` 据此 warn。
//   ④ `confirms` 为空 = 这一步本来就没有确认动作 → 返回 true（**别误报**成「没点到」）。
// ⚠⚠ 2026-10-14 再修一次（真机告警：抖音竖封面 3:4「文件已送入，但没点到『完成/确认』」）：
//   ① **返回值从 `boolean` 改成 `true` 或「失败原因字符串」**。
//      光一个 `false` 回答不了「是**没找到**按钮，还是找到了**点不进去**」——
//      2026-10-14 那次就卡在这一步：告警说不出原因，事后只能猜（而两条原因的修法完全不同）。
//      调用方把原因拼进 warn = **决定性事实**。
//      ⚠ 调用方必须判 `confirmed !== true`（**字符串是 truthy**，写成 `if (!confirmed)` 会把它当成功）。
//   ② **在预算内重试**（原来只扫一遍）。封面弹窗的「完成」常常**先是 disabled、等图传完才可点**，
//      而 Playwright 的 `click()` 会等元素 enabled → disabled 时等到 timeout 就抛错。
//      「只试一次就判失败」正好会在「图还没传完」这个窗口里踩空。→ 现在按预算循环重试。
async function confirmCover(page, confirms) {
	if (!confirms.length) return true;      // 没有确认步骤 = 无需确认
	const deadline = Date.now() + 12000;    // 总预算（铁律：超时不判死）
	const sels = confirms.map((c) => (/[\s.#\[>:"']/.test(String(c))
		? String(c)
		: `button:has-text("${c}"), span:has-text("${c}"), div[role="button"]:has-text("${c}")`));
	let tried = 0, found = false, lastWhy = '';
	while (Date.now() < deadline) {
		let anyVisible = false;
		for (const sel of sels) {
			if (Date.now() >= deadline) break;
			const el = await firstVisibleInFrames(page, sel);
			if (!el) continue;
			anyVisible = true;
			found = true;
			const left = deadline - Date.now();
			if (left <= 0) break;
			try {
				await el.click({timeout: Math.min(4000, left)});
				await sleep(1500);
				return true;
			} catch (e) {
				// 失败**必须留痕**：返回值会被调用方拿去告警，吞掉再 return true 就是假成功。
				tried++;
				// ⚠ 用 whyFromClickError 挑「原因行」——`split('\n')[0]` 只会拿到「Timeout」，
				//   真正的原因（not enabled / intercepts pointer events）在后面几行（2026-10-14 实测）。
				lastWhy = whyFromClickError(e);
				log.info(`点「${sel}」没送进去：${lastWhy}`);
			}
		}
		// 这一轮连可见的按钮都没找到 → 弹窗可能还在渲染；找到了却点不进去 → 等它变成可点。两种情况都再试。
		await sleep(anyVisible ? 800 : 500);
	}
	// ⚠ 这里**不再猜原因**（旧版写「多半被浮层挡住、或按钮一直是 disabled」）——
	//   `lastWhy` 现在带的是 Playwright 实测出的**具体原因**（not enabled / intercepts pointer events /
	//   not visible），照它就能直接定位，不用再猜。
	return found
		? `找到了「${confirms.join(' / ')}」但 ${tried} 次都没点进去——原因：${lastWhy}`
		: `页面上没有可见的「${confirms.join(' / ')}」按钮（等了 12 秒）`;
}

// 填单/封面失败时把「页面上跟字段有关的元素」dump 成 JSON。
// 目的：下次不用再猜选择器——照这份结构改就行（平台改版时特别有用）。
// 触发点：fillBestEffort 找不到输入框、uploadCover 找不到封面入口、控制台的「落盘页面结构」按钮。
// 返回 {file, info}，失败返回 null（调用方可以据此提示用户）。
//
// ⚠ 必须**穿透 Shadow DOM**（2026-09-13 实测踩到）：
//   B站创作中心 / 视频号助手 / 抖音创作者中心都是重 web-component 的页面，
//   表单字段大量存在于 open shadow root 里。`document.querySelectorAll` **不会**进 shadow root，
//   所以第一版 dump 出来字段数是 0（页面明明渲染好了、标题都对）——白跑一轮。
//   Playwright 的 locator 会自动穿透 open shadow root，所以「选择器能命中但 dump 看不到」。
//   这里用递归 walk 自己穿透，两边口径才一致。
export async function dumpFieldCandidates(page, label) {
	try {
		const info = await page.evaluate(() => {
			const short = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);
			const cls = (el) => (typeof el.className === 'string' ? el.className : '').slice(0, 120);
			const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
			const tag = (el) => el.tagName.toLowerCase();

			// 穿透 open shadow root 的 querySelectorAll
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
			// 祖先链（tag.class ×4）——判断「这个 input 属于哪个弹窗/容器」
			const chain = (el) => {
				const out = [];
				let p = el.parentElement, n = 0;
				while (p && n++ < 4) { out.push(tag(p) + (typeof p.className === 'string' && p.className ? '.' + p.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '')); p = p.parentElement; }
				return out.join(' < ');
			};

			// 把一棵子树序列化成「看得懂的结构」——tag / class / 关键属性 / 尺寸 / 文字。
			// 为什么要这个：命中「封面」两字的元素往往只是个标签，真正要的是**它周围那一坨**——
			// 上传按钮、隐藏 file input、裁剪弹窗的容器。光看 hits 列表永远拼不出这个结构。
			const serialize = (el, depth, budget) => {
				if (budget.n++ > 200) return null;
				const node = {tag: tag(el)};
				const c = typeof el.className === 'string' ? el.className.trim() : '';
				if (c) node.cls = c.split(/\s+/).slice(0, 4).join(' ');
				for (const a of ['type', 'accept', 'placeholder', 'data-placeholder', 'aria-label', 'role', 'id']) {
					const v = el.getAttribute && el.getAttribute(a);
					if (v) node[a] = String(v).slice(0, 80);
				}
				const r = el.getBoundingClientRect();
				node.box = Math.round(r.width) + 'x' + Math.round(r.height);
				const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(' ');
				if (own) node.text = short(own);
				if (depth < 7) {
					const kids = [];
					const push = (parent) => { for (const ch of parent.children) { const s = serialize(ch, depth + 1, budget); if (s) kids.push(s); } };
					push(el);
					if (el.shadowRoot) { node.shadow = true; push(el.shadowRoot); }
					if (kids.length) node.kids = kids;
				}
				return node;
			};

			const fields = [];
			for (const el of q('input, textarea, [contenteditable]')) {
				const t = tag(el);
				if (t === 'input' && /^(hidden|checkbox|radio|file|submit|button)$/i.test(el.type || '')) continue;
				fields.push({
					tag: t, type: el.type || null, cls: cls(el), visible: vis(el),
					placeholder: el.getAttribute('placeholder') || null,
					ariaLabel: el.getAttribute('aria-label') || null,
					dataPh: el.getAttribute('data-placeholder') || null,
					contenteditable: el.getAttribute('contenteditable') || null,
					inShadow: !!el.getRootNode().host,
					value: short(el.value || el.innerText),
				});
				if (fields.length >= 80) break;
			}

			// 带 placeholder / aria-label / data-placeholder 的元素——不管是不是 input。
			// 很多平台用自定义组件（div + contenteditable）当编辑器，只有这个属性认得出来。
			const placeholders = [];
			for (const el of q('[placeholder], [data-placeholder], [aria-label]')) {
				const t = tag(el);
				const ph = el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || null;
				const al = el.getAttribute('aria-label') || null;
				if (!ph && !al) continue;
				placeholders.push({tag: t, cls: cls(el), placeholder: ph, ariaLabel: al, visible: vis(el)});
				if (placeholders.length >= 80) break;
			}

			// 候选「可点入口」：不只找带「封面」字样的——很多平台的封面入口叫「本地上传」「点击上传」，
			// 所以放宽到上传/更换/编辑/修改/设置/重新/选择/本地/封面/缩略图/cover/thumbnail/upload。
			const RE = /封面|缩略图|上传|更换|编辑|修改|设置|重新|选择|本地|cover|thumbnail|upload/i;
			const hits = [];
			for (const el of q('button, span, div, label, a, p, li')) {
				const t = short(el.innerText || el.textContent);
				if (!t || t.length > 24) continue;
				if (RE.test(t)) {
					hits.push({tag: tag(el), cls: cls(el), txt: t, visible: vis(el)});
					if (hits.length >= 120) break;
				}
			}

			const fileInputs = q('input[type="file"]').map((i) => ({
				accept: i.accept, cls: cls(i), visible: vis(i), chain: chain(i),
				inShadow: !!i.getRootNode().host,
				// ⚠ 必须记这个数（2026-09-24 加）：排查「上传静默失败」时，
				//   「文件到底有没有落在这个 input 上」是最关键的一个事实，
				//   而 `accept`/`chain` 这类静态信息完全答不了。
				//   那次 B站 故障就是因为现场没记它，只能靠猜，白绕一大圈。
				files: i.files ? i.files.length : 0,
			}));

			// 页面里的链接——用来找「编辑已有作品」的入口地址。
			// 有了它就能直接 goto 编辑页看封面区，**不必重新上传一遍视频**。
			const seen = new Set();
			const links = [];
			for (const a of q('a[href]')) {
				const href = a.getAttribute('href') || '';
				if (!href || /^(javascript:|#)/i.test(href)) continue;
				let abs = href;
				try { abs = new URL(href, location.href).href; } catch {}
				if (seen.has(abs)) continue;
				seen.add(abs);
				links.push({href: abs, txt: short(a.innerText || a.textContent), visible: vis(a)});
				if (links.length >= 80) break;
			}

			// 弹窗 / 模态容器——封面流程基本都在这里发生
			const modals = q('[class*="modal" i], [class*="dialog" i], [role="dialog"]')
				.map((el) => ({tag: tag(el), cls: cls(el), visible: vis(el)})).slice(0, 12);

			// 封面区「精确结构」——这是修选择器真正要看的东西。
			// 做法：拿每个提到「封面/缩略图/cover/thumbnail」的**短文本元素**，往上找它所在的**容器**
			//（弹窗 / 上传块 / 表单 / 带 cover 字样的块），再把这棵子树序列化出来。
			//
			// 两个刻意的选择：
			//  · 用 textContent 而不是 innerText —— 后者每个元素都会触发一次重排，
			//    在抖音这种 224 条作品的页面上能慢到几十秒。
			//  · 只收「文本长度 ≤ 60」的元素 —— 容器类元素的 textContent 是整段拼接，
			//    用它当锚点会锚到 <body> 上，序列化出来是整页，等于没做。
			const COVER_RE = /封面|缩略图|cover|thumbnail/i;
			// ⚠ 诱饵（2026-10-08 实测踩到）：视频号发布页的「链接」下拉里有「红包封面」选项，
			//   它命中了 /封面/ → coverAreas 里塞进三个「链接」块，看着像封面区、其实毫无关系。
			//   诊断工具**说谎比不报更坏**——会把人引到完全错的选择器上去改。
			//   已知的诱饵词在这里显式排掉；再加新平台时，如果 coverAreas 指到明显无关的区域，先往这里补词。
			const COVER_DECOY_RE = /红包封面|公众号文章|小程序短剧|小游戏|商品/;
			const containers = new Map();
			for (const el of q('div, span, button, a, label, p, li, h1, h2, h3, h4, img, input')) {
				if (containers.size >= 6) break;
				const tc = String(el.textContent || '').trim();
				if (!tc || tc.length > 60 || !COVER_RE.test(tc)) continue;
				if (COVER_DECOY_RE.test(tc)) continue;
				const r = el.getBoundingClientRect();
				if (!(r.width > 0 && r.height > 0)) continue;
				// 往上找「像个容器」的祖先：弹窗/上传/表单/封面块；找不到就往上 6 层
				let box = el, hops = 0;
				while (box.parentElement && hops++ < 6) {
					const pc = typeof box.parentElement.className === 'string' ? box.parentElement.className : '';
					if (/dialog|modal|upload|cover|edit|form|popup/i.test(pc)) { box = box.parentElement; break; }
					box = box.parentElement;
				}
				if (containers.has(box)) continue;
				const budget = {n: 0};
				containers.set(box, {
					why: short(tc), cls: cls(box), visible: vis(box),
					tree: serialize(box, 0, budget),
				});
			}
			const coverAreas = [...containers.values()];

			// 页面当前处于什么状态——只有 0 个字段时，靠这个判断「是没渲染出来，还是表单本来就要先传视频」
			const shadowHosts = [];
			for (const el of q('*')) { if (el.shadowRoot) shadowHosts.push(tag(el) + (typeof el.className === 'string' && el.className ? '.' + el.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '')); if (shadowHosts.length >= 20) break; }

			return {
				url: location.href, title: document.title,
				state: String(document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 700),
				frames: [...document.querySelectorAll('iframe')].map((f) => f.src).slice(0, 8),
				shadowHosts,
				fields, placeholders, hits, fileInputs, modals, links, coverAreas,
			};
		});
		const safe = label.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 60);
		const f = path.join(os.tmpdir(), `pp-dom-${safe}.json`);
		fs.writeFileSync(f, JSON.stringify(info, null, 1), 'utf8');
		log.info(`页面结构已落盘：${f}（照它改选择器，别再猜）`);
		return {file: f, info};
	} catch { return null; }
}

/**
 * 按选择器抓**任意子树**的完整结构——**不看可见性**。
 *
 * 为什么需要它（2026-09-13 实测）：视频号的「原视频信息」弹窗是**预渲染但隐藏**的
 * （`div.common-dialog.edit-info-dialog`，点开前 box 全是 0×0）。
 * `dumpFieldCandidates` 的 `coverAreas` 要求锚点「有布局」，于是整个弹窗被滤掉、一条都拿不到；
 * 而它的 DOM 里明明写着「视频封面」——那正是我们要的结构。
 * 所以补一个「不看可见性、直接按选择器抓」的入口：**弹窗开没开都能看**。
 *
 * 和 coverAreas 的分工：coverAreas 回答「页面上看得见的封面区长什么样」，
 * 这个回答「某个我知道的选择器下面到底有什么」。
 */
export async function dumpSubtree(page, selector, label = 'subtree', {maxDepth = 9, maxNodes = 800} = {}) {
	try {
		const res = await page.evaluate(({sel, maxDepth, maxNodes}) => {
			const q = (s) => {
				const out = [];
				const walk = (root) => {
					try { for (const el of root.querySelectorAll(s)) out.push(el); } catch {}
					let all = [];
					try { all = root.querySelectorAll('*'); } catch {}
					for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
				};
				walk(document);
				return out;
			};
			const short = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 60);
			const budget = {n: 0};
			const serialize = (el, depth) => {
				if (budget.n++ > maxNodes) return null;
				const node = {tag: (el.tagName || '').toLowerCase()};
				const c = typeof el.className === 'string' ? el.className.trim() : '';
				if (c) node.cls = c.split(/\s+/).slice(0, 4).join(' ');
				for (const a of ['type', 'accept', 'placeholder', 'data-placeholder', 'aria-label', 'role', 'id', 'contenteditable']) {
					let v = null;
					try { v = el.getAttribute && el.getAttribute(a); } catch {}
					if (v) node[a] = String(v).slice(0, 80);
				}
				const r = el.getBoundingClientRect();
				node.box = Math.round(r.width) + 'x' + Math.round(r.height);
				node.visible = !!(r.width > 0 && r.height > 0);
				// ⚠⚠ 2026-10-14 加：`visible` 只回答「有没有布局尺寸」，回答不了
				//   「**为什么点不进去**」——而后者才是排查「没点到完成」时要的。
				//   探针实测：按钮 disabled 时 `visible` 仍是 true（有尺寸、只是不可点），
				//   于是 dump 出来的树里，一个 disabled 的「完成」和一个正常的「完成」**长得一模一样**。
				//   补上这几项，失败落盘时就能一眼看出是「按钮不可点」还是「被浮层压住」。
				try {
					if (el.disabled === true) node.disabled = true;
					if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') node.ariaDisabled = true;
					const cs2 = getComputedStyle(el);
					if (cs2.pointerEvents && cs2.pointerEvents !== 'auto') node.pointerEvents = cs2.pointerEvents;
					if (cs2.visibility && cs2.visibility !== 'visible') node.visibility = cs2.visibility;
					if (cs2.opacity && cs2.opacity !== '1') node.opacity = cs2.opacity;
				} catch {}
				// ⚠ img 必须带上**图源和原始尺寸**（2026-10-08 加）。
				//   起因：排查「视频号个人主页卡片的 3:4 封面不对」时，`box` 只能告诉我
				//   「显示区多大」，回答不了「里面到底是哪张图、原始比例是多少」——
				//   而这两件事才是判断「是不是塞错了图 / 被平台二次裁切了」的依据。
				//   于是只能靠 `cr-image` 的 canvas 尺寸反推（533x400 ≈ 4:3），绕了一大圈。
				//   文件名只留最后一段：完整 URL 常常几百字符，会把落盘 JSON 淹掉。
				if ((el.tagName || '').toLowerCase() === 'img') {
					const raw = String(el.currentSrc || el.src || '');
					node.src = (raw.split('/').pop() || raw).split('?')[0].slice(0, 120);
					node.nat = `${el.naturalWidth || 0}x${el.naturalHeight || 0}`;
					try {
						const cs = getComputedStyle(el);
						if (cs.objectFit) node.fit = cs.objectFit;
						if (cs.objectPosition && cs.objectPosition !== '50% 50%') node.pos = cs.objectPosition;
					} catch {}
				}
				const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).filter(Boolean).join(' ');
				if (own) node.text = short(own);
				if (depth < maxDepth) {
					const kids = [];
					const push = (parent) => { for (const ch of parent.children) { const s = serialize(ch, depth + 1); if (s) kids.push(s); } };
					push(el);
					if (el.shadowRoot) { node.shadow = true; push(el.shadowRoot); }
					if (kids.length) node.kids = kids;
				}
				return node;
			};
			const roots = q(sel);
			return {matched: roots.length, trees: roots.slice(0, 6).map((el) => serialize(el, 0))};
		}, {sel: String(selector), maxDepth: Math.max(1, Number(maxDepth) || 9), maxNodes: Math.max(50, Number(maxNodes) || 800)});
		const safe = String(label).replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 60);
		const f = path.join(os.tmpdir(), `pp-subtree-${safe}.json`);
		fs.writeFileSync(f, JSON.stringify(res, null, 1), 'utf8');
		log.info(`子树已落盘：${f}（命中 ${res.matched} 个）`);
		return {file: f, ...res};
	} catch (e) {
		log.warn(`抓子树失败（${selector}）：${e.message}`);
		return null;
	}
}

export function fileExists(p) {
	try { return fs.existsSync(p); } catch { return false; }
}

// ─── 提取 markdown 中的第一个标题 ──────────
export function extractFirstHeading(md) {
	const match = md.match(/^#\s+(.+)/m);
	return match ? match[1].trim() : null;
}

// ─── 解析 YAML 前置事项 ──────────────────────────────
export function parseFrontmatter(content) {
	const match = content.match(/^---\n([\s\S]*?)\n---/);
	if (!match) return { frontmatter: {}, body: content };
	const fmText = match[1];
	const frontmatter = {};
	let currentKey = null;
	let currentList = null;
	for (const line of fmText.split('\n')) {
		const listMatch = line.match(/^(\s+-\s+)(.+)/);
		if (listMatch && currentKey) {
			if (!Array.isArray(frontmatter[currentKey])) {
				frontmatter[currentKey] = [listMatch[2].trim()];
			} else {
				frontmatter[currentKey].push(listMatch[2].trim());
			}
			continue;
		}
		const kvMatch = line.match(/^([^:]+):\s*(.*)/);
		if (kvMatch) {
			currentKey = kvMatch[1].trim();
			const val = kvMatch[2].trim();
			if (val === '') {
				currentList = [];
				frontmatter[currentKey] = currentList;
			} else {
				currentList = null;
				frontmatter[currentKey] = val;
			}
		}
	}
	return { frontmatter, body: content.slice(match[0].length).trim() };
}

// ─── 读取 Obsidian 插件的 custom.css（公众号设计系统） ──────────
// 路径优先级：环境变量 WECHAT_CUSTOM_CSS > config.json 的 wechat.customCssPath > 默认 iCloud 路径。
// ⚠ 2026-10-09 核对：注释原写「config 优先」，与下方代码（先查 env）相反 → 以代码为准
//   （env 是显式的一次性覆盖，应当赢过配置文件）。
// ⚠️ 读不到时必须出声——静默降级会让排版悄悄退回裸样式，人却以为还是那套设计系统。
const DEFAULT_CUSTOM_CSS_PATH = path.join(
	process.env.HOME || '',
	'Library/Mobile Documents/iCloud~md~obsidian/Documents/公司 Mac 笔记/.obsidian/plugins/wechat-public-platform-plus/custom.css'
);
function resolveCustomCssPath() {
	if (process.env.WECHAT_CUSTOM_CSS) return process.env.WECHAT_CUSTOM_CSS;
	try {
		const p = loadConfig().wechat?.customCssPath;
		if (p) return p.startsWith('~/') ? path.join(process.env.HOME || '', p.slice(2)) : p;
	} catch { /* config 还没配好时退回默认路径 */ }
	return DEFAULT_CUSTOM_CSS_PATH;
}
const customCssPath = resolveCustomCssPath();
let customCss = '';
let customCssLoaded = false;
try {
	customCss = fs.readFileSync(customCssPath, 'utf8');
	customCssLoaded = customCss.trim().length > 0;
} catch {
	customCss = '';
}
if (!customCssLoaded) {
	log.warn(`公众号排版样式没读到：${customCssPath}`);
	log.info('文章会用基础样式排版（视觉会明显变朴素）。修法：把真实路径写进 config.json 的 wechat.customCssPath，或设环境变量 WECHAT_CUSTOM_CSS。');
}
export { customCssLoaded };

// ─── 基础结构样式（custom.css 以 !important 覆盖视觉属性，此处只保留 custom.css 不覆盖的结构规则）──
const basicStyle = `
/* 容器：仅保留不可继承的结构属性 */
#nice {
  word-spacing: 0px;
  word-break: break-word;
  word-wrap: break-word;
}
/* 段落垂直内边距（custom.css 不覆盖 padding-top/bottom） */
#nice p {
  padding-top: 8px;
  padding-bottom: 8px;
}
/* 列表符号类型（custom.css 不覆盖 list-style-type） */
#nice ul { list-style-type: disc; }
#nice ul ul { list-style-type: square; }
#nice ol { list-style-type: decimal; }
/* figure / figcaption（custom.css 不覆盖） */
#nice figure {
  margin: 0;
  margin-top: 10px;
  margin-bottom: 10px;
}
#nice figcaption {
  margin-top: 5px;
  text-align: center;
  color: #888;
  font-size: 14px;
}
/* 上下标 */
#nice sub, sup { line-height: 0; }

/* ── 章节分隔线（custom.css 会以 !important 覆盖颜色/宽度等视觉属性）── */
#nice hr {
  width: 60px;
  height: 0;
  border: none;
  border-top: 2px solid #d95c00;
  margin: 36px auto 28px auto;
  padding: 0;
}

/* ── 脚注（custom.css 不覆盖）── */
#nice .footnote-word { color: #1e6bb8; font-weight: bold; }
#nice .footnote-ref { color: #1e6bb8; font-weight: bold; }
#nice .footnote-item { display: flex; }
#nice .footnote-num {
  display: inline;
  width: 10%;
  background: none;
  font-size: 80%;
  opacity: 0.6;
  line-height: 26px;
  font-family: ptima-Regular, Optima, 'Microsoft YaHei', PingFangSC-light, serif;
}
#nice .footnote-item p {
  display: inline;
  font-size: 14px;
  padding: 0px;
  margin: 0;
  line-height: 26px;
  color: black;
  word-break: break-all;
  width: calc(100% - 50px);
}
#nice .footnotes-sep:before { content: "参考资料"; display: block; }

/* ── 多图排列（custom.css 不覆盖）── */
#nice .imageflow-layer1 { margin: 1em auto; white-space: normal; border: 0px none; padding: 0px; overflow: hidden; }
#nice .imageflow-layer2 { white-space: nowrap; width: 100%; overflow-x: scroll; }
#nice .imageflow-layer3 { display: inline-block; word-wrap: break-word; white-space: normal; vertical-align: middle; width: 100%; }
#nice .imageflow-img { display: inline-block; }
`;

// wechatFormat 已完全被 custom.css 的 !important 规则覆盖，不再需要。保留此处仅作历史记录。;

const calloutStyle = `#nice .note-callout {
  border: none;
  padding: 1em 1em 1em 1.5em;
  display: flex;
  flex-direction: column;
  margin: 1em 0;
  border-radius: 4px;
}
#nice .note-callout .note-callout-title-wrap {
  display: flex;
  flex-direction: row;
  align-items: center;
  font-size: 1em;
  font-weight: 600;
}
#nice .note-callout .note-callout-title { margin-left: 0.25em; }
#nice .note-callout .note-callout-content { color: rgb(34,34,34); }
#nice .note-callout.note-callout-note { color: rgb(8, 109, 221); background-color: rgba(8, 109, 221, 0.1); }
#nice .note-callout.note-callout-abstract { color: rgb(0, 191, 188); background-color: rgba(0, 191, 188, 0.1); }
#nice .note-callout.note-callout-success { color: rgb(8, 185, 78); background-color: rgba(8, 185, 78, 0.1); }
#nice .note-callout.note-callout-question { color: rgb(236, 117, 0); background-color: rgba(236, 117, 0, 0.1); }
#nice .note-callout.note-callout-failure { color: rgb(233, 49, 71); background-color: rgba(233, 49, 71, 0.1); }
#nice .note-callout.note-callout-example { color: rgb(120, 82, 238); background-color: rgba(120, 82, 238, 0.1); }
#nice .note-callout.note-callout-quote { color: rgb(158, 158, 158); background-color: rgba(158, 158, 158, 0.1); }
#nice .block-math-svg {
  display: flex; flex-direction: row; flex-wrap: wrap;
  justify-content: center; align-items: center;
  margin:20px 0px; max-width: 300% !important;
}
#nice .note-highlight { background-color: rgba(255,208,0, 0.4); }
#nice ul { list-style-type: disc; }
`;

// ─── 微信文章专用排版覆盖：加宽页边距 ───────────────
// NOTE: 不能依赖 body 样式 —— juice 只内联到 HTML 元素中，而稿件片段不含 <body>。
// 页边距必须加在 #nice 容器上。
const wechatMarginOverride = `
#nice {
  padding: 0 20px !important;
}
/* 行高 1.75 —— 比 custom.css 的 1.6 更宽松，适合长文阅读 */
#nice p, #nice li, #nice div, #nice section, #nice blockquote, #nice span {
  line-height: 1.75 !important;
}
`;

// 合并顺序：basicStyle（不冲突的结构规则）+ calloutStyle + customCss + wechatMarginOverride
const allStyles = basicStyle + calloutStyle + customCss + wechatMarginOverride;

// ─── 去除 Obsidian wiki-link ──────────────────────────
export function stripWikilinks(md) {
	return md.replace(/\[\[([^\]]+?)(?:\|([^\]]+?))?\]\]/g, (match, page, display) => display || page);
}

// ─── 修复 Markdown 语法边界问题 ──────────────────────
// 处理 adjacent " 与 ** 导致 marked 无法识别定界符、以及未闭合标记等问题。
export function sanitizeMarkdown(md) {
	return md
		// 0) 修复 ** 直接与 " 相邻（marked 无法识别定界符）
		//    插入零宽空格 \u200B 隔开，不影响视觉
		.replace(/"\*\*(?=\S)/g, '"\u200B**')   // "** → " + \u200B + **
		.replace(/(?<=\S)\*\*"/g, '**\u200B"')  // **" → ** + \u200B + "
		// 1) 修复 __ 与 " 相邻（下划线式粗体）
		.replace(/"__(?=\S)/g, '"\u200B__')
		.replace(/(?<=\S)__"/g, '__\u200B"')
		// 2) 修复 ~~ 与 " 相邻（删除线）
		.replace(/"~~(?=\S)/g, '"\u200B~~')
		.replace(/(?<=\S)~~"/g, '~~\u200B"')
		// 3) 逐行检查未闭合标记
		.split('\n').map(line => {
			// 跳过代码块行
			if (/^\s{4,}/.test(line) || /^```/.test(line)) return line;

			// 未闭合标记修复
			const starPairs = line.match(/\*\*/g);
			if (starPairs && starPairs.length % 2 === 1) {
				line += '**';
			}
			const underPairs = line.match(/__/g);
			if (underPairs && underPairs.length % 2 === 1) {
				line += '__';
			}
			const tildePairs = line.match(/~~/g);
			if (tildePairs && tildePairs.length % 2 === 1) {
				line += '~~';
			}
			const backticks = line.match(/`/g);
			if (backticks && backticks.length % 2 === 1) {
				line += '`';
			}
			return line;
		}).join('\n');
}

// ─── 后处理 HTML，修补 marked 未能渲染的 ** __ ~~ ──
// 在 HTML 层面做替换是安全的，因为此时剩余的原生标记必定是 marked 解析失败的漏网之鱼。
// 只在文本节点（非 <pre>/<code>/< 标签内）执行替换。
function fixUnrenderedMarkup(html) {
	const tagRe = /<[^>]*>/g;
	const codeRe = /<pre[\s\S]*?<\/pre>|<code[^>]*>[\s\S]*?<\/code>/g;
	// 暂存代码块，避免内部误替换
	const blocks = [];
	let idx = 0;
	const stripped = html.replace(codeRe, (m) => {
		const key = `\x00CODE${idx}\x00`;
		blocks.push({ key, val: m });
		idx++;
		return key;
	});

	const fixed = stripped.replace(/(\*\*|__|~~)([^*_~\x00]+?)\1/g, (match, delim, inner) => {
		// 跳过在 HTML 标签内部的匹配
		const tagLatch = (txt) => {
			// 如果 < 比 > 多 → 在开标签内; 如果 > 比 < 多或相等 → 不在标签内
			// 但我们需要找最后一个 < 和 > 来判断
			return false;
		};
		// 简单启发式：如果 inner 含 < > & 则跳过（可能在属性值里）
		if (/[<>&]/.test(inner)) return match;
		const tag = delim === '**' ? 'strong' : delim === '__' ? 'strong' : 's';
		return `<${tag}>${inner}</${tag}>`;
	});

	return fixed.replace(/\x00CODE\d+\x00/g, (m) => {
		const entry = blocks.find(b => b.key === m);
		return entry ? entry.val : m;
	});
}

// ─── 检查 HTML 中是否泄漏了 Markdown 原始语法 ──────
// 在 markdownToHtml 后调用，返回警告字符串数组
export function checkMarkdownLeak(html) {
	const warnings = [];
	// 在文本节点中（非 <pre>/<code> 内）扫描
	const textContent = html
		.replace(/<pre[\s\S]*?<\/pre>/g, '')   // 移除代码块
		.replace(/<code[^>]*>[\s\S]*?<\/code>/g, '') // 移除行内代码
		.replace(/<[^>]+>/g, ' ')              // 移除 HTML 标签
		.replace(/&[^;]+;/g, ' ')              // 移除 HTML 实体
		.replace(/\s+/g, ' ');

	const patterns = [
		{ re: /\*\*[^*]+\*\*/g, name: '**粗体**（未渲染）' },
		{ re: /__(?!_)\S.+?__/g, name: '__粗体__（未渲染）' },
		{ re: /~~.+?~~/g, name: '~~删除线~~（未渲染）' },
	];
	for (const { re, name } of patterns) {
		const matches = textContent.match(re);
		if (matches) {
			warnings.push(`发现 ${matches.length} 处 ${name} 未被渲染，建议检查原文`);
		}
	}
	return warnings;
}

// ─── 自动从正文提取摘要（前 120 字）─────────────────
export function extractDigestFromBody(md) {
	const plain = md
		.replace(/^#+\s+/gm, '')                 // headings
		.replace(/\*\*(.+?)\*\*/g, '$1')         // bold
		.replace(/\*(.+?)\*/g, '$1')             // italic
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // links
		.replace(/!\[[^\]]*\]\([^)]+\)/g, '')    // images
		.replace(/`{1,3}[^`]*`{1,3}/g, '')       // inline code
		.replace(/^>\s+/gm, '')                  // blockquotes
		.replace(/\s*\[\[[^\]]+\]\]\s*/g, '')   // wikilinks
		.replace(/\n+/g, ' ')                    // newlines → spaces
		.replace(/\s+/g, ' ')                    // collapse spaces
		.trim();
	return plain.slice(0, 120) + (plain.length > 120 ? '…' : '');
}

// ─── 代码语法高亮（Atom One Dark 配色，直接输出内联样式）──
const _hlC = (color) => `style="color:${color}"`; // inline style helper

export function simpleHighlight(code) {
	// escape HTML first
	const esc = code
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');

	// single-pass tokenizer: match the first applicable pattern at each position
	// order matters: more specific patterns first
	const C = _hlC;
	const kw = 'async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|function|if|import|in|instanceof|interface|let|new|of|package|private|protected|public|return|static|super|switch|this|throw|try|typeof|var|void|while|with|yield|true|false|null|undefined|NaN|Infinity|def|elif|except|lambda|pass|raise|self|None|True|False|from|as|select|where|and|or|not|insert|update|delete|create|drop|alter|table|into|values|set|join|inner|left|right|on|group|by|order|having|limit|offset|union|distinct|case|when|then|else|end|exists|between|like|in|is|primary|key|foreign|references|index|fn|let|mut|impl|trait|use|struct|enum|match|Some|None|Ok|Err|move|ref|crate|mod|type|where|unsafe|dyn|abstract|default|implements|native|synchronized|volatile|goto|override|sealed|val|var|object|trait|with|forSome|implicit|lazy|inline|noinline|tailrec|reified|inner|annotation|companion|value|data|operator|infix|suspend|expect|actual|module|macro|as|use|pub|static|const|extern|union|type';

	const tokenizer = new RegExp([
		`(//[^\n]*)`,                              // 1 — single-line // comment
		`(#[^\n]*)`,                               // 2 — single-line # comment
		`(/\\*[\\s\\S]*?\\*/)`,                     // 3 — block comment /* … */
		`(\`(?:[^\`\\\\]|\\\\.)*\`)`,               // 4 — backtick string
		`("(?:[^"\\\\]|\\\\.)*")`,                   // 5 — double-quoted string
		`('(?:[^'\\\\]|\\\\.)*')`,                   // 6 — single-quoted string
		`\\b(\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b`, // 7 — number
		`\\b(${kw})\\b`,                             // 8 — keyword
		`\\b([a-zA-Z_$][\\w$]*)(?=\\s*\\()`,         // 9 — function call
		`([a-zA-Z_$][\\w$]*)`,                       // 10 — plain identifier (fallback)
		`(.)`,                                       // 11 — any other char (fallback)
	].join('|'), 'g');

	const colorForGroup = [
		null,                    // unused (index 0)
		'#5c6370',               // 1 — comment //
		'#5c6370',               // 2 — comment #
		'#5c6370',               // 3 — comment /* */
		'#98c379',               // 4 — backtick string
		'#98c379',               // 5 — double string
		'#98c379',               // 6 — single string
		'#d19a66',               // 7 — number
		'#c678dd',               // 8 — keyword
		'#61afef',               // 9 — function call
		null,                    // 10 — plain identifier (no color)
		null,                    // 11 — other char (no color)
	];

	return esc.replace(tokenizer, (match, ...groups) => {
		// groups array is the captured groups; the last few items are index/input
		const captureGroups = groups.slice(0, 11);
		for (let i = 0; i < captureGroups.length; i++) {
			if (captureGroups[i] !== undefined) {
				const color = colorForGroup[i + 1];
				return color ? `<span ${C(color)}>${captureGroups[i]}</span>` : captureGroups[i];
			}
		}
		return match; // fallback (shouldn't reach)
	});
}

export function markdownToHtml(md, {highlight = false} = {}) {
	const renderer = highlight ? {
		code({ text, lang }) {
			const langClass = lang ? ` class="language-${lang}"` : '';
			const highlighted = simpleHighlight(text);
			return `<pre><code${langClass}>${highlighted}</code></pre>`;
		},
	} : {};

	marked.use({ renderer });
	marked.setOptions({
		gfm: true,
		breaks: true,
	});
	const html = fixUnrenderedMarkup(marked.parse(md));
	const wrapped = '<div id="nice">' + html + '</div>';
	return juice.inlineContent(wrapped, allStyles, {
		inlinePseudoElements: true,
		preserveImportant: true,
	});
}

// ─── 将 HTML 转为微信兼容格式 ──────────────────────
// 微信编辑器对 <ul>/<ol> 渲染支持差，会同时显示 CSS 列表符号和编辑器自带的，导致重复。
// 方案：将 <li> 转成手动符号 + 缩进的 <p> 标签。
// 分隔线依靠 markdown 的 --- 语法（marked 会转换成 <hr>，由 CSS 统一美化）。
function wechatCompatibleHtml(html) {
	let result = html;

	// ── 1) 列表转手动符号 + 缩进 ──
	// 无序列表
	result = result.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (match, inner) => {
		const items = [];
		inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, content) => {
			const text = content.trim();
			if (text) items.push(`<p style="padding-top:4px;padding-bottom:4px;margin:0;padding-left:24px;text-indent:-12px;line-height:1.75">• ${text}</p>`);
			return '';
		});
		return items.join('\n');
	});

	// 有序列表
	result = result.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (match, inner) => {
		const items = [];
		let idx = 0;
		inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (m, content) => {
			idx++;
			const text = content.trim();
			if (text) items.push(`<p style="padding-top:4px;padding-bottom:4px;margin:0;padding-left:24px;text-indent:-12px;line-height:1.75">${idx}. ${text}</p>`);
			return '';
		});
		return items.join('\n');
	});

	// ── 2) h1 上方自动加分隔线 ──
	// 跳过第一个 h1（通常是文章标题），后续每个 h1 前插入 <hr>
	// wechatCompatibleHtml 在 juice 之后运行，需要手动行内样式以匹配 custom.css 的橙色短横线
	const hrStyle = 'padding:0;display:block;border:none;border-top:1px solid #d95c00;height:0;background:transparent;margin:40px auto;width:30%';
	let h1Count = 0;
	result = result.replace(/<h1[^>]*>.*?<\/h1>/gi, (match) => {
		h1Count++;
		if (h1Count === 1) return match;
		return `<hr style="${hrStyle}">${match}`;
	});

	// ── 3) 去除连续多个 <br> ──
	result = result.replace(/(<br\s*\/?>\s*){3,}/gi, '<br><br>');

	return result;
}

export { wechatCompatibleHtml };

// ─── 从 markdown 中提取图片引用 ────────────────────
export function extractImageRefs(md) {
	const regex = /!\[([^\]]*)\]\(([^)]+)\)/g;
	const refs = [];
	let m;
	while ((m = regex.exec(md)) !== null) {
		refs.push({ alt: m[1], src: m[2] });
	}
	return refs;
}

// ─── 替换 markdown 中的图片路径为 WeChat 远程 URL ─
export function replaceImageSrcs(md, urlMap) {
	return md.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt, src) => {
		const newUrl = urlMap[src] || urlMap[path.basename(src)] || src;
		return `![${alt}](${newUrl})`;
	});
}
