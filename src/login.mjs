/**
 * 首次使用：登录各平台（登录态保存 .session/，之后长期免登录）
 * 用法：npm run login                    主号登录全部启用平台
 *       npm run login -- douyin          只登录某个平台
 *       npm run login -- --account push2 为其他账号登录（独立 profile .session/accounts/push2/）
 *       npm run login -- douyin --account push2
 */
import {openBrowser, loadConfig, waitEnter, log} from './lib.mjs';

const argv = process.argv.slice(2);
const ai = argv.indexOf('--account');
const accountKey = ai >= 0 ? (argv[ai + 1] || 'main') : 'main';
const only = argv.find((a) => !a.startsWith('--') && a !== accountKey);

console.log(`\n账号：${accountKey}${accountKey === 'main' ? '（现有登录态，无需重新登录已有平台）' : '（独立登录态 .session/accounts/' + accountKey + '/）'}\n`);

const ctx = await openBrowser(accountKey);
const page = ctx.pages()[0] || await ctx.newPage();
const cfg = loadConfig();

const accountDef = (cfg.accounts || []).find((a) => a.key === accountKey);
const allowed = accountDef?.platforms;
const entries = Object.entries(cfg.platforms).filter(([id, p]) =>
	p.enabled && (!only || id === only) && (!allowed || allowed.includes(id)));

console.log('即将逐个打开各平台登录页。请在浏览器里扫码/账号登录，登录好后回终端按回车。\n');

for (const [id, p] of entries) {
	log.step(`${p.name} 登录`);
	await page.goto(p.loginUrl, {waitUntil: 'domcontentloaded'}).catch(() => {});
	await waitEnter(`请在浏览器里完成【${p.name}】登录`);
	log.ok(`${p.name} 登录态已保存`);
}

console.log('\n\x1b[32m全部登录完成！以后直接 npm run publish 即可。\x1b[0m\n');
await ctx.close();
process.exit(0);
