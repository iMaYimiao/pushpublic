/**
 * schedule.mjs — 定时发布（各平台「定时发布 / 定时发表 / Schedule」适配层）
 *
 * 目标（2026-11-27 用户澄清）：**替用户在各平台的上传页把「定时发送」设好**，
 * 这样不用一个个网站手动去点时间。视频号 / 抖音 / B站 / YouTube / X 都支持；
 * 小红书没有这个选项 → 直接跳过（必须人工）。
 *
 * 2026-11-29 真机 DOM 实测重写要点（v3 — 三大平台真实自定义选择器逐一落地）：
 *   1) 视频号（<wujie-app> Shadow DOM）：
 *        · 单选：`div.post-time-wrap` 下文案 === '定时' 的 label
 *        · 选择器：WeUI 自定义 Vue 组件 `dl.weui-desktop-picker__date`（直接写 input.value 会被组件回弹）
 *          → 点 `<dt>` 展开日历 → 切月并点 `table.weui-desktop-picker__table td` → 点内嵌 `dl.weui-desktop-picker__time dt`
 *          → 点 `ol.weui-desktop-picker__time__hour li` 与 `ol.weui-desktop-picker__time__minute li` → 读回 input 校验
 *        · 提交：`div.form-btns button.weui-desktop-btn_primary`（「发表」）
 *   2) B站（自定义非 <input> 下拉）：
 *        · 开关：`div.time-switch-wrp .switch-container`（注意不要误判 `switch-container` 里的 `on` 子串！）
 *        · 绝对跳过 `.date-picker-timezone-wrp`（那是时区下拉 `(UTC+08:00) Beijing...`）
 *        · 日期：点 `div.date-picker-date` → `.date-picker-container .date-wrp .date-picker-body-item`
 *        · 时间：点 `div.date-picker-timer` → `.time-picker-container` 两列 `.time-picker-panel-select-wrp`（时 / 分）
 *        · 读回：`div.date-picker-date p.date-show` + `div.date-picker-timer p.date-show`
 *        · 提交：`span.submit-add`（「立即投稿」/「定时发布」）
 *   3) 抖音（Semi Design DatePicker）：
 *        · 单选：`div[class*="schedule-part"]` 下文案 === '定时发布' 的 label
 *        · 输入：`div[class*="schedule-part"] .semi-datepicker input`（键盘全选输入 `YYYY-MM-DD HH:mm` + Enter）
 *        · 提前量：抖音硬性要求 ≥ 2 小时（不足时直接拦截提示，不盲点）
 *        · 提交：`button[class*="primary-"]`（「发布」/「定时发布」）
 *
 * 安全原则：**先验证、再提交**。任何一步验证不过，返回 ok:false + 明确原因交回人工，绝不盲点。
 */
import { log } from './lib.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 各平台定时入口文案、最小提前量与是否支持。小红书明确不支持（红线：人工）。 */
export const SCHEDULE_PROFILES = {
	xiaohongshu: {
		supported: false,
		reason: '小红书创作服务平台没有定时发布选项，已跳过（需人工发布）',
	},
	douyin: {
		supported: true,
		minLeadMin: 120,
		maxLeadDays: 14,
		labels: ['定时发布'],
		submit: ['定时发布', '发布'],
		picker: 'douyin',
	},
	shipinhao: {
		supported: true,
		minLeadMin: 5,
		maxLeadDays: 14,
		labels: ['定时'],
		submit: ['定时发表', '发表'],
		picker: 'shipinhao',
	},
	bilibili: {
		supported: true,
		minLeadMin: 5,
		maxLeadDays: 15,
		labels: ['定时发布'],
		submit: ['定时发布', '立即投稿'],
		picker: 'bilibili',
	},
	youtube: { supported: true, labels: ['安排', '定时发布', 'Schedule'], submit: ['安排', 'Schedule'], picker: 'youtube' },
	x: { supported: true, labels: ['Schedule', '定时发布', '定时'], submit: ['Schedule', '定时发布'], picker: 'x' },
	tiktok: { supported: true, labels: ['Schedule', '定时发布'], submit: ['Schedule'], picker: 'tiktok' },
	instagram: { supported: true, labels: ['Schedule', '定时发布'], submit: ['Schedule'], picker: 'instagram' },
	wechat: { supported: false, reason: '公众号走草稿箱，定时发布请在公众号后台设置' },
};

/** 把时间拆成平台需要的各段（本机时区）。 */
export function partsOf(when) {
	const d = when instanceof Date ? when : new Date(when);
	if (Number.isNaN(d.getTime())) return null;
	const p = (n) => String(n).padStart(2, '0');
	return {
		year: String(d.getFullYear()),
		yearNum: d.getFullYear(),
		month: p(d.getMonth() + 1),
		monthNum: d.getMonth() + 1,
		dayPad: p(d.getDate()),
		day: String(d.getDate()),
		hour: p(d.getHours()),
		hourNum: d.getHours(),
		minute: p(d.getMinutes()),
		minuteNum: d.getMinutes(),
		date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
		dateSlash: `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`,
		dateCn: `${d.getMonth() + 1}月${d.getDate()}日`,
		time: `${p(d.getHours())}:${p(d.getMinutes())}`,
		datetimeLocal: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`,
		text: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`,
		ts: d.getTime(),
	};
}

/** 定位真正承载上传表单的 Frame（B站等微前端上传页可能在子 frame 里；其余默认 mainFrame）。 */
async function resolveFormFrame(page, platformId) {
	const frames = page.frames();
	if (frames.length <= 1) return page;
	const checks = {
		bilibili: '.time-switch-wrp, .submit-add, input[placeholder*="稿件标题"]',
		shipinhao: '.post-time-wrap, .form-btns, input[placeholder*="短标题"]',
		douyin: '[class*="schedule-part"], input[placeholder*="作品标题"]',
	};
	const sel = checks[platformId];
	if (sel) {
		for (const f of frames) {
			try {
				if (await f.locator(sel).first().count()) return f;
			} catch { /* 继续 */ }
		}
	}
	return page;
}

/** 按各平台真实 DOM 切换到定时模式（绝不误点「不定时」/「立即发布」或静态行标题）。 */
async function pickScheduleMode(root, platformId, prof) {
	// X：定时入口不是 radio，而是编辑器工具栏的「预排期帖子」(scheduleOption)，由 setXDDateTime 自己打开
	if (platformId === 'x') {
		return { ok: true, label: '预排期帖子', via: 'x-scheduleOption' };
	}
	if (platformId === 'shipinhao') {
		const hit = await root.evaluate(() => {
			function queryAllDeep(node, sel, out = []) {
				try { for (const el of node.querySelectorAll(sel)) out.push(el); } catch {}
				let all = [];
				try { all = node.querySelectorAll('*'); } catch {}
				for (const el of all) if (el.shadowRoot) queryAllDeep(el.shadowRoot, sel, out);
				return out;
			}
			const wraps = queryAllDeep(document, 'div.post-time-wrap');
			const scopes = wraps.length ? wraps : [document];
			for (const sc of scopes) {
				const labels = queryAllDeep(sc, 'label.weui-desktop-form__check-label, label, [role="radio"]');
				for (const lb of labels) {
					const txt = (lb.innerText || lb.textContent || '').replace(/\s+/g, '').trim();
					if (txt === '定时' || txt === '定时发表') {
						lb.scrollIntoView({ block: 'center' });
						const radio = lb.querySelector('input[type="radio"]');
						if (!radio || !radio.checked) {
							lb.click();
							if (radio && !radio.checked) { try { radio.click(); } catch {} }
						}
						return { ok: true, label: txt, checked: !!(radio && radio.checked), via: 'shipinhao-deep' };
					}
				}
			}
			return { ok: false, reason: '视频号未找到「定时」单选按钮（post-time-wrap）' };
		}).catch((e) => ({ ok: false, reason: e.message }));
		if (hit && hit.ok) { await sleep(700); return hit; }
		return hit || { ok: false, reason: '视频号切到定时模式失败' };
	}

	if (platformId === 'douyin') {
		const hit = await root.evaluate(() => {
			function queryAllDeep(node, sel, out = []) {
				try { for (const el of node.querySelectorAll(sel)) out.push(el); } catch {}
				let all = [];
				try { all = node.querySelectorAll('*'); } catch {}
				for (const el of all) if (el.shadowRoot) queryAllDeep(el.shadowRoot, sel, out);
				return out;
			}
			const wraps = queryAllDeep(document, '[class*="schedule-part"]');
			const scopes = wraps.length ? wraps : [document];
			for (const sc of scopes) {
				const labels = queryAllDeep(sc, 'label, [role="radio"]');
				for (const lb of labels) {
					if (lb.closest('button')) continue;
					const txt = (lb.innerText || lb.textContent || '').replace(/\s+/g, '').trim();
					if (txt === '定时发布' || txt === '定时') {
						lb.scrollIntoView({ block: 'center' });
						const inp = lb.querySelector('input');
						if (!inp || !inp.checked) {
							lb.click();
							if (inp && !inp.checked) { try { inp.click(); } catch {} }
						}
						return { ok: true, label: txt, via: 'douyin-radio' };
					}
				}
			}
			return { ok: false, reason: '抖音未找到「定时发布」单选按钮' };
		}).catch((e) => ({ ok: false, reason: e.message }));
		if (hit && hit.ok) { await sleep(700); return hit; }
		return hit || { ok: false, reason: '抖音切到定时模式失败' };
	}

	if (platformId === 'bilibili') {
		const hit = await root.evaluate(() => {
			const wrp = document.querySelector('.time-switch-wrp');
			const sw = (wrp && wrp.querySelector('.switch-container')) || document.querySelector('.time-switch-wrp .switch-container');
			if (!sw) return { ok: false, reason: 'B站未找到定时发布开关（.time-switch-wrp .switch-container）' };
			sw.scrollIntoView({ block: 'center' });
			const cls = String(sw.className || '');
			const alreadyOn = /(?:^|[\s_-])(?:active|checked|is-checked|switch-on|open)(?:$|[\s_-])/i.test(cls)
				|| !!document.querySelector('.time-switch-wrp .date-picker-date');
			if (!alreadyOn) sw.click();
			return { ok: true, label: '定时发布开关', alreadyOn, via: 'bilibili-switch' };
		}).catch((e) => ({ ok: false, reason: e.message }));
		if (hit && hit.ok) { await sleep(700); return hit; }
		return hit || { ok: false, reason: 'B站打开定时发布开关失败' };
	}

	// 通用兜底（YouTube / X / TikTok / Instagram）
	for (const label of prof.labels || []) {
		const radio = root.locator(`label:has-text("${label}"), [role="radio"]:has-text("${label}"), [role="switch"]:has-text("${label}")`).first();
		if (await radio.count().catch(() => 0)) {
			if (await radio.isVisible().catch(() => false)) {
				const txt = (await radio.innerText().catch(() => '')).replace(/\s+/g, '').trim();
				if (!/^不定时|立即/.test(txt)) {
					try { await radio.click({ timeout: 4000 }); await sleep(700); return { ok: true, label, via: 'label' }; } catch { /* 继续 */ }
				}
			}
		}
		const loc = root.getByText(label, { exact: true });
		const n = await loc.count().catch(() => 0);
		for (let i = 0; i < Math.min(n, 8); i++) {
			const el = loc.nth(i);
			if (!(await el.isVisible().catch(() => false))) continue;
			try { await el.click({ timeout: 4000 }); await sleep(700); return { ok: true, label, via: 'text-exact' }; } catch { /* 下一个 */ }
		}
	}
	return { ok: false, reason: '没找到「定时发布」入口（页面可能改版，请人工切换）' };
}

/* ══════════════════════════════════════════════════════════════════════════════
 * 平台专属选择器设置驱动（均基于 2026-11-29 实测真实页面 DOM）
 * ══════════════════════════════════════════════════════════════════════════════ */

/**
 * 1) 视频号（WeUI Vue Picker inside <wujie-app> Shadow DOM）：
 *    `dl.weui-desktop-picker__date` → 点 dt 展开 → 翻月/点日 → 点内嵌 `dl.weui-desktop-picker__time` → 点时/分 → 收起校验
 */
async function setShipinhaoDateTime(root, parts) {
	// 等 WeUI 日期组件挂载
	let found = false;
	for (let i = 0; i < 16; i++) {
		found = await root.evaluate(() => {
			function findDeep(node, sel) {
				try { const h = node.querySelector(sel); if (h) return h; } catch {}
				let all = [];
				try { all = node.querySelectorAll('*'); } catch {}
				for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
				return null;
			}
			return !!findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__date, div.post-time-wrap input[placeholder*="发表时间"]');
		}).catch(() => false);
		if (found) break;
		await sleep(350);
	}
	if (!found) return { ok: false, reason: '视频号切到「定时」后未出现发表时间选择器' };

	// 步骤 1：确保日历面板 <dd> 打开
	await root.evaluate(() => {
		function findDeep(node, sel) {
			try { const h = node.querySelector(sel); if (h) return h; } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
			return null;
		}
		const dl = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__date');
		if (!dl) return;
		const dd = dl.querySelector('dd.weui-desktop-picker__dd');
		const ddRect = dd ? dd.getBoundingClientRect() : { width: 0, height: 0 };
		if (!(ddRect.width > 10 && ddRect.height > 10)) {
			const trig = dl.querySelector('dt input, dt');
			if (trig) { trig.scrollIntoView({ block: 'center' }); trig.click(); }
		}
	}).catch(() => {});
	await sleep(400);

	// 共用：在日历面板内翻到目标年月并点选目标日期单元格
	const pickShipinhaoDay = async () => {
		return await root.evaluate(async ({ yearNum, monthNum, day, todayYear, todayMonth, todayDay }) => {
			function findDeep(node, sel) {
				try { const h = node.querySelector(sel); if (h) return h; } catch {}
				let all = [];
				try { all = node.querySelectorAll('*'); } catch {}
				for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
				return null;
			}
			const dl = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__date');
			if (!dl) return { ok: false, reason: '未找到视频号日期选择器（dl.weui-desktop-picker__date）' };
			const dd = dl.querySelector('dd.weui-desktop-picker__dd');
			if (!dd) return { ok: false, reason: '视频号日历弹层未展开' };
			if (!(dd.getBoundingClientRect().height > 10)) {
				const trig = dl.querySelector('dt input, dt');
				if (trig) trig.click();
			}

			// 翻到目标年月：向前翻「月差」步（视频号要求 5 分钟~15 天，跨月最多翻 1 次）。
			// 用「向前/向后」自动判方向，并逐步校验，避免翻过头后又因无回退键卡死。
			const readYm = () => {
				const lbs = Array.from(dd.querySelectorAll('.weui-desktop-picker__panel__label')).map((x) => (x.innerText || x.textContent || '').trim());
				const m = (lbs.join('') || '').match(/(\d{4})年\s*(\d{1,2})月/);
				return m ? { y: Number(m[1]), m: Number(m[2]) } : null;
			};
			// ⚠ WeUI 是与 Vue 数据绑定的组件：连续同步点两次「下月」，第二次点击会在 Vue
			//   重渲染前落在还没更新的旧 DOM 上 → 只前进 1 个月。故每点一次就等待面板年月
			//   真正变化（轮询至多 ~1.2s），确认后再决定下一步。
			const targetIdx = yearNum * 12 + (monthNum - 1);
			const waitYmChange = async (prevIdx) => {
				for (let k = 0; k < 24; k++) {
					await new Promise((r) => setTimeout(r, 50));
					const c = readYm();
					if (c && (c.y * 12 + (c.m - 1)) !== prevIdx) return c;
				}
				return readYm();
			};
			for (let step = 0; step < 4; step++) {
				const cur = readYm();
				if (!cur) break;
				const curIdx = cur.y * 12 + (cur.m - 1);
				if (curIdx === targetIdx) break;
				const btn = curIdx < targetIdx
					? dd.querySelector('button.weui-desktop-btn__icon__right')
					: dd.querySelector('button.weui-desktop-btn__icon__left');
				if (!btn) break;
				btn.click();
				await waitYmChange(curIdx);
			}

			// ⚠ 2026-11-30 真机实测修正「选中了上个月的同号日」：
			//   原逻辑只比对「日号文本」，而 WeUI 的日历表一次渲染**相邻三个月的格子**
			//   （上月尾几天 + 本月 + 下月头几天）。上月与下月的格子都标 faded，但**上月的
			//   disabled 判定在 child 上**；只要目标月的「同号日」在上月出现过（例如目标 12-1，
			//   上个月 11 月 1 日格子也在 DOM 里——历史上它处于「禁用」也只是因为 11-1 已过期），
			//   旧代码就可能命中**错月的同号日**并报「不可选」，把本来可选的日期误判成失败。
			//   现在的判据：① 只认**没有 faded** 的格子（= 当月真实日期，排除相邻月占位）；
			//   ② 拒绝 child/祖先/自身含 disabled 的；③ 若有多个月份同时出现同号日，用
			//   「当前面板年月」已在上方翻到目标月保证命中就是目标月。
			const curLbs = Array.from(dd.querySelectorAll('.weui-desktop-picker__panel__label')).map((x) => (x.innerText || x.textContent || '').trim());
			const curYm = (curLbs.join('') || '').match(/(\d{4})年\s*(\d{1,2})月/);
			const onTargetMonth = !!curYm && Number(curYm[1]) === yearNum && Number(curYm[2]) === monthNum;
			const cells = Array.from(dd.querySelectorAll('table.weui-desktop-picker__table td'));
			let sawFadedSameDay = false;
			for (const td of cells) {
				const txt = (td.innerText || td.textContent || '').replace(/\s+/g, '').trim();
				if (txt !== String(day)) continue;
				const childCls = (td.firstElementChild && td.firstElementChild.className) || '';
				const selfCls = td.className || '';
				const cls = `${selfCls} ${childCls}`;
				// 相邻月占位（faded）跳过；只在目标月的真实格子里找
				if (/faded/i.test(cls)) { sawFadedSameDay = true; continue; }
				if (/disabled|prev|next|out|other/i.test(cls)) continue;
				const clickEl = td.querySelector('a, button, span') || (td.firstElementChild) || td;
				clickEl.click();
				return { ok: true, pickedDay: txt };
			}
			if (!onTargetMonth) {
				return { ok: false, reason: `视频号日历未翻到目标月 ${yearNum}年${monthNum}月（当前面板不是该月）` };
			}
			const sub = `目标 ${yearNum}-${monthNum}-${day}` + (sawFadedSameDay ? '（该号只出现在相邻月占位里）' : '');
			return { ok: false, reason: `视频号日历中该日期不可选（${sub}，可能超过 15 天范围或早于今天）` };
		}, { yearNum: parts.yearNum, monthNum: parts.monthNum, day: parts.day, todayYear: new Date().getFullYear(), todayMonth: new Date().getMonth() + 1, todayDay: new Date().getDate() }).catch((e) => ({ ok: false, reason: e.message }));
	};

	// 步骤 2A：先选目标日期（解锁跨日如明天上午 09:00 的小时禁用态）
	// ⚠ 2026-11-29 真机实测发现：WeUI 的 `weui-desktop-picker__date-time` 只在点击「日期单元格」时
	//   向父表单（div.post-time-wrap）emit 更新 `time`！
	//   因此用「先选日期（解锁明天小时）→ 选时分 → 再点一次日期单元格提交给父表单」三步闭环！
	const dayFirst = await pickShipinhaoDay();
	if (!dayFirst || !dayFirst.ok) return dayFirst || { ok: false, reason: '视频号日期选择失败' };
	await sleep(300);

	// 步骤 2B：点开内嵌时间选择器 `dl.weui-desktop-picker__time` 选「时」与「分」
	await root.evaluate(() => {
		function findDeep(node, sel) {
			try { const h = node.querySelector(sel); if (h) return h; } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
			return null;
		}
		const dl = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__date');
		const dd = dl && dl.querySelector('dd.weui-desktop-picker__dd');
		if (dl && dd && !(dd.getBoundingClientRect().height > 10)) {
			const trig = dl.querySelector('dt input, dt');
			if (trig) trig.click();
		}
		const tdl = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__time');
		if (!tdl) return;
		const tdt = tdl.querySelector('dt input, dt');
		if (tdt) tdt.click();
	}).catch(() => {});
	await sleep(350);

	const timeRes = await root.evaluate(({ hour }) => {
		function findDeep(node, sel) {
			try { const h = node.querySelector(sel); if (h) return h; } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
			return null;
		}
		const tdl = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__time');
		if (!tdl) return { ok: false, reason: '未找到视频号时间面板（dl.weui-desktop-picker__time）' };
		const hList = Array.from(tdl.querySelectorAll('ol.weui-desktop-picker__time__hour li'));
		const hItem = hList.find((li) => (li.innerText || li.textContent || '').trim() === hour);
		if (!hItem) return { ok: false, reason: `视频号时间面板未找到小时「${hour}」` };
		if (/disabled/i.test(String(hItem.className || ''))) {
			return { ok: false, reason: `视频号小时「${hour}时」已置灰不可选（请设置更晚的时间）` };
		}
		hItem.scrollIntoView({ block: 'center' });
		hItem.click();
		return { ok: true };
	}, { hour: parts.hour }).catch((e) => ({ ok: false, reason: e.message }));
	if (!timeRes || !timeRes.ok) return timeRes || { ok: false, reason: '视频号小时选择失败' };
	await sleep(300);

	const minRes = await root.evaluate(({ hour, minute }) => {
		function findDeep(node, sel) {
			try { const h = node.querySelector(sel); if (h) return h; } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
			return null;
		}
		const tdl = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__time');
		if (!tdl) return { ok: false, reason: '未找到视频号分钟列表' };
		const mList = Array.from(tdl.querySelectorAll('ol.weui-desktop-picker__time__minute li'));
		const mItem = mList.find((li) => (li.innerText || li.textContent || '').trim() === minute);
		if (!mItem) return { ok: false, reason: `视频号时间面板未找到分钟「${minute}」` };
		if (/disabled/i.test(String(mItem.className || ''))) {
			return { ok: false, reason: `视频号「${hour}:${minute}」已置灰不可选（视频号可能要求更长提前量，请设更晚时间）` };
		}
		mItem.scrollIntoView({ block: 'center' });
		mItem.click();
		return { ok: true };
	}, { hour: parts.hour, minute: parts.minute }).catch((e) => ({ ok: false, reason: e.message }));
	if (!minRes || !minRes.ok) return minRes || { ok: false, reason: '视频号分钟选择失败' };
	await sleep(350);

	// 步骤 3：再点一次目标日期单元格，触发 WeUI 向父表单 commit 完整「日期 + 时分」
	const dayRes = await pickShipinhaoDay();
	if (!dayRes || !dayRes.ok) return dayRes || { ok: false, reason: '视频号日期提交失败' };
	await sleep(450);

	// 步骤 4：收起弹层并**等待 Vue 异步周期结束**后，同时读回输入框显示值与父表单真实 `time` 双重校验！
	await root.evaluate(() => {
		function findDeep(node, sel) {
			try { const h = node.querySelector(sel); if (h) return h; } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
			return null;
		}
		const lbl = findDeep(document, 'div.post-time-wrap .label');
		if (lbl) lbl.click();
	}).catch(() => {});
	await sleep(500);

	const verified = await root.evaluate(() => {
		function findDeep(node, sel) {
			try { const h = node.querySelector(sel); if (h) return h; } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) { const r = findDeep(el.shadowRoot, sel); if (r) return r; }
			return null;
		}
		const inp = findDeep(document, 'div.post-time-wrap dl.weui-desktop-picker__date > dt input');
		const actual = inp ? String(inp.value || '').trim() : '';
		let modelTs = null;
		const wrap = findDeep(document, 'div.post-time-wrap');
		if (wrap && wrap.__vueParentComponent) {
			const st = wrap.__vueParentComponent.setupState || wrap.__vueParentComponent.data || {};
			const raw = st.time && typeof st.time === 'object' && 'value' in st.time ? st.time.value : st.time;
			if (typeof raw === 'number' && raw > 1e12) modelTs = raw;
		}
		return { actual, modelTs };
	}).catch(() => ({ actual: '', modelTs: null }));

	const actual = verified.actual || '';
	const okDate = actual.includes(parts.date) || actual.includes(parts.dateSlash);
	const okTime = actual.includes(parts.time);
	if (!okDate || !okTime) {
		return { ok: false, reason: `视频号时间未生效（期望 ${parts.text}，实际 ${actual || '空'}）` };
	}
	if (verified.modelTs && Math.abs(verified.modelTs - parts.ts) > 90 * 1000) {
		const mParts = partsOf(verified.modelTs);
		return {
			ok: false,
			reason: `视频号表单内部时间未同步（界面显示 ${actual}，但表单实际值仍是 ${mParts ? mParts.text : verified.modelTs}）`,
		};
	}
	return { ok: true, actual };
}

/**
 * 2) B站（自定义 div 下拉 `div.date-picker-date` + `div.date-picker-timer`，绝对不碰时区 input）：
 */
async function setBilibiliDateTime(root, parts) {
	// 等日期/时间自定义下拉出现
	let ready = false;
	for (let i = 0; i < 16; i++) {
		ready = await root.evaluate(() => {
			return !!(document.querySelector('.time-switch-wrp .date-picker-date') && document.querySelector('.time-switch-wrp .date-picker-timer'));
		}).catch(() => false);
		if (ready) break;
		await sleep(350);
	}
	if (!ready) return { ok: false, reason: 'B站开启定时开关后未出现日期/时间下拉（.date-picker-date / .date-picker-timer）' };

	// 步骤 1：设置日期（若当前已显示目标日期则直接跳过）
	const curDate = await root.evaluate(() => {
		const el = document.querySelector('.time-switch-wrp .date-picker-date p.date-show');
		return el ? (el.innerText || el.textContent || '').trim() : '';
	}).catch(() => '');

	if (curDate !== parts.date) {
		await root.evaluate(() => {
			const el = document.querySelector('.time-switch-wrp .date-picker-date');
			if (el) { el.scrollIntoView({ block: 'center' }); el.click(); }
		}).catch(() => {});
		await sleep(400);

		const dRes = await root.evaluate(async ({ yearNum, monthNum, day }) => {
			const box = document.querySelector('.time-switch-wrp .date-picker-container, .date-picker-container');
			if (!box) return { ok: false, reason: 'B站日期下拉未展开' };
			const readYm = () => {
				const nav = box.querySelector('.date-picker-nav-title');
				const m = nav && (nav.innerText || '').match(/(\d{4})年\s*(\d{1,2})月/);
				return m ? { y: Number(m[1]), m: Number(m[2]) } : null;
			};
			// ⚠ 2026-11-30 实测：原「下月 = 倒数第 2 个箭头」直接 dispatchEvent 连点，
			//   但日历是受控组件，连点会互相覆盖 / 点击后需等异步重渲染；且 svg 顺序曾被误解。
			//   改为：每个箭头按几何位置判定左右（x 坐标最大=最右=下月），点一次就等标题真正变化。
			const targetIdx = yearNum * 12 + (monthNum - 1);
			const clickBtnByX = (rightward) => {
				const wrap = box.querySelector('.date-picker-nav-wrp svg');
				const scope = wrap ? wrap.parentElement : box;
				const cands = Array.from(box.querySelectorAll('.date-picker-nav-wrp svg, .date-picker-nav-wrp button, .date-picker-nav-wrp i, .date-picker-nav-wrp span'))
					.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
				if (!cands.length) return false;
				const withX = cands.map((el) => ({ el, x: el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2 }));
				withX.sort((a, b) => a.x - b.x);
				const pick = rightward ? withX[withX.length - 1] : withX[0];
				if (!pick) return false;
				const t = pick.el.closest('button, a, [role="button"]') || pick.el;
				t.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
				t.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
				return true;
			};
			for (let step = 0; step < 5; step++) {
				const cur = readYm();
				if (!cur) break;
				const curIdx = cur.y * 12 + (cur.m - 1);
				if (curIdx === targetIdx) break;
				const rightward = curIdx < targetIdx;
				if (!clickBtnByX(rightward)) break;
				// 等受控组件重渲染后再判断
				let changed = false;
				for (let k = 0; k < 24; k++) {
					await new Promise((r) => setTimeout(r, 50));
					const c = readYm();
					if (c && (c.y * 12 + (c.m - 1)) !== curIdx) { changed = true; break; }
				}
				if (!changed) break;
			}
			const after = readYm();
			const onTarget = !!after && after.y === yearNum && after.m === monthNum;
			const items = Array.from(box.querySelectorAll('.date-wrp .date-picker-body-item'));
			for (const it of items) {
				const txt = (it.innerText || it.textContent || '').trim();
				if (txt !== String(day)) continue;
				if (/disabled/i.test(String(it.className || ''))) continue;
				it.click();
				return { ok: true };
			}
			return { ok: false, reason: `B站日期 ${yearNum}-${monthNum}-${day} 不可选` + (onTarget ? '（目标月内该日已置灰，超出 15 天范围或早于今天）' : `（日历未翻到 ${monthNum} 月，当前 ${after ? after.y + '-' + after.m : '?'}）`) };
		}, { yearNum: parts.yearNum, monthNum: parts.monthNum, day: parts.day }).catch((e) => ({ ok: false, reason: e.message }));
		if (!dRes || !dRes.ok) return dRes || { ok: false, reason: 'B站日期选择失败' };
		await sleep(350);
	}

	// 步骤 2：点开时间下拉 `.date-picker-timer`，分别点选「时」列与「分」列
	await root.evaluate(() => {
		const el = document.querySelector('.time-switch-wrp .date-picker-timer');
		if (el) { el.scrollIntoView({ block: 'center' }); el.click(); }
	}).catch(() => {});
	await sleep(400);

	const hRes = await root.evaluate(({ hour }) => {
		const box = document.querySelector('.time-switch-wrp .time-picker-container, .time-picker-container');
		if (!box) return { ok: false, reason: 'B站时间下拉未展开（.time-picker-container）' };
		const cols = Array.from(box.querySelectorAll('.time-picker-panel-select-wrp'));
		if (cols.length < 2) return { ok: false, reason: 'B站时间面板列数异常' };
		const hItems = Array.from(cols[0].querySelectorAll('.time-picker-panel-select-item'));
		const hit = hItems.find((x) => (x.innerText || x.textContent || '').trim() === hour);
		if (!hit) return { ok: false, reason: `B站时间面板未找到小时「${hour}」` };
		if (/disabled/i.test(String(hit.className || ''))) {
			return { ok: false, reason: `B站小时「${hour}时」已置灰不可选` };
		}
		hit.scrollIntoView({ block: 'center' });
		hit.click();
		return { ok: true };
	}, { hour: parts.hour }).catch((e) => ({ ok: false, reason: e.message }));
	if (!hRes || !hRes.ok) return hRes || { ok: false, reason: 'B站小时选择失败' };
	await sleep(300);

	const mRes = await root.evaluate(({ hour, minute, minuteNum }) => {
		const box = document.querySelector('.time-switch-wrp .time-picker-container, .time-picker-container');
		if (!box) return { ok: false, reason: 'B站时间下拉已关闭' };
		const cols = Array.from(box.querySelectorAll('.time-picker-panel-select-wrp'));
		if (cols.length < 2) return { ok: false, reason: 'B站分钟列不存在' };
		const mItems = Array.from(cols[1].querySelectorAll('.time-picker-panel-select-item'));
		const enabled = mItems.filter((x) => !/disabled/i.test(String(x.className || '')));
		// 优先精确匹配分钟；若 B站分钟列表为 5 分钟步进（如 00/05/10/15），自动向上取最近可用分钟并提示
		let hit = enabled.find((x) => (x.innerText || x.textContent || '').trim() === minute);
		let snapped = '';
		if (!hit && enabled.length) {
			hit = enabled.find((x) => Number((x.innerText || '').trim()) >= minuteNum) || enabled[enabled.length - 1];
			if (hit) snapped = `${hour}:${(hit.innerText || '').trim()}`;
		}
		if (!hit) return { ok: false, reason: `B站「${hour}:${minute}」所在分钟全部不可选（请设更晚时间）` };
		hit.scrollIntoView({ block: 'center' });
		hit.click();
		return { ok: true, pickedMin: (hit.innerText || '').trim(), snapped };
	}, { hour: parts.hour, minute: parts.minute, minuteNum: parts.minuteNum }).catch((e) => ({ ok: false, reason: e.message }));
	if (!mRes || !mRes.ok) return mRes || { ok: false, reason: 'B站分钟选择失败' };
	await sleep(350);

	// 步骤 3：收起弹层并读回真实显示文本验证
	const readBack = await root.evaluate(() => {
		const tip = document.querySelector('.time-switch-wrp-text');
		if (tip) tip.click();
		const d = document.querySelector('.time-switch-wrp .date-picker-date p.date-show');
		const t = document.querySelector('.time-switch-wrp .date-picker-timer p.date-show');
		return {
			date: d ? (d.innerText || d.textContent || '').trim() : '',
			time: t ? (t.innerText || t.textContent || '').trim() : '',
		};
	}).catch(() => ({ date: '', time: '' }));
	await sleep(250);

	const expectTime = mRes.snapped || parts.time;
	const okDate = readBack.date === parts.date;
	const okTime = readBack.time === expectTime || readBack.time === parts.time;
	if (!okDate || !okTime) {
		return { ok: false, reason: `B站时间未生效（期望 ${parts.date} ${expectTime}，实际 ${readBack.date} ${readBack.time}）` };
	}
	return {
		ok: true,
		actual: `${readBack.date} ${readBack.time}`,
		snappedNote: mRes.snapped ? `B站仅支持 5 分钟步进，已自动对齐至 ${readBack.time}` : '',
	};
}

/**
 * 3) 抖音（Semi Design DatePicker `.semi-datepicker input`）：
 */
async function setDouyinDateTime(page, root, parts) {
	const loc = root.locator('[class*="schedule-part"] .semi-datepicker input, [class*="schedule-part"] input[placeholder*="日期"]').first();
	let ready = false;
	for (let i = 0; i < 16; i++) {
		if (await loc.count().catch(() => 0) && await loc.isVisible().catch(() => false)) { ready = true; break; }
		await sleep(350);
	}
	if (!ready) return { ok: false, reason: '抖音切到「定时发布」后未出现日期时间输入框' };

	try {
		await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
		await loc.click({ timeout: 3000 });
		await sleep(350);
		await page.keyboard.press('ControlOrMeta+A').catch(() => {});
		await page.keyboard.press('Backspace').catch(() => {});
		await page.keyboard.type(parts.text, { delay: 30 });
		await sleep(250);
		await page.keyboard.press('Enter').catch(() => {});
		await sleep(450);
	} catch (e) {
		return { ok: false, reason: '抖音日期时间输入失败：' + e.message };
	}

	let val = await loc.inputValue().catch(() => '');
	// 如果 Semi 没收下键盘回车，补一次 React 原生 setter + input/change
	if (!(val.includes(parts.date) && val.includes(parts.time))) {
		await loc.evaluate((el, v) => {
			try {
				const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
				desc.set.call(el, v);
			} catch { el.value = v; }
			el.dispatchEvent(new Event('input', { bubbles: true }));
			el.dispatchEvent(new Event('change', { bubbles: true }));
			el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
			el.blur();
		}, parts.text).catch(() => {});
		await sleep(400);
		val = await loc.inputValue().catch(() => '');
	}

	const okDate = val.includes(parts.date) || val.includes(parts.dateSlash);
	const okTime = val.includes(parts.time);
	if (!okDate || !okTime) {
		return { ok: false, reason: `抖音时间未生效（期望 ${parts.text}，实际 ${val || '空'}）` };
	}
	return { ok: true, actual: val };
}

/**
 * 通用兜底（YouTube / X / TikTok / Instagram）：穿透 Shadow DOM 并打 `data-pp-sched-id` 稳定标记。
 */
async function setGenericDateTime(page, root, parts) {
	const probed = await root.evaluate(() => {
		function queryAllDeep(node, sel, out = []) {
			try { for (const el of node.querySelectorAll(sel)) out.push(el); } catch {}
			let all = [];
			try { all = node.querySelectorAll('*'); } catch {}
			for (const el of all) if (el.shadowRoot) queryAllDeep(el.shadowRoot, sel, out);
			return out;
		}
		const vis = (el) => {
			const r = el.getBoundingClientRect();
			const st = getComputedStyle(el);
			return r.width > 12 && r.height > 12 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
		};
		for (const old of queryAllDeep(document, '[data-pp-sched-id]')) {
			try { old.removeAttribute('data-pp-sched-id'); } catch {}
		}
		const out = [];
		let seq = 0;
		for (const el of queryAllDeep(document, 'input')) {
			if (!vis(el) || el.disabled) continue;
			const type = (el.getAttribute('type') || 'text').toLowerCase();
			if (['file', 'radio', 'checkbox', 'hidden', 'button', 'submit'].includes(type)) continue;
			const ph = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.className || ''}`;
			if (/timezone|时区|标题|描述|search|搜索/i.test(ph)) continue;
			let kind = '';
			if (type === 'datetime-local') kind = 'datetime';
			else if (type === 'date') kind = 'date';
			else if (type === 'time') kind = 'time';
			else if (/日期|时间|date|time|picker/i.test(ph)) kind = /日期|date/i.test(ph) && /时间|time/i.test(ph) ? 'datetime' : (/日期|date/i.test(ph) ? 'date' : 'time');
			if (!kind) continue;
			const id = String(seq++);
			el.setAttribute('data-pp-sched-id', id);
			out.push({ id, kind, rawType: type });
		}
		if (out.length === 1 && out[0].rawType !== 'time' && out[0].rawType !== 'date') out[0].kind = 'datetime';
		return out;
	}).catch(() => []);
	if (!probed.length) return { ok: false, reason: '切到定时模式后没找到日期/时间输入框（页面可能改版）' };

	for (const item of probed) {
		const loc = root.locator(`input[data-pp-sched-id="${item.id}"]`).first();
		const val = item.kind === 'date' ? parts.date : item.kind === 'time' ? parts.time : parts.text;
		try {
			await loc.click({ timeout: 3000 });
			await page.keyboard.press('ControlOrMeta+A').catch(() => {});
			await page.keyboard.type(val, { delay: 30 });
			await page.keyboard.press('Enter').catch(() => {});
		} catch {}
		await sleep(300);
	}
	const vals = await root.evaluate(() => {
		return Array.from(document.querySelectorAll('input[data-pp-sched-id]')).map((el) => String(el.value || '')).filter(Boolean);
	}).catch(() => []);
	const hay = vals.join(' | ');
	if (!(hay.includes(parts.date) || hay.includes(parts.dateSlash)) || !hay.includes(parts.time)) {
		return { ok: false, reason: `时间未生效（期望 ${parts.text}，实际 ${hay || '空'}）` };
	}
	return { ok: true, actual: hay };
}

/**
 * 等 X 的「安排表」编辑器出现（2026-12-05 真机复盘新增）。
 *
 * 事故现场：点 [data-testid="scheduleOption"] 后，X 会异步跳到 /compose/post/schedule，
 * 弹窗里的 input[type=date]/input[type=time] 经常 2–5 秒后才挂载；旧逻辑固定 sleep(1500)
 * 就查一次，正好落在路由切换 / React 首次渲染的空窗期，于是误报「X 定时弹窗未出现」。
 * 这里改为轮询最多 timeoutMs，并兼容弹窗在同一个浏览器 context 的新标签页里打开。
 */
async function waitXScheduleEditor(page, timeoutMs = 20000) {
	const deadline = Date.now() + timeoutMs;
	const visibleDateInput = async (pg) => {
		if (!pg || pg.isClosed()) return null;
		try {
			const inp = pg.locator('input[type="date"]').last();
			if (await inp.count() && await inp.isVisible()) return { page: pg, dateInp: inp };
		} catch { /* 路由切换中 */ }
		return null;
	};
	while (Date.now() < deadline) {
		const hit = await visibleDateInput(page);
		if (hit) return { ok: true, ...hit };
		try {
			for (const pg of page.context().pages()) {
				if (pg === page || pg.isClosed()) continue;
				if (!/^https?:\/\/x\.com\//i.test(pg.url() || '')) continue;
				const other = await visibleDateInput(pg);
				if (other) return { ok: true, ...other };
			}
		} catch { /* context 已关闭 */ }
		await sleep(250);
	}
	return { ok: false };
}

/**
 * X（Twitter）原生「预排期帖子」：点 scheduleOption → 等编辑器 → 填日期/时间 → 确认 → 允许代点「安排表」。
 * 2026-11-30 真机实测：弹窗内是 input[type=date] / input[type=time]，
 * 确认按钮 [data-testid="scheduledConfirmationPrimaryAction"]（文案「确认」）；
 * 确认后编辑器显示「将于 YYYY年M月D日 下午HH:mm 发布」，右下按钮变成「安排表」。
 */
async function setXDDateTime(page, parts, { auto = true } = {}) {
	// 视频还在上传时不能定时，先等上传完成（进度条消失 + 发帖按钮可点）
	// 大视频（100MB+）X 上传可能 10–20 分钟，最长等 25 分钟；每 5 分钟报一次进度
	for (let i = 0; i < 300; i++) {
		const busy = await page.locator('[data-testid="progressBar-bar"]').first().isVisible().catch(() => false);
		const disabled = await page.locator('[data-testid="tweetButton"]').first().isDisabled().catch(() => false);
		if (!busy && !disabled) break;
		if (i > 0 && i % 60 === 0) {
			try { (await import('./lib.mjs')).log.info('X 视频仍在上传，已等待 ' + Math.round(i * 5 / 60) + ' 分钟…'); } catch {}
		}
		await sleep(5000);
	}
	const clickScheduleOption = async () => {
		const byTest = page.locator('[data-testid="scheduleOption"]').first();
		const byAria = page.getByRole('button', { name: '预排期帖子' }).first();
		const openBtn = (await byTest.count().catch(() => 0)) ? byTest : ((await byAria.count().catch(() => 0)) ? byAria : null);
		if (!openBtn) return false;
		await openBtn.scrollIntoViewIfNeeded().catch(() => {});
		// 带视频时播放器/遮罩层会挡住工具栏，普通 click 会被判定「被遮挡」→ 失败时退回 DOM click
		try { await openBtn.click({ timeout: 4000 }); return true; }
		catch {
			try {
				await page.evaluate(() => {
					const b = document.querySelector('[data-testid="scheduleOption"]')
						|| Array.from(document.querySelectorAll('button[aria-label]')).find((el) => (el.getAttribute('aria-label') || '').trim() === '预排期帖子');
					if (b) b.click();
				});
				return true;
			} catch { return false; }
		}
	};
	if (!(await clickScheduleOption())) return { ok: false, reason: '未找到 X 定时入口（scheduleOption / 预排期帖子）' };
	let editor = await waitXScheduleEditor(page, 20000);
	if (!editor.ok) {
		// 第一次点击可能被视频播放器遮罩吞掉；再点一次并继续等（只重试一次，避免反复开关弹窗）
		await clickScheduleOption();
		editor = await waitXScheduleEditor(page, 15000);
	}
	if (!editor.ok) return { ok: false, reason: 'X 定时弹窗未出现（点「预排期帖子」后 20 秒内没等到日期输入框）' };
	const workPage = editor.page;
	const dateInp = editor.dateInp;
	const timeInp = workPage.locator('input[type="time"]').last();
	if (!(await timeInp.count().catch(() => 0))) return { ok: false, reason: 'X 定时弹窗只有日期、没有时间输入框' };
	const setVal = async (loc, v) => loc.evaluate((el, val) => {
		const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		s.call(el, val);
		el.dispatchEvent(new Event('input', { bubbles: true }));
		el.dispatchEvent(new Event('change', { bubbles: true }));
	}, v);
	await setVal(dateInp, parts.date).catch(() => {});
	await setVal(timeInp, parts.time).catch(() => {});
	await sleep(500);
	let dv = await dateInp.inputValue().catch(() => '');
	let tv = await timeInp.inputValue().catch(() => '');
	if (dv !== parts.date || tv !== parts.time) {
		// 兜底：Playwright 的 fill 走完整的 input/change 流程，部分 React 版本只认它。
		try { await dateInp.fill(parts.date); await timeInp.fill(parts.time); } catch {}
		await sleep(300);
		dv = await dateInp.inputValue().catch(() => '');
		tv = await timeInp.inputValue().catch(() => '');
	}
	if (dv !== parts.date || tv !== parts.time) {
		return { ok: false, reason: `X 定时时间未写入（期望 ${parts.date} ${parts.time}，实际 ${dv || '空'} ${tv || '空'}）` };
	}
	const confirm = workPage.locator('[data-testid="scheduledConfirmationPrimaryAction"]').first();
	if (!(await confirm.count().catch(() => 0))) return { ok: false, reason: 'X 定时弹窗缺少「确认」按钮' };
	try { await confirm.click({ timeout: 5000 }); }
	catch {
		await workPage.evaluate(() => { const b = document.querySelector('[data-testid="scheduledConfirmationPrimaryAction"]'); if (b) b.click(); }).catch(() => {});
	}
	// 确认后等弹窗真正收起（X 会回到编辑器并显示「将于…发布」/「安排表」）。
	let confirmed = false;
	for (let i = 0; i < 30; i++) {
		await sleep(500);
		// 以「确认按钮是否消失」判断弹窗收起：X 的 input 是 opacity:0 的小尺寸控件，
		// 用 input.isVisible() 判断会误判（弹窗关了它仍可能是 visible=true）。
		const modalOpen = await confirm.isVisible().catch(() => false);
		const shown = await workPage.evaluate(() => document.body.innerText).catch(() => '');
		if (!modalOpen && /将于|Scheduled|安排表/i.test(shown)) { confirmed = true; break; }
	}
	if (!confirmed) return { ok: false, reason: 'X 定时确认后未回到编辑器（弹窗可能未通过校验）' };
	return { ok: true, actual: `${parts.date} ${parts.time}`, pendingClick: true, page: workPage };
}

/** 按各平台真实 DOM 点击提交按钮（先检查非禁用态，禁用时明确报错而非静默超时）。 */
async function clickSubmitButton(root, platformId, prof) {
	if (platformId === 'shipinhao') {
		return await root.evaluate(() => {
			function queryAllDeep(node, sel, out = []) {
				try { for (const el of node.querySelectorAll(sel)) out.push(el); } catch {}
				let all = [];
				try { all = node.querySelectorAll('*'); } catch {}
				for (const el of all) if (el.shadowRoot) queryAllDeep(el.shadowRoot, sel, out);
				return out;
			}
			const btns = queryAllDeep(document, 'div.form-btns button.weui-desktop-btn_primary');
			const target = btns.find((b) => {
				const r = b.getBoundingClientRect();
				return r.width > 10 && r.height > 10;
			});
			if (!target) return { clicked: false, reason: '未找到视频号「发表」按钮' };
			const disabled = !!target.disabled || /disabled/i.test(String(target.className || ''));
			if (disabled) {
				return { clicked: false, disabled: true, reason: '视频号「发表」按钮当前不可点（可能视频仍在上传/转码，或短标题/表单存在红字报错）' };
			}
			target.scrollIntoView({ block: 'center' });
			target.click();
			return { clicked: true, label: (target.innerText || '').trim() };
		}).catch((e) => ({ clicked: false, reason: e.message }));
	}

	if (platformId === 'douyin') {
		return await root.evaluate(() => {
			const btns = Array.from(document.querySelectorAll('button')).filter((b) => {
				const r = b.getBoundingClientRect();
				const t = (b.innerText || '').replace(/\s+/g, '').trim();
				return r.width > 30 && r.height > 20 && (t === '定时发布' || t === '发布') && !/暂存/.test(t);
			});
			const target = btns.find((b) => /primary/i.test(String(b.className || ''))) || btns[btns.length - 1];
			if (!target) return { clicked: false, reason: '未找到抖音「发布 / 定时发布」按钮' };
			if (target.disabled || /disabled/i.test(String(target.className || ''))) {
				return { clicked: false, disabled: true, reason: '抖音「发布」按钮当前不可点（视频可能仍在处理）' };
			}
			target.scrollIntoView({ block: 'center' });
			target.click();
			return { clicked: true, label: (target.innerText || '').trim() };
		}).catch((e) => ({ clicked: false, reason: e.message }));
	}

	if (platformId === 'bilibili') {
		return await root.evaluate(() => {
			const el = document.querySelector('span.submit-add, .submit-add');
			if (!el) return { clicked: false, reason: '未找到 B站「立即投稿 / 定时发布」按钮（.submit-add）' };
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) return { clicked: false, reason: 'B站投稿按钮不可见' };
			if (/disabled/i.test(String(el.className || ''))) {
				return { clicked: false, disabled: true, reason: 'B站投稿按钮当前不可点（视频可能仍在上传或有必填项未通过）' };
			}
			el.scrollIntoView({ block: 'center' });
			el.click();
			return { clicked: true, label: (el.innerText || '').trim() };
		}).catch((e) => ({ clicked: false, reason: e.message }));
	}

	if (platformId === 'x') {
		const btn = root.locator('[data-testid="tweetButton"]').first();
		if (!(await btn.count().catch(() => 0))) return { clicked: false, reason: '未找到 X「安排表」按钮（tweetButton）' };
		const disabled = await btn.isDisabled().catch(() => false);
		if (disabled) return { clicked: false, disabled: true, reason: 'X「安排表」按钮当前不可点（视频可能仍在上传/处理）' };
		const label = (await btn.innerText().catch(() => '')).trim();
		try { await btn.click({ timeout: 5000 }); }
		catch {
			await root.evaluate(() => { const b = document.querySelector('[data-testid="tweetButton"]'); if (b) b.click(); }).catch(() => {});
		}
		return { clicked: true, label };
	}

	for (const label of prof.submit || []) {
		const loc = root.getByRole('button', { name: label });
		const n = await loc.count().catch(() => 0);
		for (let i = 0; i < Math.min(n, 6); i++) {
			const el = loc.nth(i);
			if (!(await el.isVisible().catch(() => false))) continue;
			if (await el.isDisabled().catch(() => false)) continue;
			try { await el.click({ timeout: 6000 }); return { clicked: true, label }; } catch { /* 下一个 */ }
		}
	}
	return { clicked: false, reason: '没找到可点的「定时发布」按钮' };
}

/**
 * 主入口：给某个平台设置定时发布。
 * @returns {{ok:boolean, supported:boolean, applied:boolean, clicked:boolean, scheduledAt?:string, reason?:string}}
 */
export async function applySchedule(page, platformId, when, { auto = true } = {}) {
	if (!page) return { ok: false, supported: true, applied: false, clicked: false, reason: '没有可用页面（浏览器未打开）' };
	const prof = SCHEDULE_PROFILES[platformId];
	if (!prof) return { ok: false, supported: false, applied: false, clicked: false, reason: '该平台没有定时发布配置' };
	if (!prof.supported) return { ok: false, supported: false, applied: false, clicked: false, skipped: true, reason: prof.reason };
	const parts = partsOf(when);
	if (!parts) return { ok: false, supported: true, applied: false, clicked: false, reason: '定时时间不合法' };

	// 前置校验平台最小/最大提前量
	const leadMin = (parts.ts - Date.now()) / 60000;
	if (prof.minLeadMin && leadMin < prof.minLeadMin - 0.5) {
		const needTxt = prof.minLeadMin >= 60 ? `${Math.round(prof.minLeadMin / 60)} 小时` : `${prof.minLeadMin} 分钟`;
		return {
			ok: false, supported: true, applied: false, clicked: false,
			reason: `${platformId} 要求定时时间至少晚于当前 ${needTxt}（目标 ${parts.text} 仅提前约 ${Math.max(0, Math.round(leadMin))} 分钟）`,
		};
	}
	if (prof.maxLeadDays && leadMin > prof.maxLeadDays * 24 * 60) {
		return {
			ok: false, supported: true, applied: false, clicked: false,
			reason: `${platformId} 定时发布最多支持提前 ${prof.maxLeadDays} 天`,
		};
	}

	const root = await resolveFormFrame(page, platformId);
	log.info(`定时发布：${platformId} 目标 ${parts.text}（${auto ? '填好并代点「定时发布」' : '只填时间，按钮由你点'}）`);
	const mode = await pickScheduleMode(root, platformId, prof);
	if (!mode.ok) return { ok: false, supported: true, applied: false, clicked: false, reason: mode.reason };

	// 按平台真实选择器精确选定日期与时间并读回校验
	let pickRes;
	if (platformId === 'shipinhao') pickRes = await setShipinhaoDateTime(root, parts);
	else if (platformId === 'bilibili') pickRes = await setBilibiliDateTime(root, parts);
	else if (platformId === 'douyin') pickRes = await setDouyinDateTime(page, root, parts);
	else if (platformId === 'x') pickRes = await setXDDateTime(page, parts, { auto });
	else pickRes = await setGenericDateTime(page, root, parts);

	if (!pickRes || !pickRes.ok) {
		return {
			ok: false, supported: true, applied: false, clicked: false,
			reason: (pickRes && pickRes.reason) || `时间没设置成功（期望 ${parts.text}）`,
		};
	}

	const finalAt = pickRes.actual || parts.text;
	// X 的「安排表」编辑器可能在独立标签页里打开；提交按钮必须点在实际承载编辑器的页面上。
	const submitRoot = pickRes.page || root;
	let clicked = false;
	if (auto) {
		let submitRes = { clicked: false, reason: '' };
		for (let i = 0; i < 8; i++) {
			submitRes = await clickSubmitButton(submitRoot, platformId, prof);
			if (submitRes.clicked || !submitRes.disabled) break;
			await sleep(1000);
		}
		clicked = !!submitRes.clicked;
		if (!clicked) {
			return {
				ok: true, supported: true, applied: true, clicked: false, scheduledAt: finalAt,
				reason: `时间已设好（${finalAt}），但未自动点提交：${submitRes.reason || '请人工点一下发布'}`,
			};
		}
		await sleep(1200);
	}

	return {
		ok: true, supported: true, applied: true, clicked, scheduledAt: finalAt,
		...(pickRes.snappedNote ? { reason: pickRes.snappedNote } : {}),
	};
}

// 供回归脚本使用：只导出纯调度器，不暴露任何平台凭据或发布动作。
export const __test = { setXDDateTime, waitXScheduleEditor };

