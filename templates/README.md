# 自己写签到脚本

大多数人用不到这里：装好插件，在 `⋯ → 每日签到` 里打开就行。

1. 把 `generic-script.example.json` 复制到 `signin.providers/`（和 `worker.json` 在同一个文件夹），文件名去掉 `.example`，把 `command` 换成你的脚本，`enabled` 改成 `true`；
2. 脚本要用的密钥只写在本机 `<dataDir>/.signin-env.json`（权限 `0600`，不进 Git、不经过服务器、网页上也看不到），用 `secretRef` 指过去：

```json
{ "my-checkin": { "MY_KEY": "..." } }
```

3. 脚本最后一行输出结果，三种写法任选一种：
   - JSON（推荐）：`{"status":"success","message":"领到积分","credits":100}`，`status` 可以是 `success`、`already`、`need_login`、`failed`；
   - 文字里带 `SUCCESS`、`ALREADY` 或 `NEED_LOGIN`；
   - 只看退出码：`0` 是成功，其他是失败。

要登录的可以加 `loginCommand`，控制台会在需要登录时显示“登录”按钮，点了就在那台电脑上运行它。

`command` 必须是一组文字（不经过 shell），只能来自本机的配置文件，网页上改不了。平台不允许的自动签到可能让账号受限制，用之前先看它的规则。
