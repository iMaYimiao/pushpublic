#!/usr/bin/env node
/**
 * B站 封面自动适配（可复用，16:9 / 3:4 通用）
 * 原理：B站 只认一张源图，4:3 与 16:9 都从它中心裁。把完整内容放进画面中间
 * 1440x1080（=裁切安全区），四周用自身模糊图补齐 → 中心裁 4:3/16:9 都不切内容。
 * 用法：node scripts/bili-cover-safe.mjs <输入图> <输出图>
 */
import sharp from 'sharp';
const [,, input, output] = process.argv;
if (!input || !output) { console.error('用法: node bili-cover-safe.mjs <输入图> <输出图>'); process.exit(1); }
const m = await sharp(input).metadata();
const W = 1920, H = 1080, SX = 240, SW = 1440, SH = 1080;
// 1) 底图：源图铺满 1920x1080 + 模糊，作为整张画布（不透明）
const bg = await sharp(input).resize(W, H, {fit:'cover'}).blur(30).modulate({brightness:1.03}).toBuffer();
// 2) 从中裁出 1440x1080 的安全区底（仍是模糊图，不透明）
const safeBg = await sharp(bg).extract({left:SX, top:0, width:SW, height:SH}).toBuffer();
// 3) 源图等比 contain 到 1440x1080；透明区露出底下的模糊图（不是黑色，因为底是不透明的）
const fg = await sharp(input).resize(SW, SH, {fit:'contain'}).png().toBuffer();
const safeArea = await sharp(safeBg).composite([{input:fg}]).png().toBuffer();
// 4) 把安全区放回去（left=240），得到完整 1920x1080
await sharp(bg).composite([{input:safeArea, left:SX, top:0}]).png().toFile(output);
console.log('written', output, '(源 '+m.width+'x'+m.height+' → 1920x1080 安全区)');
