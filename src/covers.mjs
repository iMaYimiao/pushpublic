/**
 * 封面比例自适应（P2）：用户只需提供 3:4 竖版与/或 16:9 横版，
 * 按平台规格表 sharp 裁切生成变体。缺源图时跨档降级（3:4↔16:9）。
 * 规格表为推荐值；平台页面自带裁剪器，人工核对时仍可微调。
 *
 * ⚠ 2026-10-08 更正：这里以前写「视频号裁剪视口是 1:1 正方形」——**该依据已作废**
 *   （复查时全项目搜 `cr-vp` 只命中注释本身、落盘快照里 0 次），视频号现按 3:4 出图。
 *   详见下面 COVER_SPECS.shipinhao 的注释。
 */
import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';

export const COVER_SPECS = {
	xiaohongshu: { w: 1242, h: 1660, src: 'r34' },   // 3:4
	douyin:      { w: 1080, h: 1440, src: 'r34' },   // 3:4 竖流（+ 下面 EXTRA 里的横封面 4:3）
	// 视频号：**3:4（1080×1440）** —— 2026-10-08 由用户确认「官方口径就是 3:4」后改的。
	//
	//   改之前这里写的是 1:1（1080×1080），依据是「2026-09-13 落盘实测裁剪视口 cr-vp-square」。
	//   那次复查发现**这条依据无法复核**：全项目搜 `cr-vp` 只命中注释本身，
	//   `.session/dom-snapshots/2026-09-13/pp-dom-console-shipinhao.json` 里出现 **0 次**；
	//   只读也问不到（裁剪弹窗是 croppie，**只在真的传了一张封面图之后才创建**，
	//   选视频前的上传页 / 管理页里都没有）。
	//   当时另查到的外部口径也**没有一家说 1:1**：
	//     · 搜狐《自媒体封面尺寸大全》：视频号竖版 1080×1260（6:7）、横版 1080×608（16:9）
	//     · 知乎同题：1080×1260（6:7）
	//     · 百度文库（引称官方文档）：封面推荐比例 **3:4 与 9:16** 两种
	//   用户口径同样是 3:4 → **以用户确认的官方口径为准，改为 3:4**。
	//
	//   备注：`renderTo` 用 fit:'cover' **中心裁切**（不是拉伸），所以换成 3:4 后：
	//     · 3:4 源图（r34）→ 1:1 输出：原样，不再裁掉上下（这就是本次改动的收益）；
	//     · 若只有 16:9 源图 → 会降级为中心裁切出 3:4（画面左右被裁），日志里会记 `r169(降级裁切)`。
	shipinhao:   { w: 1080, h: 1440, src: 'r34', note: '3:4（1080×1440，用户确认官方口径；旧值 1:1 依据已作废）' },
	bilibili:    { w: 1920, h: 1080, src: 'r169' },  // 16:9
	youtube:     { w: 1920, h: 1080, src: 'r169' },
	x:           { w: 1280, h: 720,  src: 'r169' },
	tiktok:      { w: 1080, h: 1440, src: 'r34',  note: '网格 3:4 安全区，全幅 9:16 由页面编辑器处理' },
	instagram:   { w: 1080, h: 1350, src: 'r34',  note: '4:5 竖版，由 3:4 中心裁切' },
};

// 一个平台可能需要**多张**封面。只生成一张的话另一个槽位永远空着——
// 用户反馈的「竖屏封面看不到、还得自己重传」就是这个。
//
// 抖音（2026-09-13 落盘实测）：编辑页有「横封面 4:3」+「竖封面 3:4」两个槽位。
// B站（2026-09-13 落盘实测）：封面制作弹窗里是「首页推荐封面（4:3）」+「个人空间封面（16:9）」，
//   弹窗顶部原话：「**两个比例的封面都会被展示给观众**，请确认 4:3、16:9 比例下的封面效果」。
//   → 主图 `bilibili.jpg`(1920×1080, 16:9) 给个人空间槽位；附加 `bilibili-h.jpg`(1440×1080, 4:3) 给首页推荐槽位。
export const EXTRA_COVER_SPECS = {
	// ⚠ 2026-10-08 用户口径：下面这三张**都用控制台的 16:9 源图**（src:'r169'），
	//   然后**从左边按平台尺寸裁切**（pos:'left'）。注意「平台尺寸」由平台自己定：
	//   抖音横封面 = 4:3、B站首页推荐 = 4:3、视频号分享卡片 = 4:3（页面 tips 原文就是这么写的）。
	douyin: [{key: 'h', w: 1440, h: 1080, src: 'r169', pos: 'left', label: '横封面 4:3'}],
	bilibili: [{key: 'h', w: 1440, h: 1080, src: 'r169', pos: 'left', label: '首页推荐封面 4:3'}],
	// 视频号**分享卡片**（2026-10-08 新增）。主图 `shipinhao.jpg`(3:4) 给「个人主页卡片」；
	//   这张 key='s' 给「分享卡片」。页面上是两个**各自独立**的「编辑」按钮：
	//     div.vertical-cover-wrap .edit-btn  → 弹窗「编辑个人主页卡片」（croppie 竖版）
	//     div.horizon-cover-wrap  .edit-btn  → 分享卡片（页面 tips 写「分享卡片 / 4:3」）
	shipinhao: [{key: 's', w: 1440, h: 1080, src: 'r169', pos: 'left', label: '分享卡片 4:3'}],
};

/**
 * 把各处传来的封面参数归一化成 {main, extras:[{key,path}]}。
 * 接受的形状（都要兼容，谁传错了也不能让第二张封面静默消失）：
 *  - 纯字符串路径              → {main, extras: []}
 *  - {main, extras:[…]}       → extras 元素既可以是对象 {key,path}，也可以是旧前端的纯路径字符串
 *
 * ⚠ 2026-09-13 修的真 bug：前端把 extras 压成字符串数组、pickCovers 只认 {key,path} 对象，
 *   `''.key` 恒 undefined → 抖音横封面 / B站首页推荐封面在控制台流程里**永远静默跳过**。
 *   key 缺失时从文件名 `<pid>-<key>.jpg` 反解；反解不出就丢弃——宁缺毋滥，不塞错槽位。
 */
export function normalizeCoverObj(raw, pid) {
	if (!raw) return null;
	if (typeof raw === 'string') return {main: raw, extras: []};
	const keyFromFile = (p) => {
		const base = path.basename(String(p)).replace(/\.[a-z0-9]+$/i, '');
		return base.startsWith(`${pid}-`) ? base.slice(pid.length + 1) : null;
	};
	const main = typeof raw.main === 'string' ? raw.main
		// ⚠ 也要认 `{path}`（2026-10-08 补）。`/api/covers` 返回的变体对象就是
		//   `{path, w, h, srcUsed, extras}` —— **没有 `main` 字段**。
		//   只认 `main` 的话，任何「直接透传 /api/covers 返回」的调用方（脚本 / CLI /
		//   以后的新前端）都会让**主封面被静默丢掉**，而日志只会说
		//   「没有对应的封面图，跳过（控制台里补一张 16:9 就能生成…）」
		//   —— 把「形状不对」误报成「你没给图」，**报错指错方向比不报错更坏**（§B）。
		//   真实踩到：2026-10-08 真机验证时手搓的 /api/run 请求直接透了 /api/covers 的返回，
		//   视频号个人主页卡片那张 3:4 就是这么被丢掉的。
		: (typeof raw.path === 'string' ? raw.path : null);
	const extras = [];
	for (const e of Array.isArray(raw.extras) ? raw.extras : []) {
		if (e && typeof e === 'object' && e.path) {
			const key = e.key || keyFromFile(e.path);
			if (key) extras.push({key, path: e.path});
		} else if (typeof e === 'string') {
			const key = keyFromFile(e);
			if (key) extras.push({key, path: e});
		}
	}
	return {main, extras};
}

// ⚠ `pos`（2026-10-08 加，用户指定）：sharp `fit:'cover'` 的**裁切锚点**，默认 'center'。
//   用户口径：「16:9 源图 → 平台尺寸」这条链要**从左边裁**（保留画面左侧内容）——
//   适用于抖音横封面 4:3、B站首页推荐 4:3、视频号分享卡片 4:3。
//   ⚠ 只有「源比例 ≠ 目标比例」时才看得出差别；3:4→3:4 这类同比例裁切没有效果。
//   ⚠ 反方向也要成立：**不写 pos 的必须是 center**（不能因为加了这条就全变成 left）——
//     verify_fill 有断言钉住（同比例时 center/left 结果一致，所以用「非等比例 + 非默认」来验）。
async function renderTo(srcPath, spec, file) {
	await sharp(srcPath, {failOn: 'none'})
		.rotate()  // 尊重 EXIF 方向
		.resize({width: spec.w, height: spec.h, fit: 'cover', position: spec.pos || 'center'})
		.jpeg({quality: 88, mozjpeg: true})
		.toFile(file);
}

/**
 * @param sources {r34?:path, r169?:path} 至少一张
 * @param outDir  输出目录（建议 content/<slug>/covers）
 * @returns {platform: {path, w, h, srcUsed, extras?: [{key,label,path,w,h,srcUsed}]}}
 */
export async function generateCoverVariants(sources, outDir) {
	const has = (p) => p && fs.existsSync(p);
	const r34 = has(sources.r34) ? sources.r34 : null;
	const r169 = has(sources.r169) ? sources.r169 : null;
	if (!r34 && !r169) throw new Error('至少提供一张封面源图（3:4 或 16:9）');

	fs.mkdirSync(outDir, {recursive: true});
	const out = {};
	for (const [pid, spec] of Object.entries(COVER_SPECS)) {
		const primary = spec.src === 'r34' ? r34 : r169;
		const fallback = spec.src === 'r34' ? r169 : r34;
		const srcPath = primary || fallback;
		const srcUsed = primary ? spec.src : `${spec.src === 'r34' ? 'r169' : 'r34'}(降级裁切)`;
		const file = path.join(outDir, `${pid}.jpg`);
		await renderTo(srcPath, spec, file);
		out[pid] = {path: file, w: spec.w, h: spec.h, srcUsed};
	}

	// 附加封面（抖音的横封面 4:3 等）——缺对应比例的源图时同样跨档降级
	for (const [pid, list] of Object.entries(EXTRA_COVER_SPECS)) {
		if (!out[pid]) continue;
		out[pid].extras = [];
		for (const spec of list) {
			const primary = spec.src === 'r34' ? r34 : r169;
			const fallback = spec.src === 'r34' ? r169 : r34;
			const srcPath = primary || fallback;
			if (!srcPath) continue;
			const srcUsed = primary ? spec.src : `${spec.src === 'r34' ? 'r169' : 'r34'}(降级裁切)`;
			const file = path.join(outDir, `${pid}-${spec.key}.jpg`);
			await renderTo(srcPath, spec, file);
			out[pid].extras.push({key: spec.key, label: spec.label, path: file, w: spec.w, h: spec.h, srcUsed});
		}
	}
	return out;
}
