# pushpublic · 多平台发布助手

<img src="./assets/banner.svg" width="100%" alt="banner" />

![Node](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white) ![Playwright](https://img.shields.io/badge/Playwright-1.48-2EAD33?style=flat-square&logo=playwright&logoColor=white) ![License](https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square)

> 把一条做好的视频，半自动发到 **小红书 / 抖音 / 视频号 / B站 / YouTube / X**；
> 把一篇 Markdown，推进 **微信公众号草稿箱**。
>
> **发布按钮永远由人点** —— 这是设计红线，不是可配置项。

![发布控制台](web/console-preview.png)

---

## 为什么做这个

做内容的人都有一个共同的痛：**同一条视频要发 6 个平台，每个平台的上传页都不一样**。

复制标题、粘贴正文、传封面、选话题、勾原创……一条视频 20 分钟，六条就是两小时。而且平台改版频率极高，选择器三个月就废一次。

这个工具把「上传 + 填单」自动化，但**把最后那个「发布」按钮留给人**：

- 平台对自动化发布的风控是真实存在的（小红书实测：一次自动化操作就收到官方警告）
- 草稿可以自动存，发布必须人工确认
- 任何自动化都可能填错字段，人眼最后过一遍成本极低

## 能做什么

| 能力 | 说明 |
|---|---|
| **视频分发** | 自动打开 6 个平台的上传页 → 传视频 → 填标题/正文/话题 → **停下等你点发布** |
| **视频草稿** | B站 / 小红书 / 抖音 / 视频号自动存草稿；YouTube 走 Data API 上传为 private |
| **文章发布** | Markdown → 公众号排版 → 图片自动上传 → 直接进草稿箱 |
| **封面自适应** | 一张 3:4 或 16:9，自动裁出 8 个平台所需的全部比例 |
| **多账号隔离** | 每个账号独立浏览器 profile，登录态物理隔离，串行执行不串号 |
| **数据回环** | 发布后抓取各平台评论与互动数据，落盘 JSON 供复盘 |

### 支持的平台

| 平台 | 视频 | 草稿 | 文章 | 评论回环 |
|---|---|---|---|---|
| 小红书 | ✅ 半自动 | ✅ | ✅ 长文 | ✅ 含楼中楼 |
| 抖音 | ✅ 半自动 | ✅ | ✅ 图文 | ⚠️ 仅热评 ≤10 |
| 视频号 | ✅ 半自动 | ✅ | — | ✅ |
| B站 | ✅ 半自动 | ✅ | — | ✅ 官方 API |
| YouTube | ✅ 浏览器 / API | ✅ API | — | ✅ ≤100 条 |
| X (Twitter) | ✅ 半自动 | — | ✅ 摘要 | ✅ |
| 微信公众号 | — | ✅ API 直进草稿箱 | ✅ 全文+图片 | — |
| TikTok / Instagram | ✅ 适配器内置（需代理） | — | — | — |

---

## 快速开始

```bash
# 1. 安装依赖（Node.js >= 20）
npm install
npx playwright install chromium

# 2. 生成配置
cp config.example.json config.json
cp config.local.example.json config.local.json   # 真实凭据放这里，已在 .gitignore

# 3. 登录各平台（会弹出浏览器，扫码后回终端按回车）
npm run login

# 4. 起控制台（推荐日常入口）
npm run dashboard        # → http://127.0.0.1:30090
```

也行：

```bash
npm run publish -- ./video.mp4 --title "标题" --body "正文 #话题" --cover ./cover.png
npm run publish-article -- ~/note.md
```

---

## 架构

```
                       ┌──────────────┐
   视频 / Markdown ───▶│  core.mjs    │  统一发布引擎（单一事实源）
                       │  buildPlan() │  平台限长 / 话题去重 / 账号池
                       └──────┬───────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
  platforms.mjs        youtube_api.mjs         wechat.mjs
  浏览器适配器            YouTube Data API        公众号草稿 API
  （6 平台 + TikTok/IG）  （OAuth + 分片上传）     （material + draft）
        │
        ▼
  真实浏览器（Playwright 持久化登录态）
        │
        ▼
  上传完成 → 填好文案 → 停在发布按钮前
```

```
src/
├── core.mjs            # 发布引擎：buildPlan / runJobs / 限长 / md 解析 / 账号池
├── platforms.mjs       # 各平台适配器：上传 + 填单 + 传封面（含 draft 模式）
├── covers.mjs          # 封面比例自适应（3:4 / 16:9 → 全平台变体）
├── server.mjs          # 本地控制台服务（127.0.0.1:30090）
├── login.mjs           # 一次登录所有平台（支持多账号）
├── publish*.mjs        # CLI 薄壳
├── fetch_feedback.mjs  # 发布后评论/数据回环
├── youtube_api.mjs     # YouTube OAuth + resumable upload
└── wechat.mjs          # 公众号 API 封装
```

## 设计取舍

**1. 不做「全自动发布」。**
平台风控 + 不可逆的对外动作 = 必须留人工确认。所有适配器都设计成「填完就停」，剪贴板里还留一份文案兜底。

**2. 不做「假 API」。**
国内平台没有对个人开放的发布接口，只能走真实浏览器。所以选择器一定会有失效的一天——每个字段都准备了 2-3 个候选选择器，全失败时降级为「文案已复制，Cmd+V」。

**3. 凭据分流。**
`config.json` 只放结构配置（平台开关、上传页地址、账号列表），真实 appid/secret 全在 `config.local.json`。后者写在 `.gitignore` 里，权限 0600。

**4. 多账号物理隔离。**
每个账号一套独立浏览器 profile（`.session/accounts/<key>/`），不共享 Cookie，从根上避免串号。

**5. 单一事实源。**
控制台和 CLI 共用同一个 `core.mjs`，不会出现「命令行能发、界面发不出去」的分裂。

## 已知坑

| 问题 | 原因 | 处理 |
|---|---|---|
| 公众号 40164 | 新机器 IP 不在白名单 | 微信后台 → 开发设置 → IP 白名单 |
| 公众号 40007 | `draft/add` 强制需要 `thumb_media_id` | 已内置默认封面兜底 |
| YouTube 403 access_denied | OAuth 应用处于测试模式 | 加 Test users |
| 选择器失效 | 平台改版 | 文案已在剪贴板，手动粘贴兜底 |

## License

MIT
