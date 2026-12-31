# Soloyard 每日签到

[Soloyard](https://github.com/zhangyanping987/soloyard) 的可选功能，不能单独运行。在控制台点 `AI 工具 → 插件 → 可选功能 → 每日签到 → 安装`，不用自己下载。
装好后默认关闭，不想要了在同一个地方点“卸载”，主程序照常运行。

| 平台 | 怎么签 |
|---|---|
| WorkBuddy | 自动：每天运行一次命令行 `workbuddy checkin`，用的是你在那个命令行里的登录 |
| 豆包 | 提醒你自己点（Windows、Mac） |
| TRAE、Qoder、MiniMax Code | 装了才列出来，默认不勾；勾上就每天提醒你自己点。规则和数量以各家软件里写的为准 |

只能在软件里领的，只提醒，不模拟软件去领。这个插件自己不读、不存、不上传任何软件的登录信息。

用不用由你决定。平台没有提供自动签到时，自动签到可能让账号受限制；只签自己的账号，数量别多。

| 文件 | 作用 |
|---|---|
| `service.mjs` | 每天按时间签到、记录结果、打开登录窗口 |
| `plugins.mjs` | 各平台的签到写法，以及插件里 `signin` 一段的检查 |
| `routes.mjs` | 网页接口 `/api/signin/*` |
| `view.js`、`i18n-en.js` | 签到页、菜单、设置开关，和它们的英文 |
| `templates/` | 给会写脚本的人看的样例 |
| `test.mjs` | 测试。放在主程序的 `extensions/signin/` 里，跑 `npm test` 会自动带上 |

## 怎么用

- 在 `⋯ → 每日签到` 里按电脑打开、改时间、单独关掉某一个；关着时首页不出现任何签到信息，也不提醒；
- 需要登录时点「登录」：在**那台电脑**的屏幕上运行该签到配置里的 `loginCommand` 打开登录窗口，登好自动补签当天；没有 `loginCommand` 的走对应 AI 工具的登录；
- 每个节点各自负责本机已安装软件的每日自动打卡（`worker.json` 的 `signin` 段或 `./signin.providers/*.json`，示例模板见 `extensions/signin/templates/`）；
- 默认 `09:30` + `0~10` 分钟随机抖动，启动自动补跑当日未签；仅接受配置文件中的字符串数组 `command`（不走 shell），密钥仅存于 `<dataDir>/.signin-env.json`（`0600`）；
- 接口：`GET /api/signin/status`（支持跨节点只读查看）、`POST /api/signin/config`（开关、时间）、`POST /api/signin/login` 与 `/login/cancel`（主电脑可远程点，只接受签到 id，不接受命令）、`POST /api/signin/run`（严格 **loopback-only**，隧道/远程调用返回 `403`）；连续 3 天真实失败产生告警（`need_login` 不计入连续失败）。

AI 软件的工具：`fleet_signin_status` 看状态，`fleet_signin_run` 立即签到。

## 写在插件里

```json
"signin": { "mode": "auto", "tool": "my-ai", "args": ["checkin"], "platforms": ["*"] }
```

`auto` 每天运行一次命令；`manual` 只提醒，由人去软件里点，`how` 写点哪里。要同意以后才会运行。

## 改代码时注意

- 不加读取别的软件登录信息、冒充官方软件或躲检测的写法；平台不让程序签的，只做提醒。
- `plugins.mjs` 不能引用主程序的模块，主程序启动时就要读它。
