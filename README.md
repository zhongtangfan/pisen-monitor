# PISEN 物联 · 随身 WiFi 电量监控 + 微信通知

针对 `http://pisenwl3.chenyuwulian.com/apps/index.html` 里的「智能诊断（故障排查）」做的外挂监控工具：
定时拉取设备电量/在线/信号数据，低于阈值或耗电异常时通过微信推送提醒，并附带一个本地电量曲线看板。

零依赖，只需 Node.js 18+。

---

## 一、先说结论（逆向分析结果）

| 问题 | 结论 |
| --- | --- |
| 能直接进「智能诊断」吗？ | 可以。登录后直达 `…/apps/index.html#/simcard/diagnosis/index?is_iot_manager=1&sn=<设备SN>`。页面标题实际叫「故障排查」。 |
| 诊断页能看到电量吗？ | **看不到数值**。诊断页的「电池电量」一行是写死的，检测完成永远显示「正常」，代码里根本没拿 battery 参与判断。 |
| 哪里有电量百分比？ | 「设备管理」页（`#/simcard/deviceManage/index`）会把接口返回的 `battery` 显示成 `xx%`。 |
| 数据从哪来？ | 接口 `POST /api/service/index?_action=simcard/device`，入参 `{simcard_id}`，返回 `battery / is_online / rssi / linker_number / rpt_time / last_active_time` 等。 |
| 谁能拿到电量？ | 只有账号是**设备管理员**（`is_iot_manager == 1`）时，页面才显示「设备状态」区块，接口才返回电量等字段；普通用户只能看到实名/流量/套餐/卡状态。 |
| 平台自己会推微信吗？ | 不会。平台没有低电量推送，只能自己轮询 + 走第三方微信推送通道。 |

接口鉴权方式（已从 H5 前端 bundle 还原，本工具已内置）：

- 签名：`_sid = md5(JSON.stringify({app_id,app_key,timestamp,uuid,data}) + APP_ID + APP_SECRET + timestamp + uuid)`
- 令牌：请求头 `X-Token`，值就是登录后浏览器 `localStorage` 里的 `_USER_ACCESS_TOKEN`。

---

## 二、三步启用

### 第 1 步：拿 Token（约 1 分钟）

1. 电脑上用 Chrome / Edge 打开 <http://pisenwl3.chenyuwulian.com/apps/index.html>
2. 用手机号验证码或账号密码登录（登录页支持「验证码登录 / 账号密码登录」），进入首页并能看到你的设备。
3. 按 `F12` → 切到 **Console（控制台）**，粘贴执行：

```js
copy(localStorage.getItem('_USER_ACCESS_TOKEN'))
```

如果返回 `null`，执行 `Object.keys(localStorage)` 看看有哪些键，或执行下面这段把所有含 token 的键打印出来：

```js
Object.entries(localStorage).filter(([k]) => /token|auth/i.test(k)).forEach(([k, v]) => console.log(k, '=', v))
```

4. 把复制到的值写入配置：

```bash
cd "D:\WorkBuddy AI\pisen-monitor"
node monitor.js --set-token 粘贴你的Token
node monitor.js --once
```

`--once` 正常会打印类似：

```json
[{ "id": "123", "iccid": "8986...", "name": "PISEN-xxx", "isManager": true,
   "battery": 86, "online": true, "rssi": 65, "linkers": 2, "rate": null }]
```

- 如果提示 `认证失败 / 登录失效` → Token 复制错了或已过期，重新拿一次。
- 如果 `isManager: false` 且 `battery: null` → 该账号不是这台设备的管理员，看不到电量（需用购买/绑定设备的管理员账号）。

### 第 2 步：配一个微信推送通道（手机微信直接收，任选其一）

> 手机微信查看 → **首选 PushPlus 或 WxPusher**：消息通过公众号模板消息直接出现在微信聊天列表里，点开即可看到完整电量信息，不需要装任何 App。
> 企业微信群机器人发到的是「企业微信」而不是个人微信，不推荐用于手机微信场景。

**方案 A：PushPlus（最简单，1 分钟搞定，推荐）**

1. 手机或电脑打开 <https://www.pushplus.plus>，微信扫码登录
2. 复制页面上的 `token`（"一对一推送"用）
3. 配置：

```json
"pushplus": { "enabled": true, "token": "你的token", "topic": "" }
```

**方案 B：WxPusher（免费额度多，可推给多个微信、消息可回看）**

1. 打开 <https://wxpusher.zjiecode.com>，微信扫码登录 → 创建应用 → 复制 `appToken`
2. 用微信扫描应用二维码关注，在「我的 → UID」复制你的 UID
3. 配置：

```json
"wxpusher": { "enabled": true, "appToken": "AT_xxx", "uids": ["UID_xxx"], "topicIds": [] }
```

**方案 C：Server酱**（免费额度较少，够日常低电量提醒用）

1. 打开 <https://sct.ftqq.com>，微信扫码登录 → 复制 SendKey
2. 配置：

```json
"serverchan": { "enabled": true, "sendkey": "SCTxxx" }
```

**方案 D：企业微信群机器人**（发到企业微信 App；只有把企业绑定了「企业微信插件」才可能转到微信，不推荐）

```json
"wecom_bot": { "enabled": true, "webhook": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx" }
```

配好后发条测试消息，手机微信应立刻收到：

```bash
node monitor.js --test-notify
```

**想在手机微信里点开看电量曲线？** 本地看板 `127.0.0.1:8787` 手机访问不到，有两种办法：
- 不折腾：推送消息本身就是完整的（电量、在线、信号、连接数、耗电速率、预计可用时间），看消息就够；
- 想看图表：把监控部署到公网服务器（如之前那台腾讯云轻量服务器）并放行看板端口，然后在 `config.json` 填 `dashboard.public_url`（例如 `http://xxxxxxxxxx:8787`），之后每条推送末尾会自动带上「📊 查看手机看板」链接，手机微信里点开即可（看板已做手机适配）。

### 第 3 步：启动监控

```bash
cd "D:\WorkBuddy AI\pisen-monitor"
node monitor.js
```

- 本地看板：<http://127.0.0.1:8787>（当前电量、信号、连接数、耗电速率、预计可用时间、电量曲线，30 秒自动刷新）
- 日志：`logs/YYYY-MM-DD.log`；状态与历史采样：`data/state.json`

---

## 三、告警规则（都在 `config.json` 里改）

| 配置项 | 默认 | 含义 |
| --- | --- | --- |
| `poll_seconds` | 300 | 轮询间隔（秒），建议 ≥ 120，别把接口打太频繁 |
| `thresholds.low_battery` | 30 | 电量 ≤ 30% 提醒「电量偏低」 |
| `thresholds.critical_battery` | 15 | 电量 ≤ 15% 提醒「电量严重不足」（更短的冷却 30 分钟） |
| `thresholds.fast_drain_per_hour` | 15 | 近 60 分钟线性拟合耗电 ≥ 15%/小时 提醒「耗电过快」 |
| `thresholds.low_rssi` | 100 | rssi > 100 提醒「信号较差」 |
| `alert.cooldown_minutes` | 60 | 同一告警重复提醒的最小间隔（分钟） |
| `alert.notify_on_recover` | true | 恢复正常时发一条「✅ 已恢复」 |
| `alert.notify_on_start` | true | 启动时发一条通知 |
| `heartbeat_hours` | 12 | 每 N 小时发一次电量汇总（手机微信里定期报平安），0 = 关闭 |
| `devices` | [] | 只监控指定设备（填 simcard id 或 ICCID），空 = 全部管理员设备 |
| `dashboard.port` | 8787 | 看板端口 |
| `dashboard.public_url` | "" | 公网看板地址（部署到服务器后填），填了会在每条推送末尾附上手机可点的链接 |

推送消息示例：

```
🪫 PISEN-xxx：电量严重不足
- 设备：PISEN-xxx
- ICCID：8986...
- 当前电量：12%
- 在线状态：在线
- 信号强度：rssi 72（一般）
- 连接设备数：2
- 耗电速率：约 8.5%/小时（近 60 分钟 12 个采样）
- 预计可用：约 1.4 小时
- 异常项：电量严重不足（12%）
- 时间：2026-12-21 13:45:00
```

---

## 四、常驻运行

- **临时用**：开着命令行窗口跑 `node monitor.js` 即可。
- **Windows 开机自启**：任务计划程序 → 创建任务 → 触发器「登录时」→ 操作 `node`，参数 `monitor.js`，起始于 `D:\WorkBuddy AI\pisen-monitor`（或写一个 `start.bat` 双击）。
- **有服务器/软路由**：把整个目录拷过去 `node monitor.js`，配 `pm2 start monitor.js --name pisen-monitor`。

### 已部署：腾讯云轻量服务器（24 小时常驻）

- 服务器：`ubuntu@xx.xx.xx.xx`，代码在 `/home/ubuntu/pisen-monitor`，systemd 服务名 `pisen-monitor`（开机自启、崩溃自动重启）。
- 看板（公网，带访问口令）：`http://xx.xx.xx.xx:xx/?k=xxxxxxxxxx`，每条微信推送末尾都会带这个链接；无口令访问返回 403。
- **⚡ 实时查看**：看板顶部有「⚡ 实时查看使用情况」按钮，点击后立即向平台拉取一次最新数据，并进入实时模式（每 5 秒自动刷新，3 分钟后自动停止，可随时再点停止）。推送消息末尾也带「⚡ 实时查看使用情况」按钮（链接带 `live=1`），在微信里点开自动进入实时模式。实时模式会额外显示剩余流量与设备上报时间。
- 看板数据来源：`GET /api/state`（读缓存），`POST /api/refresh`（强制立即取数，3 秒内限一次，带口令 `k`）。
- **📶 流量使用情况**：看板顶部有「📶 流量使用情况」按钮，点击展开流量面板：本月已用 / 今日已用 / 昨日已用 / 近 7 日日均 / 套餐总量 / 剩余流量 / 可用流量 / 预计可用天数 / 套餐到期，附「本月已用占套餐」进度条、近 14 天每日用量柱状图和最近 7 天明细，可点「🔄 刷新」强制更新。数据来自 `simcard_default_check`（套餐汇总）+ `simcard/flow`（每日明细，`{simcard_id}` → `[{date, data_m(MB), last_data_time}]`），接口 `GET /api/flow` 缓存 60 秒。推送消息末尾也带「📶 流量使用情况」按钮（链接带 `flow=1`），在微信里点开自动展开面板。
- 常用命令：

```bash
ssh -i "D:\WorkBuddy AI\.workbuddy-ai\ssh\Tang.pem" ubuntu@xx.xx.xx.xx
sudo systemctl status pisen-monitor      # 查看状态
sudo systemctl restart pisen-monitor     # 重启
journalctl -u pisen-monitor -n 50        # 运行日志
tail -f ~/pisen-monitor/logs/$(date +%F).log   # 业务日志
```

- Token 过期后更新（在服务器上执行）：`cd ~/pisen-monitor && node monitor.js --set-token <新Token> && sudo systemctl restart pisen-monitor`
- 更新代码：把改动的文件 `scp` 到 `ubuntu@xx.xx.xx.xx:~/pisen-monitor/` 后 `sudo systemctl restart pisen-monitor`。

## 五、Token 自动续期（不用再手动抓 Token）

登录 Token 是 30 天有效的 JWT（`exp` 固定，不会滑动续期）。本 H5 没有「设置/找回密码」页面（那个链接是死链，后端也没有对应接口），所以最省事的方式是**在手机看板里用短信验证码续期**，全程不用电脑、不用 SSH。

**方式 A：手机看板短信续期（推荐）**

1. 在 `config.json` 的 `account.mobile` 填好手机号（已填 `xxxxxxxxxx`）。
2. 收到「⏰ 登录即将过期」微信提醒（过期前 3 天自动发，每天最多一条），或任何时候想续期：点推送里的「📊 查看手机看板」链接 → 顶部「🔑 登录有效期」卡片 → 点「发送验证码」→ 输入手机收到的验证码 → 点「登录续期」。
3. 成功后 Token 自动更新为新的 30 天，并收到「🔄 登录已续期」微信通知；监控自动恢复，不用重启服务。
4. 看板接口 `/api/token/sms`、`/api/token/login` 都需要访问口令 `k`，且短信只发给 `account.mobile` 里配置的号码，60 秒限一次。

**方式 B：短信验证码命令行续期（PC 上）**

```bash
node monitor.js --sms-login xxxxxxxxxx     # 手机收到验证码，输入即可，自动写入新 Token
sudo systemctl restart pisen-monitor        # 服务器上执行
```

**方式 C：账号密码自动续期（如果以后在别处设置了密码）**

```bash
node monitor.js --set-account 手机号 密码    # 之后过期前 3 天自动重新登录，无需任何操作
sudo systemctl restart pisen-monitor
```

**方式 D：浏览器复制法（保底）**

电脑浏览器登录页面 → F12 Console → `copy(localStorage.getItem('_USER_ACCESS_TOKEN'))` → `node monitor.js --set-token <新Token>`。

其他相关配置：`alert.notify_on_relogin`（默认 true，续期成功时推微信通知）；`node monitor.js --login` 可手动触发一次账号密码重新登录。

## 六、注意事项

1. **Token 是个人登录凭据**，等同于你的账号，不要发给别人或提交到公开仓库；`config.json` 已包含它（以及手机号等），注意保管，建议 `chmod 600 config.json`。
2. **Token 会过期**（30 天）。过期前 3 天会推提醒，点链接在手机看板上短信续期即可；过期后失效提醒里也带同一个链接。历史数据不丢。
3. **电量来自设备上报**，不是实时值，设备离线或休眠时 `rpt_time` 不更新，电量会停留在旧值，所以同时监控了「设备离线」。
4. **接口不是官方开放 API**，是从 H5 前端还原的，平台升级后签名/字段可能变化，届时需按报错调整（`--debug` 可打印接口原始返回）。
5. 只读操作：本工具只调用查询类接口（设备列表 / 设备信息），不会修改设备设置或产生任何费用。
