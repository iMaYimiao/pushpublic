/**
 * 各平台适配器：上传视频 + 尽力自动填标题/正文/标签。
 * 填不上的字段会兜底（文案已复制到剪贴板，终端也会打印，Cmd+V 即可）。
 * ⚠ 平台页面会改版，选择器可能失效——失效时视频仍会上传、文案仍在剪贴板，只是需你手动粘贴。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {uploadFile, fillBestEffort, uploadCover, dumpFieldCandidates, dumpSubtree, whyFromClickError, log} from './lib.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── 上传前的「文件到底在不在」判据（纯函数，导出给回归脚本）───
// 为什么要有它：2026-10-08 复查视频号 14 次失败，发现其中 5 次（含 1 次 video=null）
// 引用的视频文件**根本不存在**。那种情况下 setInputFiles 抛的是 ENOENT，
// 却被适配器里的 `catch {`（不带错误变量）整个吞掉 → 日志只剩兜底路径的
// 「filechooser 超时」→ 人会以为是页面改版/选择器失效，去改完全无关的地方。
// **报错指错方向，比不报错更坏**（§B 静默失败）。
// 所以判据独立成函数：① 可以在动手前就问，② 可以被回归脚本钉住（含反方向）。
export function fileGuard(p, {what = '文件'} = {}) {
	if (!p) return {ok: false, reason: `本次任务没提供${what}`};
	if (!fs.existsSync(p)) return {ok: false, reason: `${what}不存在：${p}`};
	return {ok: true, reason: ''};
}

// ─── X 的 composer 选择器（X 改版时只改这两行）───
// 输入框：data-testid 最稳；后面几个是不同语言/旧版兜底。
const X_TEXTAREA = [
	'div[data-testid="tweetTextarea_0"]',
	'div[aria-label*="Post text"]',
	'div[aria-label*="发帖内容"]',
	'div[contenteditable="true"][role="textbox"]',
];
// 媒体 input：composer 里可能有多个 file input（头像等），必须优先挑媒体那个，
// 否则 uploadFile 的 .first() 会塞错框。
const X_FILE_INPUT = [
	'input[data-testid="fileInput"]',
	'input[type="file"][accept*="video"]',
	'input[type="file"][accept*="image"]',
];

// ─── X 加权字数（2026-11-24 用户要求：超了自动减少）───
// X 的 280 上限按加权字数算：CJK / 全角标点算 2，拉丁字母、数字、半角标点算 1。
// 中文文案很容易「看着 200 字、实际 390 加权」而发不出去（页面显示 -114）。
const X_LIMIT = 280;
function xWeighted(text) {
	let n = 0;
	for (const ch of String(text || '')) {
		const c = ch.codePointAt(0);
		n += (c >= 0x1100 && (c <= 0x115f || c === 0x2329 || c === 0x232a
			|| (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) || (c >= 0xac00 && c <= 0xd7a3)
			|| (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe10 && c <= 0xfe19)
			|| (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60)
			|| (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x20000 && c <= 0x3fffd))) ? 2 : 1;
	}
	return n;
}
export function fitXText(text) {
	let s = String(text || '').trimEnd();
	if (xWeighted(s) <= X_LIMIT) return s;
	const lines = s.split('\n');
	const tagLine = [...lines].reverse().find(l => /^(#[^\s#]+\s*)+$/.test(l.trim()))?.trim() || '';
	const disc = lines.find(l => /不构成投资建议/.test(l))?.trim() || '';
	const tail = [disc, tagLine].filter(Boolean).join('\n\n');
	let body = lines.filter(l => l.trim() && l.trim() !== tagLine && l.trim() !== disc).join('\n').trim();
	const budget = X_LIMIT - xWeighted(tail) - (tail ? 2 : 0);
	while (xWeighted(body) > budget && body.length) {
		const ls = body.split('\n').map(l => l.trim()).filter(Boolean);
		if (ls.length > 1) { ls.pop(); body = ls.join('\n'); }
		else body = body.slice(0, -1).trimEnd();
	}
	return [body, tail].filter(Boolean).join('\n\n');
}

// ─── 封面（P2）：2026-09-13 重写 ──────────
// 旧的 tryCover 盲取 `input[accept*=image].last()` + 不等弹窗 + 收尾按 Escape，
// 结果是「报成功但封面根本没变」——用户反馈「封面还得我自己重传」。
// 现在统一走 lib.mjs 的 uploadCover（filechooser 优先，实测唯一可靠的路），
// 只有抖音因为要**两个槽位**单独写一套。
// 选择器参考：MultiPost-Extension（Apache-2.0, (c) leaperone）src/sync/video/* 的封面流程。

// 找第一个**可见**的匹配元素并点击。
// 封面入口普遍是 hover 才显形、或页面上存在多个同名节点，必须过滤可见性，
// 否则会点到隐藏的那一份（等于什么都没干，却一路报成功）。
//
// ⚠⚠ 2026-10-09 全仓审计修：本条是**「假成功」**那一族（和「假告警」是同一个病的两面）。
//   旧代码是 `await el.click({timeout}).catch(() => {}); return true;` ——
//   **点击失败被吞掉、却照样返回「点到了」**。而三个调用方都拿返回值做判断：
//     · `finished`（B站封面「完成」）→ `if (!finished) log.warn(...)`
//     · `confirmed`（视频号弹窗「确认」）→ `if (!confirmed) { log.warn(...); continue; }`
//     · `clicked`（B站 `biliDismissPending` 点「不用了」）→ 报 info「已点关掉」
//   → 「点了、但没点到」会**跳过告警、把失败计成成功**。
//   ⚠ B站「60 秒内没开始上传」很可能就是这个：若「不用了」没真点到，提示一直挡着，
//   新视频的编辑表单永远出不来（**待真机验证**，别当结论用）。
//   顺带修掉同族的另一半：**可见 ≠ 点得到**。元素可见但被浮层盖住时，
//   Playwright 的 `locator.click()` 自带**命中测试**（会一直重试到超时再抛错），
//   旧代码把这次失败当成功 → **连下一个候选都不试**。现在失败就换下一个。
//   ⚠ 代价：每个候选最坏各等 `timeout` 秒（候选多时会累加）→ 加**总预算** `budget`
//   兜底，保证「点不到」不会把流程拖死（铁律：超时不判死）。
async function clickFirstVisible(page, selectors, {timeout = 5000, budget = 15000} = {}) {
	const deadline = Date.now() + budget;
	let tried = 0, lastWhy = '';
	for (const sel of selectors) {
		if (Date.now() >= deadline) break;
		const els = page.locator(sel);
		const n = await els.count().catch(() => 0);
		for (let i = 0; i < n; i++) {
			const left = deadline - Date.now();
			if (left <= 0) break;
			const el = els.nth(i);
			if (!await el.isVisible().catch(() => false)) continue;
			await el.scrollIntoViewIfNeeded().catch(() => {});
			try {
				await el.click({timeout: Math.min(timeout, left)});
				return true;
			} catch (e) {
				// 中间失败只 info（不落盘、不刷屏），最终全败才 warn —— 但**绝不静默**：
				// 返回值会被调用方当成「点到/没点到」，吞掉错误再 return true 就是假成功。
				tried++;
				// ⚠ 2026-10-15：用 whyFromClickError **挑原因行** —— `split('\n')[0]` 只会拿到
				//   `locator.click: Timeout …`（零信息量），真原因（not enabled / intercepts
				//   pointer events / not visible）在**后面的行**里。而且**必须留给最终 warn**，
				//   否则落盘的告警里只剩一句「多半有浮层挡着」——事后照样只能猜。
				lastWhy = whyFromClickError(e);
				log.info(`点击「${sel}」没送进去（第 ${i + 1} 个可见元素）：${lastWhy}`);
			}
		}
	}
	if (tried) {
		// 说清**决定性区别**：不是「没找到元素」，是「元素在、但点不到」——两者的修法完全不同。
		// ⚠ 2026-10-15：把**具体原因**带上。旧版只有一句「多半有浮层挡着」（猜测），
		//   而「disabled」和「被遮挡」的修法完全不同 —— 落盘告警必须能区分。
		log.warn(`找到 ${tried} 个可见元素但都没点进去（不是「没找到」，是「点不到」）——原因：${lastWhy || '（未取到）'} → 按「没点到」返回`);
	}
	return false;
}

// 页面上有没有**可见**的匹配元素（跨 frame）。
// 用于「等表单出现」这类判断——B站/视频号是微前端，表单可能在 iframe 里。
async function hasVisible(page, sel) {
	const roots = [page.mainFrame()];
	try { for (const f of page.frames()) if (f !== page.mainFrame()) roots.push(f); } catch {}
	for (const root of roots) {
		try {
			const els = root.locator(sel);
			const n = await els.count();
			for (let i = 0; i < n; i++) if (await els.nth(i).isVisible().catch(() => false)) return true;
		} catch {}
	}
	return false;
}

// ─── 抖音封面：两个槽位，各自上传 ──────────
// 2026-09-13 **落盘实测**（creator.douyin.com/creator-micro/content/post/video，编辑页 = 发布页同组件）：
//
//   div.content-upload-new
//    └ div[class*=container-]
//       ├ div[class*=coverControl]   ← 槽位1（160x142）
//       │   ├ div[class*=cover]      ← 封面缩略图本体
//       │   │   └ div[class*=filter].hover-show   ← box **0x0**，「编辑封面」藏这儿，hover 才显形
//       │   └ div[class*=cover-tip]  "横封面4:3"  ← 文字锚点
//       └ div[class*=coverControl]   ← 槽位2（90x142）
//           ├ div[class*=cover] …
//           └ div[class*=cover-tip]  "竖封面3:4"
//
//   点「编辑封面」→ 弹窗「设置横封面」/「设置竖封面」：
//     div[class*=selectArea]                       ← 上传区
//      └ div.semi-upload.upload-…
//         └ input.semi-upload-hidden-input        ← accept=image/png,image/jpeg,… **真正的入口**
//     右下角「取消」/「完成」
//
// ⚠ 两个之前写错、这轮纠正的点：
//   ① hover 的目标必须是**槽位容器** `div[class*=coverControl]`，不是「横封面4:3」那个文字标签——
//      文字标签是 .cover 的**兄弟**节点，hover 它不会触发 hover-show，弹窗永远不开。
//   ② 「塞弹窗里的隐藏 input 无效」是**错**的结论。真相是**弹窗没开就塞了**：
//      没开弹窗时那 4 个 input 都还没有布局，setInputFiles 报成功但页面纹丝不动。
//      弹窗打开后直塞 `div[class*=selectArea] input[type=file]` 是最可靠的一条路。
//
// ⚠⚠ 2026-10-14 真机失败（示例账号B / 抖音 / jobId 662696e7）后补的**加固层**。
//   告警原文：「抖音竖封面 3:4：文件已送入，但**没点到「完成/确认」**」。
//
//   ⚠ **两版推断都被推翻过，留档在这儿（别照着错的根因改代码）**：
//     ① 第一版：「弹窗压根没开 → `preferInput` 命中了没打开的弹窗里的 input → 文件落在空气里」。
//        被**反方向实验**推翻：用旧参数在弹窗关着的页面上跑 `uploadCover`，得到的是
//        「**没找到上传入口**」（兜底路径被 `clickedAny` 守着 —— 没有可见 trigger 命中时不走兜底）。
//     ② 第二版（反推）：「弹窗当时是开着的、文件真送进去了，失败在点『完成』那一下」。
//        ⚠⚠ **2026-10-15 真机截图给出了最终答案，两版都不对**：
//        **弹窗能开，是「判据」失效了** —— 抖音改版后 `span[class*="single-title"]`
//        在页面上**一个都没有**（弹窗开着也是 0）→「弹窗明明开了」被误判成「没开」
//        → 3 轮后跳过 → **横竖封面一个都没做**（连原本正常的横封面也被跳过 = 一次回归）。
//   → **最大的教训**：**验证性判据失效的破坏力，比它想防的那个 bug 还大**。
//     现在身份校验**只告警、不跳过**；只有「弹窗确实没开」才跳过；
//     且失败时**落盘现场**（`dumpSubtree` + 截图），不再让排查靠猜。
//
//   本函数这轮补的是**加固**（不等于那条 bug 的修复）：
//     · 抖音封面是全仓**唯一**「点完就假设弹窗开了」的地方；**视频号**早就做了
//       「先关干净上一个弹窗 → 等弹窗可见 → 3 轮重试 → 回读弹窗身份 → 等弹窗关干净」。
//       抖音和视频号一样是**共用弹窗**（同一个弹窗切「设置横封面」/「设置竖封面」两种模式）
//       → 缺的正是这几层。
//     · 顺带把「弹窗没开」这条路的告警说清楚：原来只会报「没找到上传入口」，
//       容易把人引向「选择器过期」，而真问题是「点『编辑封面』没生效」。
//   现在：ⓐ 先关干净上一个 → ⓑ 点开后**验证弹窗真的开了**（3 轮重试；全败则**跳过**，
//   绝不再往下塞文件）→ ③ 回读弹窗身份（防串槽位）→ ⑤ 等弹窗关干净。
async function douyinCovers(page, {r169, r34}) {
	const plan = [
		{hint: '横封面', file: r169, label: '抖音横封面 4:3', titleWant: '设置横封面'},
		{hint: '竖封面', file: r34, label: '抖音竖封面 3:4', titleWant: '设置竖封面'},
	];
	// ⚠⚠ 2026-10-15 真机侦查后**判据全换**（抖音改版，2026-09-13 那批选择器已废）。
	//   实测「弹窗关着 → 开着」：
	//     span[class*="single-title"]                0 → 0   ❌ 旧判据，彻底失效
	//     div[class*="dy-creator-content-modal"]    0 → 5   ✅ 新判据（用 `:visible` 过滤）
	//     div[class*="selectArea"] input[type=file]  0 → 2   ✅ 送文件入口
	//     「完成」按钮（button）                     无 → 有
	//   两个**新踩的坑**（写在这儿，别再犯）：
	//     ① 打开弹窗的按钮文字是「**选择封面**」——真机页面上**根本没有「编辑封面」**。
	//        旧代码 `slot.locator('text=编辑封面')` 永远落空 → 退到 `[class*="filter"]` 的 `.first()`
	//        → 那命中的是**封面图那一层**，点它被 hover 浮层挡住 → 超时。
	//        真机槽位结构：div.cover-… > [div.background-….filter-…（封面图）,
	//                                      div.filter-…（hover 浮层，内含 div.title-…「选择封面」）]
	//        → 真正的按钮是**最后一个** `[class*=filter]`。
	//     ② **验证性判据绝不能阻断主流程**：2026-10-15 就是因为「等弹窗可见」恒为假 →
	//        3 轮后 continue → 把**本来能做**的横封面也一起跳过了（一次回归：横竖封面全没做）。
	//        → 现在：身份校验**只告警不跳过**；只有「弹窗确实没开」才跳过。
	const dlgSel = 'div[class*="dy-creator-content-modal"]';
	const dlgRoot = page.locator(`${dlgSel}:visible`).first();
	const dlgCount = () => page.locator(`${dlgSel}:visible`).count().catch(() => 0);
	let ok = 0;
	for (const step of plan) {
		if (!step.file) { log.warn(`${step.label}：没提供对应比例的源图，跳过（控制台里补一张横版/竖版即可）`); continue; }
		// ① 定位槽位容器（用 cover-tip 的文字区分横/竖；class 是 hash，只认前缀）
		const slot = page.locator(`div[class*="coverControl"]:has-text("${step.hint}")`).first();
		if (!(await slot.count().catch(() => 0))) {
			log.warn(`${step.label}：页面上没找到「${step.hint}」槽位（可能还没进编辑页）——请手动设置：${step.file}`);
			continue;
		}
		// ⓐ 共用弹窗：处理本槽位前先确保**上一个弹窗已经关干净**。
		//   不关的话后果很实：文件会被塞进**另一个槽位**的弹窗（而且不报错）。
		if (await dlgCount()) {
			log.warn(`${step.label}：处理前弹窗还开着——先关掉再继续`);
			// ⚠ 关弹窗**不能点「取消」**：真机实测弹窗开着时页面上**没有「取消」**
			//   （页面底部那个「暂存离开」才是草稿级取消，点错代价极大）。
			//   先用 Escape，再用弹窗内的关闭按钮兜底，最后**回读**确认真的关了。
			await page.keyboard.press('Escape').catch(() => {});
			await sleep(1200);
			if (await dlgCount()) {
				await clickFirstVisible(page, [
					`${dlgSel} [class*="close"]`,
					`${dlgSel} [class*="Close"]`,
					`${dlgSel} button[aria-label*="关闭"]`,
				], {timeout: 3000, budget: 4000});
				await sleep(1000);
			}
			if (await dlgCount()) {
				log.warn(`${step.label}：弹窗关不掉，为避免把图塞进另一个槽位，本次跳过（请手动设置：${step.file}）`);
				continue;
			}
		}
		// ⓑ 点「**选择封面**」把它开出来 —— **点完必须验证真的开了**（带重试）。
		//   ⚠ 真机文字是「选择封面」（2026-10-15 实测；旧文案「编辑封面」已不存在，留着兜底）。
		//   真机形态：hover 槽位容器 → `.filter` 浮层（不 hover 时 box 0x0）长出布局 → 点它。
		//   ⚠ 槽位里有**两个** `[class*=filter]`（封面图那层 + hover 浮层），
		//     必须取**最后一个**——旧代码 `.first()` 命中的是封面图，点它被浮层挡住 → 超时。
		//   视频号 2026-10-08 的教训：同一份代码同一套选择器，失败往往只在**时机**
		//   （封面区刚 attached、视频还在转码时按钮还没接上事件）→ 点一次就放弃必挂。
		let opened = false, how = '', notable = false;
		for (let attempt = 1; attempt <= 3 && !opened; attempt++) {
			await page.mouse.move(2, 2).catch(() => {});   // 先把鼠标挪开，让 hover 状态重置
			await slot.scrollIntoViewIfNeeded().catch(() => {});
			await slot.hover({timeout: 5000}).catch(() => {});
			await sleep(900);
			const byText = slot.getByText('选择封面').first();
			const byTextOld = slot.getByText('编辑封面').first();
			const byStruct = slot.locator('[class*="filter"]').last();
			const textOk = (await byText.count().catch(() => 0)) > 0;
			const oldOk = !textOk && (await byTextOld.count().catch(() => 0)) > 0;
			const btn = textOk ? byText : (oldOk ? byTextOld : byStruct);
			try {
				await btn.click({timeout: 5000});
			} catch {
				await btn.click({force: true, timeout: 5000}).catch(() => {});
			}
			await sleep(1500);
			opened = (await dlgCount()) > 0;
			if (opened) {
				// `how` 只用于日志。⚠ 2026-10-15 修：旧写法是 `how !== '点「编辑封面」'` ——
				//   按钮文案换成「选择封面」之后，那个条件**恒为真**（残留的死条件）。
				//   真正值得记的是「首轮、走文字、一次就开」以外的所有情况：
				//   走了旧文案 / 兜底结构、或点了不止一轮 —— 这几种都说明页面和我们的假设有出入。
				//   ⚠ 三种情况必须**分开记**（记错等于把下次排查引向错方向）：
				//     走文字但重试了 / 走的是旧文案 / 只能靠结构兜底 —— 病因完全不同。
				how = textOk ? (attempt === 1 ? '点「选择封面」' : `第 ${attempt} 轮点「选择封面」`)
					: (oldOk ? '点旧文案「编辑封面」' : '靠结构兜底（[class*="filter"] 最后一个）');
				notable = !textOk || attempt > 1;
				break;
			}
			await sleep(1200);   // 等页面稳定（封面区渲染 / 转码）再重来一轮
		}
		if (!opened) {
			// ⚠⚠ 这里**必须跳过**，绝不能继续往下走：弹窗没开时那些 input 没有布局，
			//   `setInputFiles` 照样**报成功**而页面纹丝不动 → 日志写成「文件已送入」，
			//   于是「弹窗根本没开」被误报成「差一点没点到」= **告警指错方向**，事后只能猜。
			// ⚠ 并且**落盘现场**（2026-10-15 补）：这次正是靠「截图 + DOM 落盘」才发现
			//   「弹窗其实开了、只是判据失效」——失败不留证据就只能猜。
			log.warn(`${step.label}：试了 3 轮都没能把封面弹窗点开（点「选择封面」没反应）——`
				+ `本次跳过自动上传，**没有**往页面里塞任何文件，请手动设置：${step.file}`);
			await dumpSubtree(page, 'body', `douyin-cover-notopen-${step.hint}`, {maxNodes: 900}).catch(() => {});
			continue;
		}
		if (notable) log.info(`${step.label}：${how}才把弹窗开出来`);
		// ③ 弹窗身份：**只告警、不跳过**。
		//   ⚠ 抖音是**共用弹窗**（一个弹窗切「设置横封面」/「设置竖封面」两个 tab），
		//   而两个 tab 的文字**同时在弹窗里** → 用 innerText 分不出当前是哪个模式
		//   （判据恒为真 = 没有区分能力）。硬拦的后果 2026-10-15 见过一次：
		//   判据一失效，把**本来能做**的槽位全挡掉了。→ 降级为「告警 + 请人工核对」。
		const dlgTxt = (await dlgRoot.innerText().catch(() => '')) || '';
		if (dlgTxt && !dlgTxt.includes(step.titleWant)) {
			log.warn(`${step.label}：弹窗里没看到「${step.titleWant}」（抖音可能改了文案）——仍继续上传，请人工核对封面是否落在对的槽位`);
		}
		// ④ 弹窗**已确认打开** → 直接塞文件进 selectArea 的隐藏 input，再点「完成」
		const done = await uploadCover(page, {
			file: step.file,
			preferInput: [
				'div[class*="selectArea"] input[type="file"]',
				'div[class*="semi-upload"] input[type="file"]',
			],
			triggers: ['text=上传封面', 'text=点击上传文件或拖拽文件到这里'],
			// ⚠ 「完成」只认**弹窗里**的那个（页面底部另有「提交修改 / 取消」，别点到它）。
			// ⚠⚠ 必须用**前缀匹配** `div[class*=…]`：真机的 class 带 hash 后缀
			//   （`dy-creator-content-modal-xxxx`），旧代码写死的 `-wrap` 后缀**匹配不上**
			//   → 「完成」永远找不到（2026-10-15 侦查：弹窗开着时页面上**有**「完成」按钮）。
			confirms: [`${dlgSel} button:has-text("完成")`, '完成'],
			label: step.label,
		});
		if (done) ok++;
		// ⑤ 等弹窗关干净再处理下一个槽位（共用弹窗，不关就会串到另一个槽位）
		//   ⚠ 用 dlgCount() 轮询而不是 `dlgTitle.waitFor({state:'hidden'})` ——
		//     后者等的是**一个具体的 locator**，在共用弹窗下有 5 个匹配元素，判据不成立。
		const closed = await (async () => {
			for (let i = 0; i < 24; i++) { if (!(await dlgCount())) return true; await sleep(500); }
			return false;
		})();
		if (!closed) log.warn(`${step.label}：弹窗没有关掉（可能没点到「完成」，也可能页面没响应）——请人工核对封面是否真的生效（若没有，手动设置：${step.file}）`);
		await page.mouse.move(2, 2).catch(() => {});
		await sleep(1200);
	}
	if (ok) log.info(`抖音封面：${ok}/2 个槽位已自动上传（请人工核对裁剪效果）`);
	return ok;
}

// ─── B站封面：先开「封面制作」弹窗，再往两个槽位各塞一张 ──────────
// 2026-09-13 **落盘实测**。旧代码直接找「更改封面/上传封面」等文字——
// **页面上根本没有这些字**（页面本身的图片 input 数是 0，只有视频 + .txt 两类），
// 所以 B站的封面从来没传上去过。正确入口是先点「添加封面」。
//
// 弹窗 div.cover-editor.bcc-dialog__wrap 结构见上面 fill() 里的注释。
// 双封面：首页推荐（4:3）+ 个人空间（16:9）——和抖音一样是两张。
// ─── B站「文件到底进没进」的判据演进（三次修正，读之前先看完）──────────
//
// ① 一版（已删）：`biliFileAccepted()` 轮询「编辑表单出现 or 正文出现文件名」，各 20 秒。
//    **渲染型**判据，与页面渲染快慢/上传进度耦合 → 大文件（72.9MB）**假失败**；
//    假失败后旧代码会对同一个 input 再 setInputFiles 一次 → **打断正在进行的上传**。
//    线上任务 c5da37cd 连报两次「没被页面接收」就是这么来的。
// ② 二版（2026-09-24 上午，**已被推翻**）：改成**元素级**判据——`uploadFile()` 塞完回读
//    `input.files.length`（lib.mjs `readFilesCount`）。它 1 秒出结果、只回答一个事实问题
//    「文件对象有没有落在这个 input 上」。当时以为够用，**错在少了一层**：
//    它证明不了「页面开始处理了」。线上任务 bdd3be89 实测形态：`files=1`、循环判成功、
//    一条 warn 都没有，但页面**完全空白**、没开始上传 → **永远不会重试**，
//    最后抛出的报错还说「视频没被页面接收」——**与事实相反**（文件明明在 input 里）。
// ③ 三版（现在，见 `biliUploadActive`）：**两层判据**——① 动作层 `files>0` 只当
//    「已送进 input」；② **接收层看页面自己的反应**（出编辑表单 / 出上传进度）才算成功。
//    实测（72.9MB）：文件进对 input 后 **约 5 秒**编辑表单就出现（此时视频还在上传），
//    所以表单是主判据、进度文字是兜底。

// 编辑表单是否已渲染。比只看「标题框」宽一点：B站 改版时标题框的 placeholder 常变，
// 而封面区（cover-upload-wrap）和投稿按钮是表单独有的、初始上传页上没有。
async function biliFormReady(page) {
	return hasVisible(page, [
		'input[placeholder*="标题"]',
		'input[placeholder*="请输入稿件标题"]',
		'.video-title-input',
		'.cover-upload-wrap',
		'.bcc-upload-cover',
	].join(', '));
}

// 「页面到底有没有收到视频」的判据（2026-09-24 第三次修正，线上任务 bdd3be89 逼出来的）。
//
// ⚠ **不能用 `input.files.length`**。那只证明「文件对象落在了这个 DOM 元素上」，
//   **不等于页面开始上传**。实测形态：`files=1`、循环判为成功、一条 warn 都没有，
//   但页面完全没反应（还是空白上传页），于是**永远不会重试**，最后抛出一句
//   「视频没被页面接收」——**与事实相反**（文件明明在 input 里）。
//
// B站 收到文件后**立刻**会做两件事之一：渲染编辑表单 / 显示上传进度。
// 两者出现任一 = 页面接收了。注意**必须两者都认**：表单先出（约 5 秒），
// 此时视频还在上传，进度文字后走——只认表单会在极慢的机器上误判。
//
// 这两个判据都在**真实页面数据**上验过（2026-09-24，`.session/dom-snapshots/2026-09-13/
// pp-dom-console-bilibili.json` = 上传页真实 innerText）：
//   · 表单判据：历史上多次跑通到填单阶段，表单确实会出现 → 真机上已验证；
//   · 进度文字判据：新鲜上传页的完整 innerText 共 **401 字**（未被截断），
//     六个关键词**一次都不出现**（页面上的「上传」字样只有「推荐上传」「点击上传或
//     将视频拖拽到此区域」「上传视频」「请勿上传色情」这些）→ **不会误报**。
async function biliUploadActive(page) {
	if (await biliFormReady(page)) return 'form';
	// ⚠ 必须用 `innerText`，**不能用 `textContent`**：
	//   页面上有个**隐藏**的弹窗 `div.videoup-notification-dialog`（dump 里
	//   `modals[0]`，`visible: false`），它的标题 `div.bcc-dialog__header` 写着
	//   「开启后视频上传完成第一时间通知」——`textContent` 会把隐藏节点的文字也算进来，
	//   于是 `/上传完成/` 一上来就命中 → 把「还没开始上传」误判成「已接收」，
	//   这个判据就彻底失效了。
	//   `innerText` 只返回**渲染后可见**的文字，才是我们要的（同一个 dump 里它就查不到）。
	return page.evaluate(() => {
		const s = document.body.innerText || '';
		return /已经上传|上传中|正在上传|上传完成|取消上传|重新上传/.test(s) ? 'progress' : '';
	}).catch(() => '');
}

// 失败时记下**决定性事实**：每个 file input 各挂了几条 files + 页面上的进度/提示文字。
// 没有这两样，事后只能靠猜——2026-09-24 那次就是猜的，白绕一大圈。
async function biliUploadDiag(page) {
	return page.evaluate(() => {
		const ins = [...document.querySelectorAll('input[type="file"]')].map((e) => {
			const a = String(e.accept || '');
			const kind = /mp4/i.test(a) ? 'video' : /image/i.test(a) ? 'image' : 'other';
			return kind + '=' + (e.files ? e.files.length : 0);
		});
		const s = (document.body.innerText || '').replace(/\s+/g, ' ');
		const hit = (s.match(/(已经上传\S*|上传中\S*|正在上传\S*|上传失败\S*|未提交的视频)/) || ['无进度文字'])[0];
		return 'file inputs[' + ins.join(' ') + '] 页面[' + hit + ']';
	}).catch(() => '诊断读取失败');
}

// ─── B站 上传页的「未提交的视频」提示（2026-09-24 实测，很可能就是用户故障的真因）───
//
// 实测页面（`_bili_pending.mjs` 只读取证）：
//   div.entrance-tip  [可见]  「本地浏览器存在4个未提交的视频  继续编辑  不用了」
//
// 为什么会长出来：`fill` 模式**按设计永远不点发布**（发布红线），所以每次跑完都会在 B站
// 留下一批「未提交的视频」。攒到一定数量后，上传页会挂出这个提示；此时**新视频的编辑表单
// 90 秒都不出现**（实测 real3：文件已确认送入 `files=1`，但表单始终没来）。
//
// 处置原则：
//   · 点「**不用了**」把提示关掉 —— 等于**放弃这些本地草稿**（实测点完提示就不再出现，
//     阻塞随之解除）。⚠ 它们只存在**浏览器 profile** 里，账号后台（「稿件管理」）
//     **看不到也删不掉** → 所以**别让用户跑去后台清理，那会白跑一趟**（2026-09-24 实测纠正）。
//   · **绝不点「继续编辑」** —— 那是打开**旧草稿**，接着往下填标题/简介/封面 = 改错稿件，
//     而且平台照样报 `ok:true`（2026-09-24 实测踩到：它把文案填进了旧草稿还显示成功）。
//     宁可报失败，也不能悄悄改错别人的稿子。
async function biliDismissPending(page) {
	const tip = page.locator('div[class*="entrance-tip"]').first();
	if (!await tip.isVisible().catch(() => false)) return false;
	// 把提示原文里的数量读出来（「本地浏览器存在 N 个未提交的视频」）。
	// N 是判断「到底是不是它在挡流程」的**关键变量**：`fill` 模式跑一次就攒一条，
	// 攒得越多越容易出问题。虽然 info 不落盘（jobs.json 只存 warn），但控制台日志面板里
	// 看得见，可以和「表单有没有出来」对着看——下次再出问题就有相关性数据了。
	const raw = await tip.innerText().catch(() => '');
	const n = (String(raw).match(/存在\s*(\d+)\s*个/) || [])[1];
	const clicked = await clickFirstVisible(page, [
		'div[class*="entrance-tip"] >> text=不用了',
		'div[class*="entrance-tip"] >> text=关闭',
		'text=不用了',
	], {timeout: 4000});
	if (!clicked) {
		log.warn('B站 页面有「未提交的视频」提示，但「不用了」没点到（没找到该按钮，或找到了但被浮层挡住）——可能影响后续填单');
		return false;
	}
	// ⚠⚠ 2026-10-09 新增**接收层判据**（铁律 6：判据分两层）。`click()` 没抛错 ≠ 提示真的关掉了。
	//   旧代码在这里直接 `log.info('已点关掉')` —— 一旦点击没生效（假成功），日志里只剩一条
	//   **不落盘**的 info，与「页面上压根没这个提示」**无法区分**。
	//   取证结论（2026-10-09，读 `.session/jobs.json` 全部 50 条任务 / 126 条 warn）：
	//   「未提交 / 不用了 / entrance-tip」关键词**命中 0 条** → 这条信息**从来没被记下来过**，
	//   这正是「B站 表单为什么出不来」查了多轮仍无结论的原因（§B-13）。
	//   → 必须**回读**：提示真的消失才算关掉；没消失就 warn（**落盘**，下次有迹可查）。
	// ⚠ 用**轮询**而不是「睡固定秒数再判死」：消失有动画/重渲染延迟，固定时刻一次判死会**误报**
	//   （把「消失得慢」当成「没关掉」——又是一条假告警）。
	let gone = false;
	for (let i = 0; i < 8 && !gone; i++) {
		gone = !(await tip.isVisible().catch(() => false));
		if (!gone) await sleep(500);
	}
	if (!gone) {
		log.warn(`B站 点了「不用了」但提示仍在（N=${n || '?'}）——点击没生效，可能影响后续填单（新视频的编辑表单可能 90 秒都出不来）`);
		return false;
	}
	log.info(`B站 提示「本地浏览器存在${n ? ' ' + n + ' ' : ' '}个未提交的视频」→ 已点「不用了」关掉`
		+ '（**回读确认提示已消失**；= 放弃这些草稿，它们只存在浏览器本地，账号后台里看不到）');
	return true;
}

async function bilibiliCover(page, {main169, extra43}) {
	if (!main169 && !extra43) { log.info('B站封面：没有可用的封面图，跳过'); return 0; }

	// ① 开编辑器。入口有**两种形态**：
	//    · 封面槽是**空态**时 → `div.cover-empty-pill` / `span.add-text`「添加封面」（2026-09-24 实测 dump 到）；
	//    · 封面槽**已经有图**时（B站 自动生成了推荐封面，或上一次已经设过）→ 上面的入口消失，
	//      封面区变成「系统默认选中第一张为封面，以下为更多封面推荐」。此时入口是
	//      **hover 缩略图后显形的 `span.edit-text`「封面设置」**
	//      （`div.cover-slot > div.cover-img > span.edit-text`；不 hover 时 box 是 **0x0**，
	//       和抖音「编辑封面」同一个套路）。
	//    ⚠ 第二条 hover 路子**尚未在真机验证**（今天的小测试文件不会触发 B站 生成推荐封面），
	//      它是「主路径失败时才走」的兜底，**不会影响已验证的正常路径**。若哪天命中它却仍失败，
	//      看 warn 里的 dump 文件再修。
	let opened = await clickFirstVisible(page, [
		'span.add-text:has-text("添加封面")',
		'div[class*="cover-empty-pill"]',
		'text=添加封面',
		'text=更换封面',
		'text=更改封面',
		'text=封面设置',
		'text=编辑封面',
	]);
	// 兜底 A：直接点封面缩略图本体（B站自动生成推荐封面后，入口常是缩略图本身）
	if (!opened) {
		try {
			const img = page.locator('div[class*="cover-slot"] div[class*="cover-img"], div[class*="cover-slot"] img').first();
			if (await img.count().catch(() => 0)) {
				let clicked = false;
				try { await img.click({ timeout: 4000 }); clicked = true; } catch {}
				await sleep(1500);
				if (clicked) {
					opened = true;   // 点击成功即视为已打开（编辑器 className 不稳定，不再强依赖检测）
					log.info('B站封面：点封面缩略图尝试打开编辑器');
				}
			}
		} catch { /* ignore */ }
	}
	if (!opened) {
		const slot = page.locator('div[class*="cover-slot"]').first();
		if (await slot.count().catch(() => 0)) {
			await slot.hover({timeout: 4000}).catch(() => {});   // hover **槽位容器**，不是文字标签
			await sleep(600);
			opened = await clickFirstVisible(page, [
				'span[class*="edit-text"]',
				'div[class*="cover-img"] span[class*="edit-text"]',
				'text=封面设置',
			], {timeout: 3000});
			if (opened) log.info('B站封面：走「hover 缩略图 → 封面设置」这条兜底入口开的编辑器');
		}
	}
	if (!opened) {
		// 现场文件名带时间戳：写死名字的话，**下一次运行就把它覆盖了**（同下面上传失败处，
		// 2026-09-24 实测被坑过一次）。同时把路径写进 warn —— 用户/agent 才知道去哪儿看。
		const cstamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
		await dumpFieldCandidates(page, 'bilibili-cover-' + cstamp);
		log.warn(`B站封面：没找到封面编辑入口（封面槽可能已有图）——请手动设置：${main169 || extra43}`
			+ `（现场已存 ${path.join(os.tmpdir(), 'pp-dom-bilibili-cover-' + cstamp + '.json')}）`);
		return 0;
	}
	await sleep(2200);   // 等弹窗渲染

	// ② 两个槽位各塞一张。**顺序有讲究**：先 4:3（首页推荐，观众第一眼看到的），再 16:9。
	//
	// ⚠ 2026-09-24 **实测修正选择器**（旧选择器永远匹配不到，封面因此从来没传上去过）：
	//   旧代码找 `div[class*="ratio_4_3"] input[type="file"]` / `div[class*="ratio_16_9"] …`。
	//   `ratio_4_3` / `ratio_16_9` 这两个 class **确实存在**，但长在这两个元素上：
	//     · div.cover-editor-panel-canvas-empty.ratio_4_3     ← 画布（空态）
	//     · div.sync.ratio_4_3.sync-checkbox-wrapper          ← 「双比例同步改动」复选框
	//   ——**它们里面都没有 file input**，所以 `div[class*="ratio_4_3"] input` 恒为 0 命中。
	//   （注意：这两个 class 只在**封面编辑器打开时**才在页面上；编辑器关着时整页找不到，
	//     别据此得出「整页没有 ratio_*」的结论——第一版注释就是这么写错的。）
	//
	//   真实结构（编辑器打开时落盘，见 /tmp/pp-bili-cover3.log）：
	//     div.cover-editor.bcc-dialog__wrap
	//      └ div.cover-editor-panel                521x704
	//         ├ div.cover-editor-panel-canvas-empty.ratio_4_3 / .ratio_16_9   ← 两个画布
	//         ├ input[type=file][accept="image/png, image/jpeg"] ×3（0x0，都在面板内）← **入口在这**
	//         └ div.cover-editor-button.cover-editor-content-right-bottom
	//            ├ div.button.button            90x40 「取消」
	//            └ div.button.submit.button     90x40 「完成」   ← **真正的完成按钮**
	//   塞完图后会出现裁剪 UI（`div.crop-mask-*` + `div.crop-box-fixed`）→ 必须点上面那个
	//   `div.button.submit` 才算应用。实测用 `text=完成` 去点是**点不动的**（点完面板仍开着、槽位仍空态）。
	const SLOT_INPUT = [
		'div.cover-editor-panel input[type="file"][accept*="image"]',
		'div.cover-editor-panel-select-item input[type="file"]',
		'div.cover-editor input[type="file"][accept*="image"]',
		// 旧选择器留作兜底（万一 B站 哪天把 input 挪进 ratio_ 容器）
		'div[class*="ratio_4_3"] input[type="file"]',
		'div[class*="ratio_16_9"] input[type="file"]',
	];
	// ⚠️ 2026-11-24 按用户拍板重写：B站 封面编辑器**只认一张源图**，
	//    4:3 与 16:9 两个槽位都是从这一张图按中心裁出来的（蓝框 pointer-events:none、
	//    其实是 Fabric canvas 底图在动）。所以不再传两张图、也不去拖裁切框。
	//    正确做法：传一张「4:3 安全区」的 16:9 图 —— 完整构图放在画面正中 75%，
	//    两侧用模糊底色补齐。B站 默认中心裁 4:3 正好框住完整构图，两个比例一次成型。
	//    （封面源文件：cover-bili-safe16x9.png → covers/bilibili.jpg）
	const plan = [
		{file: main169, tab: '个人空间', label: 'B站单源图 16:9（含 4:3 安全区）'},
	];
	// 取消同步后改过 4:3，B站 会弹「检测到个人空间封面（16:9）未修改，是否同步」。
	// 一律点「不同步，手动编辑」，保住我们独立上传的 16:9 图。
	const dismissSyncDialog = async () => {
		try {
			const hit = await clickFirstVisible(page, [
				'button:has-text("不同步，手动编辑")',
				'div[role="dialog"] button:has-text("不同步")',
				'text=不同步，手动编辑',
			], {timeout: 2500});
			if (hit) log.ok('B站：已点「不同步，手动编辑」，保留独立 16:9 封面');
		} catch {}
	};
	await dismissSyncDialog();
	let ok = 0;
	for (const step of plan) {
		if (!step.file) { log.warn(`${step.label}：没提供对应比例的源图，跳过（控制台里补一张即可）`); continue; }
		// 先切到对应比例的编辑项（两个比例共用一个 input，必须切；不存在就算了，不影响主流程）
		await clickFirstVisible(page, [
			`div.cover-editor-panel-select-item:has-text("${step.tab}")`,
			`div.cover-editor-panel-select-item:has-text("${step.tab}封面")`,
		], {timeout: 2500});
		await sleep(900);
		// 走 preferInput：隐藏 input 直塞（不点按钮、不等系统文件框）。
		// confirms 传空——「完成」留到最后统一点，避免第一个槽位就把弹窗关了。
		const done = await uploadCover(page, {
			file: step.file,
			preferInput: SLOT_INPUT,
			triggers: [],
			confirms: [],
			label: step.label,
		});
		if (done) ok++;
		await sleep(1600);   // 等裁剪预览渲染
	}

	// ②b 2026-11-25 按用户拍板：原图不动、不缩图、不做安全区图，直接拖 canvas 底图选裁剪区域。
	//    实测（probe_drag）：在 4:3 页把 upper-canvas 向右拖 40px，标题「Anthropic」完整露出，
	//    猫被切一半（用户明确说可以接受）。蓝框 pointer-events:none，拖的是 Fabric 底图。
	try {
		await clickFirstVisible(page, ['div.cover-editor-panel-select-item:has-text("首页推荐")'], {timeout: 2500});
		await sleep(800);
		const cv = page.locator('div.cover-editor-panel-canvas-image.editor_4_3 canvas.upper-canvas').first();
		const bb = await cv.boundingBox({timeout: 3000});
		if (bb) {
			const cx = bb.x + bb.width / 2, cy = bb.y + bb.height / 2;
			await page.mouse.move(cx, cy);
			await page.mouse.down();
			await page.mouse.move(cx + 40, cy, {steps: 12});
			await page.mouse.up();
			log.ok('B站 4:3：底图已右移 40px，标题完整露出（猫切一半）');
		} else log.warn('B站 4:3：没找到 canvas，跳过拖图');
	} catch (e) { log.warn('B站 4:3 拖图失败：' + e.message); }

	// ③ 统一点面板右下角的「完成」——**必须用精确选择器**。
	//    实测 `text=完成` 会点到别的元素：点完面板仍然开着、封面槽仍是空态（静默失败）。
	const finished = await clickFirstVisible(page, [
		'div.cover-editor-button div.button.submit',
		'div.cover-editor-button.cover-editor-content-right-bottom div.button.submit',
		'div[class*="cover-editor-button"] div[class*="submit"]',
	]);
	if (!finished) log.warn('B站封面：没点到「完成」（没找到该按钮，或找到了但被浮层挡住）——图片已送入，请手动点完成');
	await dismissSyncDialog();
	await sleep(2500);

	// ④ 回读校验：封面槽位不该还是「添加封面」空态。
	//    这一步是必须的——「点了完成但封面没生效」正是本项目反复踩的静默失败。
	const stillEmpty = await hasVisible(page, 'div[class*="cover-empty"]');
	if (stillEmpty) {
		log.warn(`B站封面：送入 ${ok} 张、也点了「完成」，但槽位仍是空态（还显示「添加封面」）——请人工核对：${main169 || ''} ${extra43 || ''}`);
		return ok;
	}
	log.ok(`B站封面：${ok}/2 个槽位已提交，且槽位已非空态（请人工核对裁剪效果）`);
	return ok;
}

// ─── 视频号封面：两张卡片、各自开弹窗上传 ──────────────────────────
// 2026-10-08 **真机落盘实测**（/api/dom 抓的，不是猜的；控制台停在
// channels.weixin.qq.com/platform/post/create 的发布页上抓的）：
//
//   div.cover-preview-wrap [544x98]
//    ├ div.vertical-cover-wrap.img-popover-wrap      ← 卡片1「个人主页卡片 / 3:4」
//    │   └ div.vertical-img-wrap
//    │      ├ img.vertical-img-size
//    │      └ div.edit-btn.edit-btn-zIndex  «编辑»
//    ├ div.horizon-cover-wrap.img-popover-wrap       ← 卡片2「分享卡片 / 4:3」
//    │   └ div.horizon-img-wrap
//    │      ├ img.horizon-img-size
//    │      └ div.edit-btn                  «编辑»
//    └ div.edit-cover-dialog-container               ← **两张卡片共用同一个弹窗**
//        └ div.finder-common-dialog.edit-cover-dialog
//           └ div.weui-desktop-dialog__wrp           ← 开关判据：有尺寸=开、0x0=关
//              └ div.weui-desktop-dialog
//                 ├ h3.weui-desktop-dialog__title    «编辑个人主页卡片» / «编辑分享卡片»
//                 ├ div.sub-title                    «将会用在视频号个人主页» / «将会用在朋友圈、聊天等场景»
//                 ├ div.cover-set-wrap
//                 │  ├ div.crop-area > div.cover-croppie vertical|horizon   ← 裁剪方向
//                 │  └ div.cover-control-wrap > div.video-cover-wrap
//                 │     └ div.cover-slider-wrap > div.single-cover-uploader-wrap
//                 │        └ input[type=file][accept="image/jpeg,image/jpg,image/png"]  ← 上传入口（display:none）
//                 └ div.cover-set-footer
//                    ├ div.weui-desktop-btn_wrp.cancel > button «取消»
//                    └ div.weui-desktop-btn_wrp        > button.weui-desktop-btn_primary «确认»
//
// ⚠ 三个**决定性事实**（都来自真机落盘，不是推断）：
//   ① 弹窗是**共用的那一个**（全页 `div.edit-cover-dialog-container` 只有 1 个），
//      标题与裁剪方向随「点的是哪张卡片的编辑」而变。所以**必须回读标题 + croppie 方向**：
//      一旦串了模式就会把 3:4 的图塞进分享卡片 —— 塞错槽位且不报错，正是 §B 静默失败。
//   ② 弹窗**关闭时 DOM 依然在**（标题文字都还在，只是整棵树 0x0）。
//      所以「等标题出现」**不能**当开关判据（它永远在）——要等 `weui-desktop-dialog__wrp`
//      **真的有尺寸**。这与本项目反复踩的「`waitForSelector` 默认等 visible」是同一枚硬币的两面：
//      那边是「要 attached 却默认等 visible」，这边是「要 visible 却容易被"在不在"骗到」。
//   ③ 弹窗内那个 input 是 `display:none`（落盘 0x0）→ 只能走 `uploadCover` 的 `preferInput`
//      （它内部用 `firstAttached`，不要求可见）。
//   ④ **卡片上的「编辑」按钮会被 hover 气泡吃掉**（2026-10-08 真机试出来的）：
//      这两张卡片是 `img-popover-wrap`，鼠标一停上去就弹 `div.ant-popover-inner`
//      （「使用此素材作为封面？」 + `img.recommend-img-vertical` + 「直接编辑」/「使用素材」）。
//      此时点卡片上的「编辑」**点不动**（弹窗不开），而气泡里的「直接编辑」**是同一个入口**、
//      点它就能开出裁剪弹窗。所以下面「先点编辑 → 不成就走气泡」是**实测出来的两步**，不是保险起见。
//      ⚠ 别用 `card.hover()` 去「让编辑按钮显形」——那个按钮一直是可见的（落盘 74x18 / 128x18），
//        多 hover 一下反而把气泡引出来，正是本次真机失败的**直接原因**。
//
// 槽位来源（用户 2026-10-08 口径）：
//   个人主页卡片 ← 控制台的 **3:4** 封面（主图 shipinhao.jpg）
//   分享卡片     ← 控制台的 **16:9** 封面，按平台尺寸 4:3 **从左边**裁切
//                  （covers.mjs 生成，extras 里 key='s' → shipinhao-s.jpg）
// 「这个「编辑」按钮**现在真的点得到**吗」——按**中心点命中测试**回答，不是按「元素在不在」。
//
// 为什么需要它（2026-10-08 真机失败 jobId f9ca6b78）：视频号个人主页卡片的「编辑」点了两次
//   （普通 + force）弹窗都没开，而**紧接着的分享卡片一次就成**。选择器是同一套、同一份代码
//   → 说明不是「找不到」，而是**时机**：封面区刚 `attached`（视频可能还在转码）时，
//   按钮上可能压着遮罩/提示浮层，点击落到浮层上 —— 不报错、什么也不发生，又一种静默失败。
//   旧判据（`card.count()>0`、按钮有 box）只证明「元素在」，**分不出「点得到 / 点不到」**。
//   `elementFromPoint` 是唯一能直接回答「这个坐标上接事件的是谁」的办法，
//   而且失败时能**报出挡路的是谁**（决定性事实），不用事后猜（§B）。
//
// 返回 {ok, why, blocker, btn, at}；`ok=false` 时 `blocker` 就是压在上面的那个元素。
async function hitTestEditBtn(page, cardSel) {
	try {
		return await page.evaluate((sel) => {
			const desc = (e) => e ? (e.tagName.toLowerCase()
				+ (typeof e.className === 'string' && e.className ? '.' + String(e.className).trim().split(/\s+/).slice(0, 3).join('.') : ''))
				: '(null)';
			const card = document.querySelector(sel);
			if (!card) return {ok: false, why: 'no-card'};
			const btn = card.querySelector('div.edit-btn');
			if (!btn) return {ok: false, why: 'no-btn'};
			const r = btn.getBoundingClientRect();
			if (!(r.width > 0 && r.height > 0)) return {ok: false, why: 'btn-zero-box', btn: desc(btn)};
			const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
			const el = document.elementFromPoint(x, y);
			// 「命中」= 点到的就是按钮本身、按钮的后代，或按钮的祖先（按钮是文字 div，里面的文本节点会命中它）
			const ok = !!el && (el === btn || btn.contains(el) || el.contains(btn));
			return {ok, why: ok ? 'ok' : 'covered', blocker: ok ? '' : desc(el), btn: desc(btn), at: `${x},${y}`};
		}, cardSel);
	} catch (e) {
		return {ok: false, why: 'eval-failed', blocker: e.message};
	}
}

// 用 DOM 的 `el.click()` 点按钮 —— **完全不移动鼠标**。
// 为什么不用鼠标点：这两张卡片是 `img-popover-wrap`，鼠标一移到卡片上就弹 ant 气泡，
//   气泡会把点击吃掉（2026-10-08 真机踩过，见上面注释④）。`el.click()` 只派发一个 click
//   事件、指针一动不动 → 从根上绕开气泡这一层；React 的 onClick 挂在根节点、冒泡能收到。
// 另外一个副作用正是我们要的：它**不受命中测试约束**（不发指针事件），
//   所以「按钮被一层遮罩盖住」这种情况下，它反而能把点击送进去。
async function domClickEditBtn(page, cardSel) {
	try {
		return await page.evaluate((sel) => {
			const card = document.querySelector(sel);
			const btn = card && card.querySelector('div.edit-btn');
			if (!btn) return false;
			btn.click();
			return true;
		}, cardSel);
	} catch { return false; }
}

async function shipinhaoCovers(page, {profile34, share43}) {
	const plan = [
		{card: 'div.vertical-cover-wrap', hint: '个人主页卡片', file: profile34,
			titleWant: '编辑个人主页卡片', cropWant: 'vertical', label: '视频号个人主页卡片 3:4'},
		{card: 'div.horizon-cover-wrap', hint: '分享卡片', file: share43,
			titleWant: '编辑分享卡片', cropWant: 'horizon', label: '视频号分享卡片 4:3（16:9 源图左裁）'},
	];
	let ok = 0;
	for (const step of plan) {
		if (!step.file) {
			log.warn(`${step.label}：没有对应的封面图，跳过（控制台里补一张 16:9 就能生成分享卡片图）`);
			continue;
		}
		// ① 点**这张卡片自己的**「编辑」按钮（不是按文字找「编辑」——两张卡片各有一个，会点错）
		const card = page.locator(step.card).first();
		if (!(await card.count().catch(() => 0))) {
			log.warn(`${step.label}：页面上没有「${step.hint}」卡片（视频可能还没传完、封面区还没渲染）——请手动设置：${step.file}`);
			continue;
		}
		// ⓐ 先确保**上一个弹窗已经关干净**。
		//   共用弹窗没关的话：① 会串到另一张卡片上；② 下面「等弹窗可见」会**立刻通过**
		//   —— 等于这条判据根本没起作用（「判据在错误的前提下恒为真」）。
		const wrp = page.locator('div.edit-cover-dialog-container div.weui-desktop-dialog__wrp').first();
		if (await wrp.isVisible().catch(() => false)) {
			log.warn(`${step.label}：处理这张卡片前弹窗还开着（上一张没关干净）——先点「取消」关掉再继续`);
			await clickFirstVisible(page, ['div.edit-cover-dialog-container div.cover-set-footer div.weui-desktop-btn_wrp.cancel button']);
			const closed0 = await wrp.waitFor({state: 'hidden', timeout: 8000}).then(() => true, () => false);
			if (!closed0) {
				log.warn(`${step.label}：弹窗关不掉，为避免把图塞进另一张卡片，本次跳过（请手动设置：${step.file}）`);
				continue;
			}
		}
		// ⓑ 点**这张卡片自己的**「编辑」按钮（不是按文字找「编辑」——两张卡片各有一个，会点错）。
		//
		// ⚠ 2026-10-08 真机失败（jobId f9ca6b78）后重写成**带命中测试的三轮重试**。
		//   现场：个人主页卡片的「编辑」点了两次（普通 + force）弹窗都没开，
		//   而紧接着的分享卡片**一次就成** → 同一份代码、同一套选择器，差别只在**时机**
		//   （封面区刚 attached 时视频可能还在转码，按钮上压着东西）。
		//   旧写法「点一次 + 等 5 秒 + 放弃」把这种情况记成一句笼统的「弹窗没开出来」，
		//   **没说清为什么**，事后只能猜 —— 正是 §B 要防的那种告警。
		//   现在：每轮先做**命中测试**（顺带拿到「挡路的是谁」），再按三条路依次尝试，
		//   三条都不成就等一会儿重来；全败时把命中测试的结果当**决定性事实**写进告警。
		const cardSel = step.card;
		let opened = false, how = '', hit = null, blockedSeen = '';
		for (let attempt = 1; attempt <= 3 && !opened; attempt++) {
			// 每轮先把鼠标挪开：卡片是 `img-popover-wrap`，鼠标停在上面会让 hover 气泡一直挂着
			// （真机实测：跑完之后气泡还挂在那儿）。
			await page.mouse.move(2, 2).catch(() => {});
			await card.scrollIntoViewIfNeeded().catch(() => {});
			hit = await hitTestEditBtn(page, cardSel);
			if (!hit.ok && hit.blocker && !blockedSeen) blockedSeen = `${hit.blocker}（${hit.why}）`;
			// ① DOM 点击：**不动鼠标** → 不会引出 hover 气泡；且不受遮罩的命中约束
			await domClickEditBtn(page, cardSel);
			opened = await wrp.waitFor({state: 'visible', timeout: 2500}).then(() => true, () => false);
			if (opened) { how = 'DOM 点击'; break; }
			// ② 真鼠标点击（含 force 兜底）
			const btn = card.locator('div.edit-btn').first();
			try {
				await btn.click({timeout: 2000});
			} catch {
				await btn.click({force: true, timeout: 2000}).catch(() => {});
			}
			opened = await wrp.waitFor({state: 'visible', timeout: 2000}).then(() => true, () => false);
			if (opened) { how = '鼠标点击'; break; }
			// ③ 兜底：卡片是 `img-popover-wrap`，鼠标一停上去就弹 ant 气泡
			//    （`div.ant-popover-inner` → 「使用此素材作为封面？」 + img.recommend-img-vertical
			//      + 「直接编辑」/「使用素材」），它会把点「编辑」的那一下吃掉 → 弹窗开不出来。
			//    真机实测（2026-10-08）：**气泡里的「直接编辑」就是同一个入口**，点它能开出裁剪弹窗。
			//    ⚠ 这条是现场试出来的，不是推测：同一张卡片，先点「编辑」不动，点「直接编辑」立刻就开了。
			await card.hover({timeout: 2500}).catch(() => {});
			await sleep(700);
			// ⚠ 要点**里面那个 `<button>`**，不是外层包裹 `div.btn-directly-edit`。
			//   真机落盘结构是 `div.weui-desktop-btn_wrp.btn-directly-edit > button`（100x32），
			//   事件挂在 button 上；点外层 div 的中心**不一定会落在 button 上**，点了没反应。
			//   （同 `confirmCover` 里「确认」按钮的形态，也同 /api/shot 实测点中「直接编辑」的那条路。）
			const popBtn = page.locator('div.ant-popover-inner div.btn-directly-edit button').first();
			const popWrap = page.locator('div.ant-popover-inner div.btn-directly-edit').first();
			const target = (await popBtn.count().catch(() => 0)) ? popBtn : popWrap;
			if (await target.count().catch(() => 0)) {
				try {
					await target.click({timeout: 3000});
				} catch {
					await target.click({force: true, timeout: 3000}).catch(() => {});
				}
				opened = await wrp.waitFor({state: 'visible', timeout: 2500}).then(() => true, () => false);
				if (opened) { how = 'hover 气泡里的「直接编辑」'; break; }
			}
			await page.mouse.move(2, 2).catch(() => {});
			await sleep(1200);   // 等页面稳定（转码 / 渲染）再重来一轮
		}
		if (!opened) {
			log.warn(`${step.label}：试了 3 轮（DOM 点击 / 鼠标点击 / hover 气泡里的「直接编辑」），裁剪弹窗都没开出来——跳过自动上传，请手动设置：${step.file}。`
				+ `决定性事实：最后一轮命中测试 → ${hit?.ok
					? '「编辑」按钮**点得到**（中心点上就是它），但三种点法都没让它有反应'
					: `「编辑」按钮被「${hit?.blocker}」挡住（${hit?.why}，中心点 ${hit?.at}）`}`);
			continue;
		}
		// 命中测试说「被挡住」却还是开出来了 → 说明有浮层压着，必须留痕：
		// 这次是靠 DOM 点击绕过去的，下一次未必绕得过去（§B：兜底要变成可见的告警）。
		if (blockedSeen) {
			log.warn(`${step.label}：打开弹窗时「编辑」按钮被「${blockedSeen}」挡着，已用 DOM 点击绕过并成功打开——`
				+ `说明页面上有没关掉的浮层（转码提示 / 引导气泡），**请人工核对这张封面是否真的生效**`);
		}
		if (how !== 'DOM 点击') log.info(`${step.label}：用「${how}」开出了裁剪弹窗`);
		// ③ **回读弹窗身份**：标题 + croppie 方向。共用弹窗串了模式就会塞错卡片（且不报错）。
		const id = await page.evaluate(() => {
			const dlg = document.querySelector('div.edit-cover-dialog-container');
			return {
				title: (dlg?.querySelector('h3.weui-desktop-dialog__title')?.textContent || '').trim(),
				crop: String(dlg?.querySelector('div.cover-croppie')?.className || ''),
			};
		}).catch(() => ({title: '', crop: ''}));
		if (id.title && !id.title.includes(step.titleWant)) {
			log.warn(`${step.label}：弹窗开的是「${id.title}」，不是「${step.titleWant}」——为避免塞错卡片，本次跳过（请手动设置：${step.file}）`);
			await clickFirstVisible(page, ['div.edit-cover-dialog-container div.cover-set-footer div.weui-desktop-btn_wrp.cancel button']);
			await sleep(1000);
			continue;
		}
		if (id.crop && !new RegExp(step.cropWant, 'i').test(id.crop)) {
			log.warn(`${step.label}：弹窗裁剪方向是「${id.crop}」（预期含「${step.cropWant}」）——仍继续，但请人工核对：${step.file}`);
		}
		// ④ 塞文件。按钮**不交给 uploadCover 点**（confirms 留空）——因为塞完之后可能还会
		//    弹一个「裁剪封面图」小弹窗挡在中间，要先点掉它，再点外层「确认」。
		const sent = await uploadCover(page, {
			file: step.file,
			preferInput: [
				'div.edit-cover-dialog-container div.single-cover-uploader-wrap input[type="file"]',
				'div.edit-cover-dialog-container div.cover-control-wrap input[type="file"]',
			],
			triggers: [],
			confirms: [],
			label: step.label,
		});
		if (!sent) { log.warn(`${step.label}：没能把文件交给弹窗里的上传入口，请手动设置：${step.file}`); continue; }
		// ④-a 可能再弹一个「裁剪封面图」小弹窗（在 single-cover-uploader-wrap 里面），先点掉
		const nested = await clickFirstVisible(page, [
			'div.edit-cover-dialog-container div.single-cover-uploader-wrap div.finder-common-dialog button.weui-desktop-btn_primary',
			'div.edit-cover-dialog-container div.single-cover-uploader-wrap div.finder-common-dialog button:has-text("确定")',
		], {timeout: 4000});
		if (nested) await sleep(1200);
		// ④-b 再点外层「确认」（**不是「确定」**——真机落盘里就是「取消」+「确认」）
		const confirmed = await clickFirstVisible(page, [
			'div.edit-cover-dialog-container div.cover-set-footer div.weui-desktop-btn_wrp:not(.cancel) button',
			'div.edit-cover-dialog-container button.weui-desktop-btn_primary',
		], {timeout: 5000});
		if (!confirmed) {
			log.warn(`${step.label}：没点到弹窗里的「确认」（没找到该按钮，或找到了但被浮层挡住）——文件已送入，请手动点确认：${step.file}`);
			continue;
		}
		ok++;
		// ⑤ 等弹窗关干净再处理下一张（共用弹窗，不关就会串到另一张卡片上）
		const closed = await wrp.waitFor({state: 'hidden', timeout: 12000}).then(() => true, () => false);
		if (!closed) log.warn(`${step.label}：点了「确认」但弹窗没关——请人工核对封面是否真的生效（若没有，手动设置：${step.file}）`);
		// 把鼠标挪开：卡片是 `img-popover-wrap`，鼠标停在上面会让 hover 气泡一直挂着，
		// 下一步点另一张卡片时可能又被吃掉一次。
		await page.mouse.move(2, 2).catch(() => {});
		await sleep(1200);
	}
	if (ok) log.info(`视频号封面：${ok}/2 张卡片已自动上传（个人主页 3:4 + 分享卡片 4:3）——请人工核对裁剪效果`);
	return ok;
}

// 从 core 传下来的 covers 对象里取图：主图 + 两个附加图（key='h' / key='s'）。
// ⚠ 别按 c34/c169 去理解 `h`/`s`——各平台含义不同：
//   抖音的 h = 「横封面 4:3」；B站的 h = 「首页推荐封面 4:3」；视频号的 s = 「分享卡片 4:3」。
//   三者都是 1440×1080，但**是三个不同的槽位**，不要互相顶替。
// 返回 {main, h, s}——**不要再用 c34/c169 这种「按比例命名」的别名**：
//   2026-09-13 真 bug：B站调用点写了 `main169: c169 || main`，而 c169 其实是 4:3 的 h——
//   extras 一旦正常传到，4:3 图会同时塞进两个槽位、真正的 16:9 主图反而不传。
//   槽位语义（哪个参数进哪个槽）由各平台调用点自己写清楚。
//
// ⚠ 2026-10-08 扩到三个 key：视频号要**两张不同来源**的封面（个人主页 3:4 用主图、
//   分享卡片 4:3 用 extras 的 key='s'），只认 'h' 的话 s 永远取不到 →
//   分享卡片会被静默跳过（或错用主图），正是本文件反复强调的「宁缺毋滥」要防的事。
function pickCovers(cover, covers) {
	const main = cover || covers?.main || null;
	const extra = (key) => (covers?.extras || [])
		.find((e) => e && typeof e === 'object' && e.key === key)?.path || null;
	return {main, h: extra('h'), s: extra('s')};
}

// 各平台「封面 → 槽位」的映射抽成纯函数（verify_fill ⑦ 组靠它们钉死接线，防止再接反）。
// 语义以 covers.mjs EXTRA_COVER_SPECS 的注释为准：
//   抖音：r34=竖封面3:4（主图 douyin.jpg），r169=横封面4:3（h = douyin-h.jpg）
//   B站：main169=个人空间16:9（主图 bilibili.jpg），extra43=首页推荐4:3（h = bilibili-h.jpg）
//   视频号：profile34=个人主页卡片3:4（主图 shipinhao.jpg），share43=分享卡片4:3（s = shipinhao-s.jpg）
export function douyinSlotPlan(cover, covers) {
	const {main, h} = pickCovers(cover, covers);
	return {r34: main, r169: h};
}
export function bilibiliSlotPlan(cover, covers) {
	const {main, h} = pickCovers(cover, covers);
	return {main169: main, extra43: h};
}
export function shipinhaoSlotPlan(cover, covers) {
	const {main, s} = pickCovers(cover, covers);
	return {profile34: main, share43: s};
}

export const platforms = {
	// ─────────────── 小红书 ───────────────
	xiaohongshu: {
		primaryText: (s) => [s.title, s.body].filter(Boolean).join('\n\n'),
		async fillArticle(page, s, {images = []} = {}) {
			for (const tg of ['text=写长文', 'text=长文']) {
				const el = page.locator(tg).first();
				if (await el.count().catch(() => 0)) { await el.click({timeout: 3000}).catch(() => {}); await sleep(1500); break; }
			}
			const hasEditor = await page.locator('.tiptap, .ql-editor, div[contenteditable="true"]').count().catch(() => 0);
			if (hasEditor) {
				log.info('按长文编辑器填写…');
				await fillBestEffort(page, ['input[placeholder*="标题"]', 'input[placeholder*="填写标题"]'], s.title || '', {label: '长文标题'});
				await fillBestEffort(page, ['.tiptap', '.ql-editor', 'div[contenteditable="true"]'], s.body || '', {label: '长文正文'});
				return;
			}
			for (const tg of ['text=上传图文', 'text=图文']) {
				const el = page.locator(tg).first();
				if (await el.count().catch(() => 0)) { await el.click({timeout: 3000}).catch(() => {}); await sleep(1500); break; }
			}
			if (images.length) {
				try {
					const inp = page.locator('input[type="file"][accept*="image"]').first();
					await inp.setInputFiles(images.slice(0, 9), {timeout: 15000});
					await sleep(3000);
				} catch (e) { log.warn('图片上传失败：' + e.message + '（请手动上传，文案在剪贴板）'); }
				await fillBestEffort(page, ['div[contenteditable="true"]', 'textarea[placeholder*="描述"]'], [s.title, s.body].filter(Boolean).join('\n'), {label: '图文文案'});
				return;
			}
			log.warn('未识别到编辑器/上传入口——正文已复制剪贴板，请手动切标签粘贴');
		},
		async fill(page, s, {video, cover, draft}) {
			log.info('上传视频中（大文件请耐心等进度条走完）…');
			await uploadFile(page, video);
			await sleep(4000);
			await fillBestEffort(page, ['input[placeholder*="标题"]', 'input[placeholder*="填写标题"]'], s.title || '', {label: '标题'});
			await fillBestEffort(page, ['.ql-editor', 'div[contenteditable="true"]', 'textarea[placeholder*="描述"]'], s.body || '', {label: '正文'});
			if (cover) await uploadCover(page, {file: cover, triggers: ['div.noCover.uploadCover', 'text=编辑封面', 'text=更换封面', 'text=选择封面', 'text=设置封面', 'text=上传封面'], confirms: ['保存', '完成', '确定'], label: '小红书 3:4 封面'});
		if (draft) {
			// ⚠️ 小红书使用 Custom Web Component <XHS-PUBLISH-BTN>，
			// 「暂存离开」/「发布」两个按钮的文本完全封装在其 Shadow DOM 内。
			// 标准 Playwright 选择器（getByRole/getByText/CSS/querySelectorAll）全部无法穿透。
			// 解决方案：定位该自定义元素 → 点击其左半部分（暂存离开）或右半部分（发布）。
			try {
				// 大视频需等上传完成再点「暂存离开」，否则草稿里视频可能没传完。
				// 信号：页面出现"重新上传"=视频已传完；或已无"上传中/处理中"文本=不在上传中。
				for (let i = 0; i < 48; i++) { // 最多 ~4 分钟
					const state = await page.evaluate(() => {
						const txt = document.body.innerText || '';
						return {
							uploading: /上传中|处理中|解析中|转码中/.test(txt) && !txt.includes('重新上传'),
							ready: txt.includes('重新上传'),
						};
					}).catch(() => ({uploading: false, ready: false}));
					if (state.ready || !state.uploading) break;
					await sleep(5000);
				}
				const xhsBtn = page.locator('xhs-publish-btn, XHS-PUBLISH-BTN').first();
				await xhsBtn.waitFor({state: 'attached', timeout: 30000});
				const box = await xhsBtn.boundingBox();
				if (!box) throw new Error('XHS-PUBLISH-BTN 无边界');
				// 左侧 ≈ 暂存离开，右侧 ≈ 发布
				await page.mouse.click(box.x + box.width * 0.25, box.y + box.height / 2);
				await sleep(3000);
				log.ok('已保存草稿（XHS-PUBLISH-BTN 左键）');
			} catch (e) {
				log.warn('保存草稿失败：' + e.message + '，截图留证 → /tmp/xhs_debug.png');
				try { await page.screenshot({path: '/tmp/xhs_debug.png', fullPage: false}); } catch {}
			}
		}
		},
	},

	// ─────────────── 抖音 ───────────────
	douyin: {
		primaryText: (s) => [s.title, s.body].filter(Boolean).join('\n\n'),
		async fillArticle(page, s, {images = []} = {}) {
			log.info('抖音图文模式…');
			for (const tg of ['text=发布图文', 'text=图文']) {
				const el = page.locator(tg).first();
				if (await el.count().catch(() => 0)) { await el.click({timeout: 3000}).catch(() => {}); await sleep(1500); break; }
			}
			if (images.length) {
				try {
					const inp = page.locator('input[type="file"][accept*="image"]').first();
					await inp.setInputFiles(images.slice(0, 9), {timeout: 15000});
					await sleep(4000);
				} catch (e) { log.warn('图片上传失败：' + e.message + '（请手动上传，正文在剪贴板）'); }
			} else { log.warn('未解析到本地图片——抖音图文需要至少 1 张图，请手动补'); }
			await fillBestEffort(page, ['input[placeholder*="标题"]', 'input[placeholder*="填写标题"]'], s.title || '', {label: '图文标题'});
			await fillBestEffort(page, ['div[contenteditable="true"]', '.zone-container', 'textarea'], s.body || '', {label: '图文描述'});
		},
		async fill(page, s, {video, cover, covers, draft}) {
			log.info('上传视频中…');
			await uploadFile(page, video);
			await sleep(5000); // 抖音上传后会跳到编辑页
			// 编辑页结构（2026-09-13 实测，creator.douyin.com/creator-micro/content/post/video）：
			//   标题 input[placeholder="填写作品标题，为作品获得更多流量"]
			//   简介 .zone-container.editor-kit-container.editor.editor-comp-publish（contenteditable）
			await fillBestEffort(page, [
				'input[placeholder*="填写作品标题"]', 'input[placeholder*="标题"]', '.title-input input',
			], s.title || '', {label: '标题', waitMs: 30000});
			await fillBestEffort(page, [
				'div[data-placeholder*="添加作品简介"]',
				'.zone-container[contenteditable="true"]',
				'.editor-kit-container[contenteditable="true"]',
				'.zone-container.editor-kit-container',
				'div[contenteditable="true"]',
			], s.body || '', {label: '简介', waitMs: 30000});
			// 封面：抖音要**两张**（横封面 4:3 + 竖封面 3:4），两个槽位都得单独传
			if (cover || covers) {
				await douyinCovers(page, douyinSlotPlan(cover, covers));
			}
			if (draft) {
				const draftBtn = page.locator('button:has-text("暂存离开")').first();
				if (await draftBtn.count() > 0) {
					await sleep(1000);
					await draftBtn.click();
					await sleep(3000);
					log.ok('已暂存离开');
				} else log.warn('没找到「暂存离开」按钮，请在页面里手动保存');
			}
		},
	},

	// ─────────────── 视频号 ───────────────
	shipinhao: {
		primaryText: (s) => [s.title, s.body].filter(Boolean).join('\n\n'),
		async fill(page, s, {video, cover, covers, draft}) {
			log.info('上传视频中…');
			// 视频号创作者平台为 SPA，首屏 file input 渲染较慢，先等页面稳定再延长等待
			try { await page.waitForLoadState('networkidle', {timeout: 20000}); } catch {}
			let uploaded = false;
			// 2026-09-13 实测（channels.weixin.qq.com/platform/post/create）：
			//   页面上**没有**「上传视频」按钮——上传区是 ant-design 拖拽区
			//   （span.ant-upload-btn < div.ant-upload-drag < div.upload-wrap），
			//   里面挂着一个 accept="video/mp4,video/x-m4v,video/*" 的隐藏 input。
			//   旧代码先等 `text=上传视频` 的 filechooser → 那个文字根本不存在 → 白等 15 秒才回退。
			//   直接塞 input 最快最稳。
			// ⚠ 动手之前先验「视频文件本身在不在」——这是**决定性事实**，而且必须先问。
			//   2026-10-08 复查 14 次失败记录时发现：其中 5 次（含 1 次 video=null）引用的视频文件
			//   根本不存在 / 压根没给。那种情况下 setInputFiles 抛的是 ENOENT，
			//   而下面原来的 `catch {`（**不带错误变量**）把它整个丢掉了 → 日志里只剩 filechooser 的
			//   15 秒超时，写着「上传失败：filechooser 超时」。人会以为是页面改版/选择器失效，
			//   实际是「文件不在」。**报错指错方向比不报错更坏**（§B 静默失败）。
			const g = fileGuard(video, {what: '视频文件'});
			if (!g.ok) {
				log.warn(`视频号：${g.reason}——本次跳过上传，请手动选择。文案仍会照填。`);
			} else try {
				await uploadFile(page, video, {timeout: 30000, prefer: ['input[type="file"][accept*="video"]']});
				uploaded = true;
				log.info('视频文件已交给上传区');
			} catch (e1) {
				// 现在只有「setInputFiles 真的抛异常」（元素在查到与塞入之间被 SPA 重建）才会走到这里。
				// ⚠ 这里以前会去**点 `.ant-upload-drag`** 找 filechooser 兜底 —— 2026-10-08 去掉：
				//   ① 它本来是被「files.length=0 判失败」的**假阴性**触发进来的，那个判据已推翻
				//      （见 lib.mjs uploadFile 里的长注释）；
				//   ② 就算真进来，**在上传进行中去点上传区**只会把正在上传的视频打断
				//      —— 用户报的正是「视频和封面全部上传失败」；
				//   ③ 这个页面上根本没有「上传视频」按钮，上传区就是那个隐藏 input 本身，
				//      点它不会弹出文件选择器（历史日志里 14 次全是「filechooser 超时 15s」），
				//      纯属白等 15 秒、再报一个把人引向错方向的错（§B）。
				log.warn('视频号：把文件交给上传区时出错（' + e1.message + '）——本次不自动重试，请在浏览器里手动选视频。文案仍会照填。');
			}
			if (!uploaded) {
				log.warn('上传未触发，尝试继续填写…');
				// ⚠ 顺手落盘失败现场（2026-10-08 加）。
				//   这一条从 2026-09-24 16:16 起连续 13 次运行全部失败，可历史日志只留一句
				//   「上传失败：filechooser 超时」——看不出页面上到底是什么状态：
				//   表单在不在？有没有「未完成的视频/继续编辑」提示？file input 到底挂上没挂上？
				//   没有现场就只能靠猜（本项目最忌讳这个）。落盘之后，下次失败直接有决定性证据。
				const d = await dumpFieldCandidates(page, 'shipinhao-upload-fail');
				const shot = path.join(os.tmpdir(), 'pp-shot-shipinhao-upload-fail.png');
				await page.screenshot({path: shot}).catch(() => {});
				log.warn(`视频号：失败现场已落盘 → ${d?.file || '(DOM 落盘失败)'} + ${shot}`);
			}
			await sleep(5000);
			// 2026-09-13 实测的真实字段（同一次落盘拿到的，不是猜的）：
			//   短标题 input[placeholder="填写短标题有机会获得更多流量"]（class weui-desktop-form__input）
			//   描述   div.input-editor，属性是 **placeholder="添加描述"**——不是 data-placeholder！
			//          旧候选第一个写的 `div[data-placeholder*="添加描述"]` 必然匹配不到。
			//   注意：这两个字段在**选视频之前就存在**，所以上传慢也不影响填单。
			const shortTitleClean = (() => {
				let t = String(s.title || '').trim()
					.replace(/[，,、！!；;—–\-|｜/\\·•…()（）【】[\]「」『』]/g, ' ')
					.replace(/[^\p{L}\p{N}\s《》“”"：:+?？%℃]/gu, '')
					.replace(/\s+/g, ' ').trim();
				const ch = [...t];
				if (ch.length <= 16) return t;
				let cut = ch.slice(0, 16).join('');
				if (/[A-Za-z0-9]/.test(cut[cut.length - 1] || '') && /[A-Za-z0-9]/.test(ch[16] || '')) {
					const back = cut.replace(/[A-Za-z0-9]+$/, '').trim();
					if ([...back].length >= 4) cut = back;
				}
				return cut.trim();
			})();
			await fillBestEffort(page, [
				'input[placeholder*="填写短标题"]',
				'input[placeholder*="概括视频主要内容"]',
				'input[placeholder*="标题"]',
			], shortTitleClean, {label: '短标题', waitMs: 30000});
			await fillBestEffort(page, [
				'div[placeholder*="添加描述"]',
				'div[data-placeholder*="添加描述"]',
				'.input-editor',
				'div[contenteditable="true"]',
			], s.body || '', {label: '描述', waitMs: 30000});
			// ── 封面（2026-09-13 **落盘实测**重写）──
			// 结构来自「修改描述和封面」弹窗（发布页用的是同一个组件）：
			//   div.cover-control-wrap
			//    └ div.video-cover-wrap
			//       ├ div.cover-slider-wrap > div.slider-wrap.ant-slider   ← 「选视频帧」滑块（00:00…04:18）
			//       └ div.single-cover-uploader-wrap
			//          ├ input[type=file][accept="image/jpeg,image/jpg,image/png"]  ← **真正的上传入口**（display:none）
			//          ├ div.wrap > div.text-wrap  "上传封面"
			//          └ div.finder-common-dialog（预渲染、默认隐藏）→「裁剪封面图」→ 取消/确定
			// ⚠ 要点（2026-10-08 按真机落盘重写）：
			//   ① 旧代码按 `text=更换封面 / 编辑封面 / 设置封面` 找入口——**这些字页面上根本不存在**，
			//      所以视频号封面从来没传上去过。真入口是那个隐藏 input，走 preferInput 直塞。
			//   ② 封面区里其实有**两张卡片**（`div.cover-preview-wrap` 下）：
			//        div.vertical-cover-wrap  「个人主页卡片 / 3:4」 + 自己的 div.edit-btn
			//        div.horizon-cover-wrap   「分享卡片 / 4:3」    + 自己的 div.edit-btn
			//      点各自的「编辑」会开**同一个共用弹窗**（`div.edit-cover-dialog-container`），
			//      标题/裁剪方向随之切换（`cover-croppie vertical` / `horizon`），底部是「取消」+「确认」。
			//      两张卡片要**两张不同来源**的图 → 必须各走一次弹窗，见 `shipinhaoCovers`。
			//   ③ 封面源图按 **3:4（1080×1440）** 出（见 covers.mjs）——
			//      2026-10-08 由用户确认「官方口径就是 3:4」后，从旧的 1:1 改过来的；
			//      旧 1:1 的依据（cr-vp-square）复查时找不到落盘证据，详见 covers.mjs 注释。
			if (cover || covers) {
				// 封面区是**选完视频之后**才渲染的。这里必须把「等不到」当成**决定性事实**报出来，
				// 不能像以前那样 `.catch(()=>{})` 把超时吞掉、再笼统报一句「没找到上传入口」——
				// 那样日志里看不出真正原因（视频没送进去？还在上传转码？页面改版？），事后只能猜（§B）。
				// 顺带这也是**接收层判据**：封面区出现 = 页面确实收下了这个视频。
				// ⚠⚠ 必须显式写 `state:'attached'`（2026-10-08 修）。
				//   `waitForSelector` **默认等 visible**，而这个封面 input 是 `display:none`
				//   （落盘实测 `visible:false`，accept="image/jpeg,image/jpg,image/png"）
				//   → **永远等不到**：每次都白等满 30 秒、然后跳过封面上传。
				//   这就是用户报的「视频号封面总是上传错误」的**直接原因**：
				//   代码**从来没有走到过 `uploadCover`**（封面一次都没传过）。
				//   教训：本项目里凡是「等/查 input」，一律**不能要求可见**
				//   —— lib.mjs 里专门为此写了 `firstAttached`，这里当时漏了。
				const coverReady = await page
					.waitForSelector('div.single-cover-uploader-wrap input[type="file"]', {state: 'attached', timeout: 30000})
					.then(() => true, () => false);
				if (!coverReady) {
					const uploading = await hasVisible(page, '[class*="progress" i], [class*="uploading" i], .ant-progress');
					// 用户报的正是「视频号封面总是上传错误」——失败时落盘现场，别只留一句话。
					const d = await dumpFieldCandidates(page, 'shipinhao-cover-fail');
					const shot = path.join(os.tmpdir(), 'pp-shot-shipinhao-cover-fail.png');
					await page.screenshot({path: shot}).catch(() => {});
					log.warn('视频号封面：等了 30s 封面区（选完视频才渲染）都没出现，跳过自动上传。'
						+ `决定性事实：视频文件${uploaded ? '已交给上传区' : '**没能交给上传区**'}；`
						+ `页面${uploading ? '正在显示上传进度（可能还没传完/还在转码）' : '没有任何上传进度'}。`
						+ `现场已落盘 → ${d?.file || '(DOM 落盘失败)'} + ${shot}。`
						+ `请手动选择：个人主页卡片 ${cover || '(无)'} ；分享卡片 ${shipinhaoSlotPlan(cover, covers).share43 || '(无)'}`);
				} else {
					// 两张卡片、各走一次弹窗（个人主页 3:4 + 分享卡片 4:3）
					await shipinhaoCovers(page, shipinhaoSlotPlan(cover, covers));
				}
			}
			if (draft) {
				const draftBtn = page.locator('button:has-text("保存草稿")').first().or(page.locator('button:has-text("存草稿")').first());
				if (await draftBtn.count() > 0) {
					await sleep(1000);
					await draftBtn.click();
					await sleep(3000);
					log.ok('已保存草稿');
				} else log.warn('没找到「保存草稿」按钮，请在页面里手动保存');
			}
		},
	},

	// ─────────────── YouTube ───────────────
	youtube: {
		primaryText: (s) => [s.title, s.description, (s.tags || []).join(', ')].filter(Boolean).join('\n\n'),
		async fill(page, s, {video, cover, draft}) {
			// NOTE: YouTube 草稿走 youtube_api.mjs（纯 API），此处的 browser fill 仅用于「发布」模式（publish.mjs）。
			log.info('选择视频文件…');
			// 2026-11-24：YouTube Studio 上传弹窗的 file input 是点「Select files」后才挂载，
			// 旧代码直接等 input 30s 经常超时。先点按钮走 filechooser，失败再退回精确/兜底选择器。
			let attached = false;
			try {
				const chooserPromise = page.waitForEvent('filechooser', {timeout: 15000}).catch(() => null);
				let clicked = false;
				for (const sel of ['text=Select files', 'text=选择文件', 'button:has-text("Select files")']) {
					try { await page.locator(sel).first().click({timeout: 3000}); clicked = true; break; } catch {}
				}
				const chooser = clicked ? await chooserPromise : null;
				if (chooser) { await chooser.setFiles(video); attached = true; }
			} catch (e) { log.warn('上传按钮 filechooser 失败：' + e.message); }
			if (!attached) {
				try { await uploadFile(page, video, {timeout: 60000, prefer: ['input[type="file"]']}); attached = true; }
				catch (e) { log.warn('YouTube 上传没成功：' + e.message); }
			}
			await sleep(6000); // 等上传弹窗出现
			// 标题/简介都是 contenteditable 的 <div id="textbox">。
			// 坑（2026-09-13 修）：YouTube 会用**文件名**预填标题（文件名带上传时间戳，
			// 如 `1757000000000-20260907-示例公司.mp4`）→ 直接 type 就变成「一堆数字 + 我们的标题」。
			// 现在 fillBestEffort 填之前会先清空字段。
			await fillBestEffort(page, ['#title-textarea #textbox', 'ytcp-social-suggestion-input #textbox', 'div#textbox[aria-label*="title" i]'], s.title || '', {label: '标题', waitMs: 30000});
			await fillBestEffort(page, ['#description-textarea #textbox', 'div#textbox[aria-label*="description" i]'], s.description || '', {label: '简介', waitMs: 30000});

			// ── 2026-11-30 用户要求：① 默认选「不是面向儿童」；② Tags 必须填进去 ──
			// YouTube 把「是否面向儿童」设为必答题（不选无法继续），这里默认按「非儿童向」处理。
			try {
				let done = false;
				const radio = page.locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"], ytcp-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]').first();
				if (await radio.count().catch(() => 0)) {
					const checked = await radio.getAttribute('aria-checked').catch(() => null);
					if (checked !== 'true') {
						await radio.scrollIntoViewIfNeeded().catch(() => {});
						await radio.click({timeout: 5000});
					}
					done = true;
				}
				if (!done) {
					const byText = page.getByText(/No, it's not made for kids|不是面向儿童|并非面向儿童|不是为儿童制作|不是专门为儿童/i).first();
					if (await byText.count().catch(() => 0)) {
						await byText.scrollIntoViewIfNeeded().catch(() => {});
						await byText.click({timeout: 5000});
						done = true;
					}
				}
				log[done ? 'ok' : 'warn'](done ? '已选「不是面向儿童」' : '未找到「不是面向儿童」选项（YouTube 可能改版，请人工确认 Checks 页）');
			} catch (e) { log.warn('设置「不是面向儿童」失败：' + e.message); }

			// Tags：YouTube 是「输入一个 → 回车变 chip」，逐个输入
			try {
				const tagList = Array.isArray(s.tags) ? s.tags.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean) : [];
				if (tagList.length) {
					const tagInput = page.locator('#tags-container input, ytcp-form-input-container#tags-container input, input[aria-label*="tag" i]').first();
					await tagInput.waitFor({state: 'visible', timeout: 10000});
					for (const t of tagList.slice(0, 30)) {
						await tagInput.click({timeout: 3000}).catch(() => {});
						await tagInput.fill('').catch(() => {});
						await tagInput.type(t, {delay: 15}).catch(() => {});
						await page.keyboard.press('Enter').catch(() => {});
						await sleep(150);
					}
					log.ok('已填 YouTube 标签：' + tagList.slice(0, 30).join('、'));
				}
			} catch (e) { log.warn('填 YouTube 标签失败：' + e.message); }
			// 缩略图（封面）——2026-09-13 **落盘实测**（YouTube Studio 视频编辑页，结构与上传弹窗同组件）：
			//
			//   ytcp-video-thumbnail-editor
			//    └ div.editors
			//       └ ytcp-video-thumbnail-editor
			//          └ ytcp-video-custom-still-editor
			//             └ div.ytcp-video-custom-still-editor
			//                └ ytcp-thumbnail-uploader
			//                   └ input[type=file] accept="image/jpeg,image/png"   ← display:none
			//
			// 所以**不用点任何按钮、不用等系统文件框**——直塞那个隐藏 input 就行。
			// （那个 input 是 display:none，找它必须用不要求可见性的 `firstAttached()`；
			//   这也是 2026-09-13 修掉的那个「要求可见 → 悄悄退到宽兜底选择器 → 塞错 input」的 bug。）
			//
			// ⚠ `confirms` 故意留空：编辑页上那个「保存」会**保存整个视频信息**，
			//   在 fill 模式（人工发布）下替用户点它属于越权；而上传弹窗里缩略图是即时生效、无需确认。
			if (cover) await uploadCover(page, {
				file: cover,
				preferInput: [
					'ytcp-thumbnail-uploader input[type="file"]',
					'input[type="file"][accept*="image/jpeg"]',
				],
				triggers: ['text=上传缩略图', 'text=Upload thumbnail'],
				confirms: [],
				label: 'YouTube 缩略图',
			});
			// YouTube 是四步向导，fill 停在第一步——「发布」按钮只在最后一步出现（2026-09-13 用户被卡住过）：
			// 连点 3 次「下一步」→「公开范围」选「公开」→ 右下角才是「发布」（默认私享时叫「保存」）。
			// 标签在第一步设置（文案已复制到剪贴板）。
			log.info('YouTube 是四步向导：连点 3 次「下一步」→「公开范围」选「公开」→ 右下角才是「发布」（默认私享时是「保存」）。标签在第一步设置（剪贴板已备好）');
		},
	},

	// ─────────────── 哔哩哔哩（浏览器方式） ───────────────
	bilibili: {
		primaryText: (s) => [s.title, s.body].filter(Boolean).join('\n\n'),
		async fill(page, s, {video, cover, covers, draft}) {
			log.info('上传视频中…');

			// 2026-09-13 实测（member.bilibili.com/platform/upload/video/frame）：
			//   上传区 div.upload-wrp / div.bcc-upload-wrapper 里挂着 accept=".mp4,.flv,…" 的 input（主 DOM，已 attached）；
			//   而文案「上传视频」所在的 div 带 class **`no-events`**（pointer-events 被禁）——
			//   旧代码先点它等 filechooser，很容易空点然后白等 15 秒。
			//
			// ⚠⚠ 2026-09-24 重写（用户报「控制台显示完成，但 B站 后台什么都没有」）——两个真根因：
			//
			//   ① **页面没渲染完就塞文件 → 塞进了诱饵 input**。
			//      `goto` 刚回来时整页 file input 数是 **0**；1.3 秒后 micro-app 外壳先渲染出
			//      **它自己的**一个 input（同样 `accept=".mp4,…"`、同样 303×30 可见、同样在 attached 状态），
			//      而真正的上传 input（在 `.bcc-upload-wrapper` 里）还没出来。
			//      旧代码 `uploadFile(page, video, {timeout})` 没传 prefer → 内部 `.first()` 盲取
			//      → 命中那个诱饵 → `setInputFiles` **返回成功、页面纹丝不动**。
			//   ② **没有回读校验**：旧代码塞完就 `uploaded = true` 并打印「已送入视频文件」，
			//      然后干等 90 秒表单；等不到也只 warn → 平台仍报 ok:true → 控制台显示「完成」。
			//
			//   实测证据（`_bili_probe.mjs` / `_bili_decoy.mjs`）：
			//     · 等页面就绪后再塞 `.bcc-upload-wrapper input` → 12 秒内进入编辑表单 ✅
			//     · 等页面就绪后再塞 micro-app 那个 input   → 40 秒毫无反应 ❌（诱饵）
			//     · 不复现等待、`goto` 后立刻塞 → 1.3s「成功」，之后 90 秒表单始终不出现 ❌（= 线上故障）
			const VIDEO_INPUT = [
				'div.bcc-upload-wrapper input[type="file"][accept*=".mp4"]',
				'div.upload-wrp input[type="file"][accept*=".mp4"]',
			];
			// ── 送视频：等显形 → 精确选择器 → **元素级回读** → 失败就重载页面重试 ──
			//
			// ⚠ 2026-09-24 二次重写。上一版（当天早些时候）把「文件进没进」的判据建在**页面渲染**上：
			//   用 `biliFileAccepted()`（等编辑表单出现 / 正文出现文件名，各 20 秒）当判据，
			//   而且失败后**对同一个 input 再 setInputFiles 一次**。两个后果：
			//     ① 大文件（本机 72.9MB）上传本来就要几十秒，渲染型判据可能**假失败**；
			//     ② 重发会打断正在进行的上传。
			//   线上任务 c5da37cd 就是这么连报两次「没被页面接收」然后抛错的。
			//   现在判据换成**元素级** `input.files.length`（在 `uploadFile` 内部回读，
			//   1 秒内出结果、不受页面渲染快慢与标签前后台影响）；真的没进去就**整页重载**再试，
			//   而不是往同一个 input 上重发。
			// ⚠ 2026-09-24 **第三次**修正（用户报「B站 又卡住了」）。
			//   第二版把「成功」定义成 `input.files.length > 0`，但那只证明**文件对象落在 DOM 元素上**，
			//   **不等于页面开始上传**。线上任务 bdd3be89 正是这种形态：
			//     循环里一条 warn 都没有（= 判定成功）→ 于是**永远不会重试** →
			//     接着干等 120 秒表单 → 抛出一句**与事实相反**的「视频没被页面接收」。
			//   页面为什么没反应当时查不出来：现场既没记 `files` 数、也没记页面进度文字。
			//
			//   现在：`files>0` 只当**「送进 input」的即时校验**（用来挡诱饵 input）；
			//   **真正的接收判据 = 页面出现「编辑表单」或「上传进度」**（见 biliUploadActive）。
			//   60 秒内两者都没出现 → 判「页面没接收」→ **整页重载后重发**
			//   （重载会清掉一切，不存在打断正在进行的上传的问题）。3 次仍不行才抛错，
			//   并把 `files` 数 + 页面提示写进错误信息与落盘现场。
			let uploaded = false;
			let lastDiag = '（未取到）';
			const uploadAttempts = 3;
			// 等页面「表态」的预算。可用环境变量缩短——回归测试要复现「页面不接收」这条路径，
			// 真等 3×60 秒没法测（verify_fill ②d 用它把整条重试链路钉住）。
			const ACCEPT_BUDGET_MS = Number(process.env.PP_BILI_ACCEPT_BUDGET_MS) > 0
				? Number(process.env.PP_BILI_ACCEPT_BUDGET_MS) : 60000;
			for (let attempt = 1; attempt <= uploadAttempts && !uploaded; attempt++) {
				const ready = await page.locator('.bcc-upload-wrapper, .upload-wrp').first()
					.waitFor({state: 'visible', timeout: 20000}).then(() => true, () => false);
				if (!ready) {
					log.warn(`第 ${attempt} 次：等 B站 上传区显形超时（20 秒）`);
				} else {
					// 页面确认渲染完了 —— 顺手把「本地浏览器存在 N 个未提交的视频」提示关掉
					// （点「不用了」，**绝不点「继续编辑」**，原因见 biliDismissPending 的注释）。
					// 不关掉的话新视频的编辑表单可能 90 秒都不出现（实测）。
					//
					// ⚠ **每次尝试都要清**（2026-09-24 改：原来只在第 1 次清）。
					//   第 2/3 次是 `page.reload()` 之后的新页面，而重载后这个提示**会回来**
					//   （那些草稿还在浏览器 profile 里）→ 不清就等于「重试一个同样被挡住的页面」，白试。
					//   它只针对「本地未提交的草稿」，点掉是幂等的；没提示时 `isVisible()` 秒回 false，几乎零成本。
					await biliDismissPending(page);
					let sent = false;
					try {
						// strict:true —— prefer 全未命中就抛错，绝不退到 `.first()` 去撞 micro-app 的诱饵 input
						await uploadFile(page, video, {timeout: 25000, prefer: VIDEO_INPUT, strict: true});
						sent = true;
					} catch (e) {
						log.warn(`第 ${attempt} 次送入视频失败：${e.message}`);
					}
					if (sent) {
						// 等页面「表态」：出表单或出进度，才算真的收下了
						const t0 = Date.now();
						while (Date.now() - t0 < ACCEPT_BUDGET_MS) {
							if (await biliUploadActive(page)) { uploaded = true; break; }
							await sleep(1500);
						}
						if (!uploaded) {
							lastDiag = await biliUploadDiag(page);
							log.warn(`第 ${attempt} 次：文件已落进 input，但 ${ACCEPT_BUDGET_MS / 1000} 秒内`
								+ `页面没开始上传、也没出现编辑表单（${lastDiag}）——判为「页面没接收」`);
						}
					}
				}
				if (!uploaded && attempt < uploadAttempts) {
					log.info('重新加载 B站 上传页后再试（页面可能没渲染完整 / 没响应 change 事件）…');
					await page.reload({waitUntil: 'domcontentloaded', timeout: 60000}).catch(() => {});
					await sleep(3000);
				}
			}
			if (uploaded) log.ok('视频已被页面接收（编辑表单/上传进度已出现）');
			else {
				// 至少把上传区点开，让用户能自己选文件（文案已在剪贴板）
				await page.locator('.bcc-upload-wrapper, .upload-wrp').first().click({timeout: 5000}).catch(() => {});
				// 措辞要准：文件**已经**送进输入框了，是**页面没接**。
				// 旧文案说「没能送进页面」会让人以为是选择器的问题（2026-09-24 实测纠正）。
				log.warn('视频没能被页面接收（文件已送入输入框、但页面无反应）——请手动点「上传视频」重新选择文件（文案已在剪贴板）');
			}
			// 到这里 `uploaded` 已经等价于「编辑表单已就绪」（biliUploadActive 里包含表单判据），
			// 所以不再需要单独「等表单」的那 90 秒。
			const enteredEdit = uploaded;
			// ④ 进不去表单 = 这一条实际什么都没做 → **必须报失败**，不能再默默 ok:true。
			//    失败必须留下**可诊断的现场**（截图 + DOM 落盘），否则下次还是只能猜。
			//
			//    ⚠ 这里**故意不再点「继续编辑」**。旧代码有个兜底：等不到表单就点页面上的
			//    「继续编辑」，结果打开的是**旧草稿**，接着把标题/简介/封面填进那条旧稿子，
			//    平台还报 ok:true（2026-09-24 实测踩到）。**改错别人的稿子比报错更糟**，
			//    所以现在宁可失败，并把决定性事实（files 数 / 页面提示）说清楚。
			if (!enteredEdit) {
				// ⚠ 现场文件名必须**唯一**（2026-09-24 加）。原来写死成 `pp-fail-bilibili.png` /
				//   `pp-dom-bilibili-fail.json` → **下一次任何运行都会覆盖上一次的案发现场**。
				//   实测就是这么栽的：排查 bdd3be89 时想回读现场，发现它已经被我后来跑的
				//   一次 mock 回归冲掉了（文件在、内容却是 mock 页）——**证据只保存到下一次运行为止**。
				//   带时间戳后，历史现场互不覆盖，可以对比「哪几次的现场长一样」。
				const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
				const domLabel = 'bilibili-fail-' + stamp;
				const shot = path.join(os.tmpdir(), 'pp-fail-' + domLabel + '.png');
				await page.screenshot({path: shot}).catch(() => {});
				await dumpFieldCandidates(page, domLabel).catch(() => {});
				const pending = await page.evaluate(() => (document.body.innerText || '').includes('未提交的视频')).catch(() => false);
				throw new Error('B站 上传没成功——已试 ' + uploadAttempts + ' 次（含整页重载），页面始终没开始上传、'
					+ '也没出现编辑表单，所以标题/简介/封面都无从填起（文案已在剪贴板）。'
					+ '最后一次现场：' + lastDiag + '。'
					+ (pending ? '页面提示「本地浏览器存在未提交的视频」；' : '')
					+ '现场已存：截图 ' + shot + ' + DOM ' + path.join(os.tmpdir(), 'pp-dom-' + domLabel + '.json')
					+ '，把这两个文件交给 AI 即可定位');
			}

			// B站标题：普通 input，placeholder 可能含「标题」，且上传后会用**文件名**预填
			// （旧代码里 `input[value*="test_clip"]` 是测试残留，删掉）。
			// 清空交给 fillBestEffort 统一处理——否则会变成「文件名 + 我们的标题」。
			await fillBestEffort(page, [
				'input[placeholder*="请输入稿件标题"]', 'input[placeholder*="标题"]',
				'.title-input input', '.video-title-input', '.b-input input',
			], s.title || '', {label: '标题', waitMs: 30000});
			// B站简介（2026-09-13 修：用户反馈「简介没被填上」）。
			// 旧候选只有 3 个且都带「简介」字样，实际页面上是普通 textarea / 富文本编辑器，
			// 全都没匹配到——现在按「最具体 → 最宽泛」排，并把 textarea[maxlength] 作为倒数第二道兜底。
			// ⚠ 顺序有讲究：填错框比填不上更糟，所以宽泛的 div[contenteditable] 放最后。
			await fillBestEffort(page, [
				'textarea[placeholder*="请输入简介"]',
				'textarea[placeholder*="简介"]',
				'textarea[placeholder*="介绍"]',
				'.desc-textarea textarea',
				'.desc-input textarea',
				'.bili-desc textarea',
				'textarea.desc',
				'.ql-editor[contenteditable="true"]',
				'div[contenteditable="true"][data-placeholder*="简介"]',
				'div[contenteditable="true"][placeholder*="简介"]',
				'textarea[maxlength]',
			], s.body || '', {label: '简介', waitMs: 30000});
			// ── 标签（2026-11-24 用户指出旧标签串台：COVER/女声/吉他弹唱）──
			// B站 上传页会继承账号上一次的标签，必须先删光再填本次的；
			// 结构（实测）：div.label-item-v2-container > p.label-item-v2-content + svg.close；
			// 输入框 input[placeholder*="按回车键Enter创建标签"]，逐个 type + Enter 创建。
			try {
				const tagInput = page.locator('input[placeholder*="按回车键Enter创建标签"]').first();
				if (await tagInput.count().catch(() => 0)) {
					for (let i = 0; i < 15; i++) {
						const closes = page.locator('div.label-item-v2-container svg.close');
						if (!(await closes.count().catch(() => 0))) break;
						await closes.last().click({timeout: 2000}).catch(() => {});
						await sleep(200);
					}
					const tags = (s.tags || []).slice(0, 10);
					for (const t of tags) {
						await tagInput.fill(String(t).replace(/^#/, ''), {timeout: 2000}).catch(() => {});
						await tagInput.press('Enter', {timeout: 2000}).catch(() => {});
						await sleep(150);
					}
					log.ok(`B站标签：已清理旧标签并填入 ${tags.length} 个（${tags.join('/')}）`);
				}
			} catch (e) { log.warn('B站标签处理失败：' + e.message); }
			// ── 封面（2026-09-13 **落盘实测**重写）──
			// 旧代码直接找「更改封面/上传封面」等文字，**但页面上根本没有这些字**——
			// 页面本身的图片 input 数是 0（只有视频 + .txt 两类）。
			// 正确入口是先点「**添加封面**」打开「封面制作」弹窗，弹窗里才有上传区。
			// 这解释了用户反馈的「B站封面也没上传上去」。
			//
			// 弹窗结构（div.cover-editor.bcc-dialog__wrap）：
			//   div.bcc-dialog__header  "封面制作"
			//   div.bcc-dialog__body
			//     ├ 「首页推荐封面（4:3）」  div.cover-editor-panel-canvas-empty.ratio_4_3
			//     │    └ div.bcc-upload.empty-uploader > div.bcc-upload-wrapper > input[type=file] accept="image/png, image/jpeg"
			//     ├ 「个人空间封面（16:9）」 div.cover-editor-panel-canvas-empty.ratio_16_9
			//     │    └ …同上…
			//     └ div.cover-editor-panel-select           ← 通用「上传封面」入口
			//          └ div.bcc-upload.cover-upload.cover-editor-panel-select-item
			//             └ div.bcc-upload-wrapper > input[type=file] accept="image/png, image/jpeg"
			//   底部：bcc-dialog__footer → 「取消」/「完成」
			//
			// 弹窗顶部原话：「**两个比例的封面都会被展示给观众**，请确认 4:3、16:9 比例下的封面效果」
			// → B站 和抖音一样是**双封面**，两个槽位各传各的（见 covers.mjs EXTRA_COVER_SPECS.bilibili）。
			// ⚠ 2026-09-13 真 bug：这里原写成 `main169: bc.c169 || bc.main`——c169 其实是 4:3 的 h，
			//    extras 一到，4:3 图会同时进两个槽位、真正的 16:9 主图反而不传。
			//    现在接线抽进 bilibiliSlotPlan（verify_fill ⑦ 组钉死）：main169=主图16:9，extra43=h 4:3。
			await bilibiliCover(page, bilibiliSlotPlan(cover, covers));
		if (draft) {
			// B站存草稿按钮在页面底部（需滚动），可能在 Shadow DOM 内
			await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
			await sleep(1000);
			const draftBtn = page.locator('button:has-text("存草稿")').first()
				.or(page.locator('span:has-text("存草稿")').first())
				.or(page.getByRole('button', {name: /存草稿|暂存/}).first());
			if (await draftBtn.count() > 0) {
				await sleep(2000);
				try {
					await draftBtn.click({timeout: 10000, force: true});
					await sleep(3000);
					// ⚠ 2026-10-09：措辞只说「已点」，不说「已保存」——B站 没有回读判据，
					//   说「已保存草稿」就是**假成功**（同 §B-13 / §B-15）。
					log.ok('已点「存草稿」（B站 无回读判据，请到草稿箱核对）');
				} catch (e) {
					// 旧代码 `try { …click… } catch {}` 把点击失败**吞掉**，紧接着**无条件** `log.ok('已保存草稿')`
					// —— 又一个「静默失败」：点了没点到，日志却说存好了（铁律 6）。
					// ⚠ 2026-10-15：改用 whyFromClickError 挑原因行（`split('\n')[0]` 只有「Timeout」，
					//   且 Playwright 每行还包着 ANSI 转义 → 会带一串不可见字符进告警）。
					const why = whyFromClickError(e);
					log.warn('B站 存草稿：点「存草稿」没点进去（原因：' + why + '）——草稿可能没存上，请手动点');
				}
			} else {
				// Shadow DOM 兜底
				const clicked = await page.evaluate(() => {
					const walk = (root) => {
						for (const el of root.querySelectorAll('*')) {
							const t = (el.innerText || el.textContent || '').trim();
							if (/存草稿|暂存离开|保存草稿/.test(t) && t.length <= 10) { el.click(); return true; }
							if (el.shadowRoot) { if (walk(el.shadowRoot)) return true; }
						}
						return false;
					};
					return walk(document);
				});
				if (clicked) { await sleep(3000); log.ok('已点「存草稿」（evaluate 穿透；B站 无回读判据，请到草稿箱核对）'); }
				else {
					log.warn('没找到「存草稿」按钮，截图留证 → /tmp/bili_debug.png');
					try { await page.screenshot({path: '/tmp/bili_debug.png', fullPage: false}); } catch {}
				}
			}
		}
	},
	},

	// ─────────────── TikTok（P4 新增；选择器思路参考 MultiPost-Extension, Apache-2.0, (c) leaperone） ───────────────
	tiktok: {
		primaryText: (s) => [s.title, s.body].filter(Boolean).join('\n\n'),
		async fill(page, s, {video, cover, draft}) {
			log.info('上传视频中…');
			// TikTok Studio：视频 input 明确 accept=video/*（页面上另有封面图片 input，必须区分）
			let uploaded = false;
			let why = '';
			try {
				const input = page.locator('input[type="file"][accept*="video"]').first();
				await input.waitFor({state: 'attached', timeout: 20000});
				await input.setInputFiles(video);
				uploaded = true;
			} catch (e1) {
				// ⚠ 两个错都要留（原来内层是 `catch {}`，真实原因全丢）：
				//   「文件不存在」和「选择器失效」是两种修法，只报一句「未找到入口」会指错方向。
				try { await uploadFile(page, video, {timeout: 15000}); uploaded = true; }
				catch (e2) { why = `（精确选择器：${e1.message}；兜底 uploadFile：${e2.message}）`; }
			}
			if (!uploaded) log.warn('未找到视频上传入口，请手动选择文件' + why);
			await sleep(6000); // 等编辑面板出现
			// 文案：Draft.js 编辑器（title 与 body 与 tags 合并为一段 caption）
			const caption = [s.title, s.body].filter(Boolean).join('\n');
			await fillBestEffort(page, ['div.public-DraftEditor-content[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'textarea[placeholder*="说明"]', 'textarea[placeholder*="caption"]'], caption, {label: '说明文案'});
			// 封面：切到「横向/竖向封面」tab 后走系统文件框（uploadCover 会逐个点 trigger 并监听 filechooser）
			if (cover) await uploadCover(page, {file: cover, triggers: ['text=编辑封面', 'text=更换封面', 'div.cover-edit-tab', 'text=Change cover', 'text=上传封面'], confirms: ['完成', '保存', 'Done'], label: 'TikTok 封面'});
			if (draft) {
				const draftBtn = page.locator('button:has-text("存草稿"), button:has-text("保存草稿"), button:has-text("Save draft")').first();
				if (await draftBtn.count().catch(() => 0)) {
					await draftBtn.click({timeout: 5000}).catch(() => {});
					await sleep(2000);
					log.ok('已尝试保存草稿');
				} else log.warn('TikTok Studio 未见草稿按钮（部分版本仅有定时发布），请人工处理');
			}
			log.info('注意：发布/定时按钮一律人工点击（红线）。');
		},
	},

	// ─────────────── Instagram（P4 新增；入口按钮 aria-label 参考 MultiPost Apache-2.0） ───────────────
	instagram: {
		primaryText: (s) => [s.title, s.body].filter(Boolean).join('\n\n'),
		async fill(page, s, {video, cover, draft}) {
			// IG 无直传 URL：在 instagram.com 首页点「+ 新帖子」→ 选 Reel/帖子 → 选文件 → 写文案
			log.info('尝试点开 IG 创建流程…');
			let opened = false;
			for (const sel of ['svg[aria-label="新帖子"]', 'svg[aria-label="New post"]', 'svg[aria-label="新貼文"]', 'svg[aria-label="Create"]', '[aria-label="创作"]']) {
				const el = page.locator(sel).first();
				if (await el.count().catch(() => 0)) {
					await el.click({timeout: 4000}).catch(() => {});
					opened = true;
					await sleep(1500);
					break;
				}
			}
			if (!opened) log.warn('没找到 IG 创建按钮（页面可能改版/未登录），请手动点左上角「+」');
			else {
				for (const sel of ['svg[aria-label="Reels"]', 'svg[aria-label="快拍"]', 'svg[aria-label=" reel"]', 'text=Reel']) {
					const el = page.locator(sel).first();
					if (await el.count().catch(() => 0)) { await el.click({timeout: 3000}).catch(() => {}); break; }
				}
				await sleep(1000);
			}
			try {
				const input = page.locator('input[type="file"]').last();
				await input.waitFor({state: 'attached', timeout: 15000});
				await input.setInputFiles(video);
				await sleep(5000);
			} catch (e) { log.warn('未找到 IG 文件选择器（' + e.message + '），请手动选视频'); }
			const caption = [s.title, s.body].filter(Boolean).join('\n');
			await fillBestEffort(page, ['div[contenteditable="true"][role="textbox"]', 'textarea[aria-label*="标题"]', 'div[aria-label*="输入说明"]'], caption, {label: '文案'});
			if (draft) log.warn('Instagram 个人号无草稿箱概念，本页已停留，请人工发布或放弃');
		},
	},

	// ─────────────── X (Twitter) ───────────────
	// 2026-09-13 修：用户反馈「X 上为什么没有标题和内容」。
	// 两个原因：
	//   ① 顺序错了——原来是「先打字 → 再传视频」。X 附加媒体会让 Draft.js 编辑器**重建**，
	//      先输入的文案会被冲掉。正确顺序：先传媒体 → 等稳定 → 再输入文案。
	//   ② composer 是异步渲染的重 SPA，原 fillBestEffort 只要 `count()===0` 就放弃，
	//      页面还没渲染完就永远填不上（现在 fillBestEffort 会等输入框出现 + 回读校验）。
	x: {
		primaryText: (s) => fitXText(s.text || ''),
		async fillArticle(page, s, {images = []} = {}) {
			if (images.length) {
				try {
					const sel = 'input[data-testid="fileInput"], input[type="file"][accept*="image"], input[type="file"][accept*="video"]';
					const loc = page.locator(sel).first();
					await loc.waitFor({state: 'attached', timeout: 30000});
					await loc.setInputFiles(images.slice(0, 4));
					await sleep(3000);
					log.ok(`${Math.min(images.length, 4)} 张图已附加`);
				} catch (e) {
					try { await uploadFile(page, images[0], {timeout: 30000, prefer: X_FILE_INPUT}); await sleep(2500); log.ok('首图已附加'); }
					catch { log.warn('图片未自动附加，请手动点图片按钮上传'); }
				}
			}
			await fillBestEffort(page, X_TEXTAREA, s.text || '', {label: '推文', waitMs: 20000});
		},
		async fill(page, s, {video, schedule}) {
			log.info('上传视频中…');
			let attached = false;
			// 2026-11-24：X composer 的 file input 是异步挂载的，旧 30s 经常赶不上。
			// 先按扩展选择器等 60s；仍不行就点媒体按钮走 filechooser 兜底。
			try {
				await uploadFile(page, video, {
					timeout: 60000,
					prefer: [...X_FILE_INPUT, 'input[accept*="video/mp4"]', 'input[type="file"]'],
				});
				attached = true;
			} catch (e) {
				log.warn('精确选择器没赶上（' + e.message + '），改走媒体按钮 filechooser');
			}
			if (!attached) {
				try {
					const chooserPromise = page.waitForEvent('filechooser', {timeout: 15000}).catch(() => null);
					let clicked = false;
					for (const sel of ['[data-testid="mediaPicker-video"]', '[data-testid="mediaPicker-image"]', '[aria-label*="媒体" i]', '[aria-label*="视频" i]', '[aria-label*="media" i]']) {
						try { await page.locator(sel).first().click({timeout: 2500}); clicked = true; break; } catch {}
					}
					const chooser = clicked ? await chooserPromise : null;
					if (chooser) { await chooser.setFiles(video); attached = true; }
				} catch (e) { log.warn('媒体按钮兜底也失败：' + e.message); }
			}
			if (attached) {
				await sleep(4000);   // 等 X 把视频挂上去、编辑器重建完成，再填文案才不会被冲掉
				log.ok('视频已选择（等平台处理完成后即可发布）');
			} else log.warn('没找到上传入口，请手动点击媒体按钮上传');
			const tweet = fitXText(s.text || '');
			if (tweet !== (s.text || '')) log.warn('X 推文超出加权字数，已临时压缩到 280 以内（会丢信息；建议在内容阶段提供 x 短版）');
			await fillBestEffort(page, X_TEXTAREA, tweet, {label: '推文', waitMs: 20000});

			// X 的定时由 schedule.mjs 的 setXDDateTime 在填单完成后处理（原生「预排期帖子」）；
			// 这里只负责把文案和视频填好，不关闭窗口。
		},
	},
};

// ─── 给回归脚本用（src/verify_fill.mjs）───
// 生产代码不引用这个对象。导出它只是为了让「抖音双封面槽位」「可见性过滤」
// 这类纯逻辑能在本地 mock 页上直接跑断言，不用登录真平台。
// `biliUploadActive` / `biliUploadDiag` 也导出：真机回归（verify_bilibili_upload.mjs）要拿**真页面**
// 直接调它们，验证「新鲜上传页上判据必须为假」——重新实现一遍正则就等于没测。
export const __test = {fileGuard, douyinCovers, bilibiliCover, shipinhaoCovers, clickFirstVisible, biliDismissPending, pickCovers, douyinSlotPlan, bilibiliSlotPlan, shipinhaoSlotPlan, hitTestEditBtn, domClickEditBtn, biliUploadActive, biliUploadDiag};
