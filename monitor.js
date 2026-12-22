'use strict';
/**
 * PISEN 物联「智能诊断 / 设备管理」电量监控 + 微信通知
 *
 * 用法：
 *   node monitor.js               启动轮询 + 本地看板
 *   node monitor.js --once        只拉一次数据并打印（用于验证 Token / 查看原始字段）
 *   node monitor.js --test-notify 发一条测试通知
 *   node monitor.js --set-token <TOKEN>  写入/更新 Token
 *   node monitor.js --no-dashboard 不启动本地看板
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const api = require('./lib/api');
const { notify, hasChannel } = require('./lib/notify');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const EXAMPLE_PATH = path.join(ROOT, 'config.example.json');
const STATE_PATH = path.join(ROOT, 'data', 'state.json');
const LOG_DIR = path.join(ROOT, 'logs');

const args = process.argv.slice(2);
const FLAG = {
  once: args.includes('--once'),
  debug: args.includes('--debug'),
  testNotify: args.includes('--test-notify'),
  noDashboard: args.includes('--no-dashboard'),
  setToken: args.includes('--set-token') ? String(args[args.indexOf('--set-token') + 1] ?? '') : null,
  setAccount: args.includes('--set-account')
    ? [String(args[args.indexOf('--set-account') + 1] ?? ''), String(args[args.indexOf('--set-account') + 2] ?? '')]
    : null,
  forceLogin: args.includes('--login'),
  smsLogin: args.includes('--sms-login') ? String(args[args.indexOf('--sms-login') + 1] ?? '') : null,
};

/* ------------------------------ 配置 ------------------------------ */
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    if (fs.existsSync(EXAMPLE_PATH)) {
      fs.copyFileSync(EXAMPLE_PATH, CONFIG_PATH);
      console.log('未找到 config.json，已从 config.example.json 生成。请先填写 token 和微信推送通道后重新运行。');
    } else {
      console.log('未找到 config.json');
    }
    process.exit(0);
  }
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/* ------------------------------ 日志 ------------------------------ */
function ts(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function log(...parts) {
  const line = `[${ts()}] ${parts.join(' ')}`;
  console.log(line);
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const f = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.log`);
    fs.appendFileSync(f, line + '\n', 'utf8');
  } catch (e) {
    /* ignore */
  }
}

/* ------------------------------ 状态 ------------------------------ */
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch (e) {
    return { devices: {} };
  }
}
function saveState(state) {
  try {
    if (!fs.existsSync(path.dirname(STATE_PATH))) fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tmp = STATE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, STATE_PATH);
  } catch (e) {
    log('保存状态失败:', e.message);
  }
}

/* ------------------------------ 工具 ------------------------------ */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function fmtTime(t) {
  if (!t) return '-';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return String(t);
  return ts(d);
}

/* ------------------------------ 取数 ------------------------------ */
function extractList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.list)) return data.list;
  if (data && Array.isArray(data.data)) return data.data;
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

async function fetchSimcards(cfg) {
  const opts = { token: cfg.token, host: cfg.api && cfg.api.host };
  // 与诊断页一致：user/simcard_default_check 返回完整字段（id / is_iot_manager / state / available_flow / package_enddate ...）
  const d = await api.simcardDefaultCheck(opts);
  if (d.code === 0 && d.data && (d.data.id || d.data.iccid)) {
    return { list: [d.data], source: 'user/simcard_default_check' };
  }
  if (d.code === -1) return { error: d.message || '登录失效', code: d.code };
  // 回退：设备列表（字段较少，通常没有 is_iot_manager，只能看网络状态）
  const r = await api.simcardList(opts);
  if (r.code === 0) {
    const list = extractList(r.data);
    if (list.length) return { list, source: 'user/simcard_list' };
  }
  if (r.code === -1) return { error: r.message || '登录失效', code: r.code };
  return { error: d.message || r.message || '获取设备失败', code: d.code };
}

async function fetchDevice(cfg, simcardId) {
  const opts = { token: cfg.token, host: cfg.api && cfg.api.host };
  return api.simcardDevice(simcardId, opts);
}

/* ------------------------------ 轮询一轮 ------------------------------ */
async function pollOnce(cfg, state) {
  const now = Date.now();
  const result = { t: now, devices: [], error: null };

  const sc = await fetchSimcards(cfg);
  if (sc.error) {
    result.error = sc.error;
    result.code = sc.code;
    return result;
  }

  const filter = Array.isArray(cfg.devices) && cfg.devices.length ? cfg.devices.map(String) : null;

  for (const s of sc.list) {
    const id = String(s.id ?? s.simcard_id ?? '');
    const iccid = String(s.iccid ?? '');
    const isManager = Number(s.is_iot_manager) === 1;
    if (filter && !filter.some((f) => f === id || f === iccid)) continue;

    const dev = {
      id,
      iccid,
      name: s.name || s.remark || s.group_name || iccid || id,
      isManager,
      sim: {
        state: s.state ?? '',
        is_smrz: s.is_smrz ?? '',
        available_flow: num(s.available_flow),
        month_flow: num(s.month_flow),
        residual_flow: num(s.residual_flow),
        residual_day: num(s.residual_day),
        package_flow: num(s.package_flow),
        package_enddate: s.package_enddate ?? '',
      },
      battery: null,
      online: null,
      rssi: null,
      linkers: null,
      rpt_time: null,
      last_active_time: null,
      raw: null,
      error: null,
    };

    if (isManager) {
      try {
        const r = await fetchDevice(cfg, id);
        if (r.code === 0 && r.data) {
          const d = r.data;
          dev.raw = FLAG.debug ? d : undefined;
          dev.battery = num(d.battery);
          dev.online = Number(d.is_online) === 1;
          dev.rssi = num(d.rssi);
          dev.linkers = num(d.linker_number);
          dev.rpt_time = d.rpt_time ?? null;
          dev.last_active_time = d.last_active_time ?? null;
          dev.name = s.name || s.remark || d.remark || d.ssid || iccid || id;
        } else if (r.code === -1) {
          result.error = r.message || '登录失效';
          result.code = r.code;
          return result;
        } else {
          dev.error = r.message || '设备信息获取失败';
        }
      } catch (e) {
        dev.error = e.message;
      }
    }
    result.devices.push(dev);
  }

  // 写入状态与历史
  for (const dev of result.devices) {
    const rec = (state.devices[dev.id] = state.devices[dev.id] || { history: [], alerts: {}, rate: null });
    rec.iccid = dev.iccid;
    rec.name = dev.name;
    rec.isManager = dev.isManager;
    rec.sim = dev.sim;
    rec.last = {
      t: now,
      battery: dev.battery,
      online: dev.online,
      rssi: dev.rssi,
      linkers: dev.linkers,
      rpt_time: dev.rpt_time,
      last_active_time: dev.last_active_time,
      error: dev.error || null,
    };
    if (dev.isManager && dev.battery !== null) {
      const h = rec.history;
      const lastH = h[h.length - 1];
      // 实时刷新时避免把曲线采样打得太密：至少间隔 60 秒，或电量发生变化时记录
      if (!lastH || now - lastH.t >= 60000 || lastH.b !== dev.battery) h.push({ t: now, b: dev.battery, on: dev.online ? 1 : 0, rssi: dev.rssi ?? 0, lk: dev.linkers ?? 0 });
      if (h.length > 2016) h.splice(0, h.length - 2016);
    }
    // 耗电速率（最近 N 分钟线性回归斜率）
    rec.rate = computeRate(rec.history, cfg);
  }
  state.updatedAt = now;
  return result;
}

function computeRate(history, cfg) {
  if (!history || history.length < 2) return null;
  const winMin = Number((cfg.thresholds && cfg.thresholds.rate_window_minutes) || 60);
  const now = history[history.length - 1].t;
  const pts = history.filter((p) => now - p.t <= winMin * 60 * 1000 && p.b !== null && p.b !== undefined);
  if (pts.length < 2) return null;
  const spanH = (pts[pts.length - 1].t - pts[0].t) / 3600000;
  if (spanH < 0.1) return null;
  // 最小二乘斜率（%/小时，负值表示电量在涨）
  const n = pts.length;
  const xs = pts.map((p) => (p.t - pts[0].t) / 3600000);
  const ys = pts.map((p) => p.b);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let numr = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    numr += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) * (xs[i] - mx);
  }
  if (den === 0) return null;
  const slope = numr / den; // %/h
  const dropPerHour = -slope; // 正数=耗电速度
  return { dropPerHour: Number(dropPerHour.toFixed(2)), samples: n, windowMin: winMin, spanMin: Number(((pts[pts.length - 1].t - pts[0].t) / 60000).toFixed(1)) };
}

/* ------------------------------ 告警判断 ------------------------------ */
function evaluateAlerts(dev, rec, cfg) {
  const th = cfg.thresholds || {};
  const low = num(th.low_battery) ?? 30;
  const crit = num(th.critical_battery) ?? 15;
  const fast = num(th.fast_drain_per_hour) ?? 15;
  const rssiMax = num(th.low_rssi) ?? 100;

  const triggers = [];
  if (dev.isManager) {
    if (dev.battery !== null) {
      if (dev.battery <= crit) triggers.push({ key: 'critical', level: 'critical', text: `电量严重不足（${dev.battery}%）` });
      else if (dev.battery <= low) triggers.push({ key: 'low', level: 'warn', text: `电量偏低（${dev.battery}%）` });
    }
    if (rec.rate && rec.rate.dropPerHour >= fast && (dev.battery === null || dev.battery <= 90)) {
      triggers.push({ key: 'fast_drain', level: 'warn', text: `耗电过快（约 ${rec.rate.dropPerHour}%/小时）` });
    }
    if (dev.online === false) triggers.push({ key: 'offline', level: 'warn', text: '设备离线' });
    if (dev.online === true && dev.rssi !== null && dev.rssi > rssiMax) {
      triggers.push({ key: 'low_rssi', level: 'info', text: `信号较差（rssi=${dev.rssi}）` });
    }
  }
  return triggers;
}

const ALERT_TITLES = {
  critical: '电量严重不足',
  low: '电量偏低',
  fast_drain: '耗电过快',
  offline: '设备离线',
  low_rssi: '信号较差',
};

function buildMessage(dev, rec, triggers) {
  const lines = [];
  const emoji = triggers.some((x) => x.level === 'critical') ? '🪫' : '🔋';
  const main = triggers[0];
  const title = `${emoji} ${dev.name || dev.iccid}：${triggers.map((x) => ALERT_TITLES[x.key]).join(' / ')}`;
  lines.push(`- 设备：**${dev.name || '-'}**`);
  if (dev.iccid) lines.push(`- ICCID：${dev.iccid}`);
  if (dev.battery !== null) lines.push(`- 当前电量：**${dev.battery}%**`);
  if (dev.online !== null) lines.push(`- 在线状态：${dev.online ? '在线' : '离线'}`);
  if (dev.rssi !== null && dev.rssi > 0) lines.push(`- 信号强度：rssi ${dev.rssi}${dev.rssi <= 60 ? '（非常好）' : dev.rssi <= 70 ? '（良好）' : dev.rssi <= 80 ? '（一般）' : dev.rssi <= 90 ? '（稍弱）' : '（较差）'}`);
  if (dev.linkers !== null) lines.push(`- 连接设备数：${dev.linkers}`);
  if (rec.rate && rec.rate.dropPerHour > 0.3) {
    lines.push(`- 耗电速率：约 **${rec.rate.dropPerHour}%/小时**（近 ${rec.rate.spanMin} 分钟 ${rec.rate.samples} 个采样）`);
    if (dev.battery !== null && rec.rate.dropPerHour > 0.3) {
      const hLeft = dev.battery / rec.rate.dropPerHour;
      lines.push(`- 预计可用：约 **${hLeft >= 1 ? hLeft.toFixed(1) + ' 小时' : Math.max(1, Math.round(hLeft * 60)) + ' 分钟'}**（按当前耗电速度估算）`);
    }
  }
  lines.push(`- 异常项：${triggers.map((x) => x.text).join('；')}`);
  lines.push(`- 时间：${ts(new Date())}`);
  return { title, markdown: lines.join('\n') };
}

function buildRecoverMessage(dev, rec, recoveredKeys) {
  const title = `✅ ${dev.name || dev.iccid}：已恢复正常`;
  const lines = [
    `- 设备：**${dev.name || '-'}**`,
    dev.battery !== null ? `- 当前电量：**${dev.battery}%**` : null,
    dev.online !== null ? `- 在线状态：${dev.online ? '在线' : '离线'}` : null,
    dev.rssi !== null && dev.rssi > 0 ? `- 信号强度：rssi ${dev.rssi}` : null,
    `- 恢复项：${recoveredKeys.map((k) => ALERT_TITLES[k] || k).join('、')}`,
    `- 时间：${ts(new Date())}`,
  ].filter(Boolean);
  return { title, markdown: lines.join('\n') };
}

// 配置了公网看板地址时，在消息末尾附上手机可点的链接（需把看板部署到公网服务器并放行端口）
function withLink(cfg, md) {
  const url = cfg && cfg.dashboard && cfg.dashboard.public_url;
  if (!url) return md;
  const sep = url.includes('?') ? '&' : '?';
  const liveUrl = url + sep + 'live=1';
  const flowUrl = url + sep + 'flow=1';
  return `${md}\n\n[📊 查看手机看板](${url})\n[⚡ 实时查看使用情况](${liveUrl})\n[📶 流量使用情况](${flowUrl})`;
}

async function processAlerts(cfg, state, pollResult) {
  const alertCfg = cfg.alert || {};
  const cooldownMs = (num(alertCfg.cooldown_minutes) ?? 60) * 60000;
  const critCooldownMs = (num(alertCfg.critical_cooldown_minutes) ?? 30) * 60000;
  const notifyRecover = alertCfg.notify_on_recover !== false;
  const notifyFn = cfg.notify || {};

  for (const dev of pollResult.devices) {
    const rec = state.devices[dev.id];
    if (!rec) continue;
    rec.alerts = rec.alerts || {};
    const triggers = evaluateAlerts(dev, rec, cfg);
    const now = Date.now();
    const activeKeys = new Set(triggers.map((x) => x.key));

    // 恢复通知
    if (notifyRecover) {
      const recovered = [];
      for (const key of Object.keys(rec.alerts)) {
        const a = rec.alerts[key];
        if (a && a.active && !activeKeys.has(key)) {
          a.active = false;
          a.lastRecover = now;
          recovered.push(key);
        }
      }
      if (recovered.length) {
        const msg = buildRecoverMessage(dev, rec, recovered);
        log(`恢复通知 → ${dev.name}: ${recovered.join(',')}`);
        if (hasChannel(notifyFn)) {
          const r = await notify(notifyFn, msg.title, withLink(cfg, msg.markdown));
          log('  推送结果:', JSON.stringify(r.results));
        }
      }
    }

    // 触发通知（带冷却）
    const toSend = [];
    for (const tr of triggers) {
      const a = (rec.alerts[tr.key] = rec.alerts[tr.key] || { active: false, lastSent: 0 });
      const cd = tr.key === 'critical' ? critCooldownMs : cooldownMs;
      if (!a.active || now - a.lastSent >= cd) toSend.push(tr);
    }
    if (toSend.length) {
      const msg = buildMessage(dev, rec, toSend);
      log(`触发告警 → ${dev.name}: ${toSend.map((x) => x.key).join(',')}`);
      const hasChan = hasChannel(notifyFn);
      let sentOk = false;
      let errText = '';
      if (hasChan) {
        const r = await notify(notifyFn, msg.title, withLink(cfg, msg.markdown));
        sentOk = r.ok;
        errText = r.results.filter((x) => !x.ok).map((x) => `${x.channel}: ${x.error}`).join('; ');
        log('  推送结果:', JSON.stringify(r.results));
      } else {
        log('  （未配置任何微信推送通道，仅记录日志）');
      }
      // 已配置通道但发送失败时保持未激活，下一轮自动重试；未配置通道则直接标记，避免刷屏
      for (const tr of toSend) {
        const a = rec.alerts[tr.key];
        if (hasChan && !sentOk) {
          a.lastError = errText;
          continue;
        }
        a.active = true;
        a.lastSent = now;
        a.lastText = tr.text;
        if (sentOk) a.lastSentOk = now;
      }
    }
  }
}

/* ------------------------------ Token 自动续期 ------------------------------ */
function hasAccount(cfg) {
  const a = cfg.account || {};
  return !!(a.user_name && a.password);
}

let lastRenewTry = 0;

/**
 * 用账号密码重新登录换新 Token；成功则写回 config.json 并推送一条"已自动续期"通知
 * @returns {Promise<boolean>}
 */
async function tryRelogin(cfg, reason) {
  const acc = cfg.account || {};
  if (!acc.user_name || !acc.password) {
    log('未配置账号密码，无法自动续期（可用 node monitor.js --set-account <手机号> <密码> 配置）');
    return false;
  }
  log(`尝试账号密码自动登录（${reason}）…`);
  try {
    const r = await api.loginPassword(
      { userName: acc.user_name, password: acc.password, mobile: acc.mobile || (/^1\d{10}$/.test(acc.user_name) ? acc.user_name : '') },
      { host: cfg.api && cfg.api.host }
    );
    if (r.code === 0 && r.data && r.data.access_token) {
      cfg.token = r.data.access_token;
      saveConfig(cfg);
      const exp = api.decodeJwtExp(cfg.token);
      log(`自动续期成功，新 Token 有效期至 ${exp ? ts(new Date(exp)) : '-'}`);
      if ((!cfg.alert || cfg.alert.notify_on_relogin !== false) && hasChannel(cfg.notify)) {
        const r2 = await notify(
          cfg.notify,
          '🔄 PISEN 电量监控：登录已自动续期',
          withLink(cfg, `已用账号密码自动重新登录成功，监控继续运行，无需手动操作。\n\n- 触发原因：${reason}\n- 新有效期至：${exp ? ts(new Date(exp)) : '-'}\n- 时间：${ts()}`)
        );
        log('  续期通知:', JSON.stringify(r2.results));
      }
      return true;
    }
    log('自动登录失败:', r.message || JSON.stringify(r).slice(0, 160));
    return false;
  } catch (e) {
    log('自动登录异常:', e.message);
    return false;
  }
}

// 到期前 3 天内主动续期（有密码：自动重登；没密码但有手机号：推提醒引导到手机看板短信续期，每天最多一次）
let lastExpiryRemind = 0;
async function maybeAutoRenew(cfg) {
  const exp = api.decodeJwtExp(cfg.token);
  if (!exp) return;
  const daysLeft = (exp - Date.now()) / 86400000;
  if (daysLeft > 3) return;

  if (hasAccount(cfg)) {
    if (Date.now() - lastRenewTry < 6 * 3600000) return;
    lastRenewTry = Date.now();
    log(`Token 剩余 ${daysLeft.toFixed(1)} 天，尝试提前自动续期…`);
    await tryRelogin(cfg, `Token 即将过期（剩余 ${daysLeft.toFixed(1)} 天）`);
    return;
  }

  const mobile = (cfg.account && cfg.account.mobile) || '';
  if (!mobile) return;
  if (Date.now() - lastExpiryRemind < 24 * 3600000) return;
  lastExpiryRemind = Date.now();
  log(`Token 剩余 ${daysLeft.toFixed(1)} 天，发送短信续期提醒`);
  if (hasChannel(cfg.notify)) {
    const r = await notify(
      cfg.notify,
      '⏰ PISEN 电量监控：登录即将过期',
      withLink(cfg, `登录 Token 将在约 ${daysLeft.toFixed(1)} 天后过期。\n\n**手机续期步骤**（不用电脑）：点下面「查看手机看板」→ 在「🔑 登录有效期」卡片点「发送验证码」→ 输入手机收到的验证码 → 点「登录续期」。\n\n- 过期时间：${ts(new Date(exp))}\n- 时间：${ts()}`)
    );
    log('  续期提醒:', JSON.stringify(r.results));
  }
}

// 拉数据；若返回登录失效且配置了账号密码，则自动重新登录后重试一次
async function pollWithAuth(cfg, state) {
  let r = await pollOnce(cfg, state);
  if (r.error && r.code === -1 && hasAccount(cfg)) {
    const ok = await tryRelogin(cfg, '接口返回登录失效');
    if (ok) r = await pollOnce(cfg, state);
  }
  return r;
}

/* ------------------------------ 主循环 ------------------------------ */
let state = loadState();
let lastHeartbeat = 0;
let lastAuthAlert = 0;
let lastSummary = {};

// 串行化取数，避免定时轮询与看板「实时查看」同时请求互相覆盖状态
let pollLock = Promise.resolve();
function withPollLock(fn) {
  const run = pollLock.then(fn, fn);
  pollLock = run.catch(() => {});
  return run;
}

async function tick(cfg) {
  await maybeAutoRenew(cfg);
  let pollResult;
  try {
    pollResult = await withPollLock(() => pollWithAuth(cfg, state));
  } catch (e) {
    log('轮询异常:', e.message);
    return;
  }

  if (pollResult.error) {
    const authErr = pollResult.code === -1;
    log(authErr ? `登录失效: ${pollResult.error}（请重新获取 Token：node monitor.js --set-token <TOKEN>，或配置账号密码启用自动续期）` : `接口错误: ${pollResult.error}`);
    if (authErr && Date.now() - lastAuthAlert > 3600000 && hasChannel(cfg.notify)) {
      lastAuthAlert = Date.now();
      const mobileTip = (cfg.account && cfg.account.mobile) || '';
      const tip = hasAccount(cfg)
        ? '已尝试用账号密码自动重新登录但仍失败，可能是密码已修改或账号异常。'
        : mobileTip
        ? '可点下方「查看手机看板」→ 在「🔑 登录有效期」卡片点「发送验证码」→ 输入手机收到的验证码即可续期，无需电脑。'
        : '未配置手机号/密码，无法续期。请在服务器执行 `node monitor.js --set-account <手机号> <密码>` 或 `--sms-login <手机号>`。';
      const r = await notify(
        cfg.notify,
        '⚠️ PISEN 电量监控：登录已失效',
        withLink(cfg, `接口返回「${pollResult.error}」，监控已暂停取数。\n\n${tip}\n\n也可重新登录 http://pisenwl3.chenyuwulian.com/apps/index.html 后执行 \`node monitor.js --set-token <新Token>\`。\n\n时间：${ts()}`)
      );
      log('  失效通知:', JSON.stringify(r.results));
    }
    saveState(state);
    return;
  }

  for (const dev of pollResult.devices) {
    const rec = state.devices[dev.id];
    const bits = [];
    bits.push(`电量=${dev.battery === null ? '-' : dev.battery + '%'}`);
    bits.push(`在线=${dev.online === null ? '-' : dev.online ? '是' : '否'}`);
    bits.push(`rssi=${dev.rssi ?? '-'}`);
    bits.push(`连接=${dev.linkers ?? '-'}`);
    if (rec && rec.rate) bits.push(`耗电=${rec.rate.dropPerHour}%/h`);
    if (!dev.isManager) bits.push('(非设备管理员，无电量数据)');
    if (dev.error) bits.push(`错误=${dev.error}`);
    log(`[${dev.name}] ${bits.join(' ')}`);
  }
  if (FLAG.debug) console.log(JSON.stringify(pollResult.devices.map((d) => d.raw || { id: d.id, raw: null }), null, 2));

  await processAlerts(cfg, state, pollResult);
  saveState(state);
  lastSummary = pollResult;
}

async function heartbeatIfNeeded(cfg) {
  const hbH = num(cfg.heartbeat_hours) ?? 0;
  if (!hbH || !hasChannel(cfg.notify)) return;
  const now = Date.now();
  if (now - lastHeartbeat < hbH * 3600000) return;
  lastHeartbeat = now;
  const lines = [];
  for (const dev of lastSummary.devices || []) {
    const rec = state.devices[dev.id] || {};
    lines.push(`- **${dev.name}**：${dev.battery === null ? '电量 -' : `电量 ${dev.battery}%`}，${dev.online === null ? '-' : dev.online ? '在线' : '离线'}${dev.rssi !== null ? `，信号 ${dev.rssi}` : ''}${rec.rate ? `，耗电约 ${rec.rate.dropPerHour}%/h` : ''}`);
  }
  if (!lines.length) lines.push('- 暂无设备数据');
  const r = await notify(cfg.notify, '📊 PISEN 设备电量定时汇总', withLink(cfg, lines.join('\n') + `\n- 时间：${ts()}`));
  log('定时汇总:', JSON.stringify(r.results));
}

/* ------------------------------ 本地看板 ------------------------------ */
function startDashboard(cfg) {
  const dash = cfg.dashboard || {};
  const port = num(dash.port) ?? 8787;
  const host = dash.host || '127.0.0.1';
  const accessKey = dash.access_key || '';
  let lastSmsSentAt = 0;
  let lastForceAt = 0;
  let flowCache = { at: 0, data: null };
  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let b = '';
      req.on('data', (c) => {
        b += c;
        if (b.length > 4096) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(b || '{}'));
        } catch (e) {
          resolve({});
        }
      });
    });
  const getMobile = () => {
    const acc = cfg.account || {};
    return acc.mobile || (/^1\d{10}$/.test(acc.user_name || '') ? acc.user_name : '');
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (accessKey && (u.searchParams.get('k') || '') !== accessKey) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }
    // Token 状态（看板展示有效期用）
    if (u.pathname === '/api/token/status') {
      const exp = api.decodeJwtExp(cfg.token);
      const mobile = getMobile();
      sendJson(res, 200, {
        exp,
        now: Date.now(),
        daysLeft: exp ? Math.floor((exp - Date.now()) / 86400000) : null,
        mobileMasked: mobile ? mobile.slice(0, 3) + '****' + mobile.slice(7) : '',
        canSms: !!mobile,
        hasPassword: hasAccount(cfg),
      });
      return;
    }
    // 发送登录短信验证码（仅发给 config 里配置的手机号，60 秒限一次）
    if (req.method === 'POST' && u.pathname === '/api/token/sms') {
      const mobile = getMobile();
      if (!mobile) return sendJson(res, 400, { ok: false, message: '未配置手机号：请在 config.json 的 account.mobile 填入手机号' });
      if (Date.now() - lastSmsSentAt < 60000) return sendJson(res, 429, { ok: false, message: '发送太频繁，请 1 分钟后再试' });
      lastSmsSentAt = Date.now();
      try {
        const r = await api.sendSmsCode(mobile, { host: cfg.api && cfg.api.host });
        log(`看板触发短信验证码发送 → ${mobile.slice(0, 3)}****${mobile.slice(7)}: ${r.message || r.code}`);
        sendJson(res, 200, { ok: r.code === 0, message: r.message || (r.code === 0 ? '验证码已发送' : '发送失败') });
      } catch (e) {
        sendJson(res, 500, { ok: false, message: '发送失败: ' + e.message });
      }
      return;
    }
    // 短信验证码登录，换新 Token
    if (req.method === 'POST' && u.pathname === '/api/token/login') {
      const mobile = getMobile();
      if (!mobile) return sendJson(res, 400, { ok: false, message: '未配置手机号' });
      const body = await readBody(req);
      const code = String(body.code || '').trim();
      if (!/^\d{4,8}$/.test(code)) return sendJson(res, 400, { ok: false, message: '请输入短信验证码' });
      try {
        const r = await api.loginSms(mobile, code, { host: cfg.api && cfg.api.host });
        if (r.code === 0 && r.data && r.data.access_token) {
          cfg.token = r.data.access_token;
          saveConfig(cfg);
          const exp = api.decodeJwtExp(cfg.token);
          log(`看板短信登录成功，新 Token 有效期至 ${exp ? ts(new Date(exp)) : '-'}`);
          if (hasChannel(cfg.notify)) {
            try {
              await notify(cfg.notify, '🔄 PISEN 电量监控：登录已续期', withLink(cfg, `已通过短信验证码重新登录成功，监控继续运行。\n\n- 新有效期至：${exp ? ts(new Date(exp)) : '-'}\n- 时间：${ts()}`));
            } catch (e) {
              /* ignore */
            }
          }
          sendJson(res, 200, { ok: true, exp, message: '登录成功，监控已恢复' });
        } else {
          sendJson(res, 200, { ok: false, message: r.message || '登录失败' });
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, message: '登录失败: ' + e.message });
      }
      return;
    }
    // 实时查看：立即向平台拉取一次最新数据并返回（3 秒内最多一次）
    if (req.method === 'POST' && u.pathname === '/api/refresh') {
      if (Date.now() - lastForceAt < 3000) {
        return sendJson(res, 200, { ok: true, cached: true, updatedAt: state.updatedAt || null, devices: state.devices, thresholds: cfg.thresholds || {}, pollSeconds: cfg.poll_seconds || 300 });
      }
      lastForceAt = Date.now();
      try {
        const pr = await withPollLock(async () => {
          const r = await pollWithAuth(cfg, state);
          saveState(state);
          if (!r.error) lastSummary = r;
          return r;
        });
        if (pr.error) {
          return sendJson(res, 200, { ok: false, message: pr.error, code: pr.code, updatedAt: state.updatedAt || null, devices: state.devices, thresholds: cfg.thresholds || {}, pollSeconds: cfg.poll_seconds || 300 });
        }
        log(`看板触发实时刷新: ${(pr.devices || []).map((d) => `${d.name} 电量=${d.battery === null ? '-' : d.battery + '%'} 在线=${d.online ? '是' : '否'} rssi=${d.rssi ?? '-'}`).join(' | ')}`);
        sendJson(res, 200, { ok: true, updatedAt: state.updatedAt || null, devices: state.devices, thresholds: cfg.thresholds || {}, pollSeconds: cfg.poll_seconds || 300 });
      } catch (e) {
        sendJson(res, 500, { ok: false, message: '实时刷新失败: ' + e.message, updatedAt: state.updatedAt || null, devices: state.devices, thresholds: cfg.thresholds || {} });
      }
      return;
    }
    // 流量使用情况：套餐汇总（simcard_default_check）+ 每日明细（simcard/flow），缓存 60 秒
    if (u.pathname === '/api/flow') {
      const force = u.searchParams.get('force') === '1';
      if (!force && flowCache.data && Date.now() - flowCache.at < 60000) {
        return sendJson(res, 200, Object.assign({ cached: true }, flowCache.data));
      }
      try {
        const sc = await api.simcardDefaultCheck({ token: cfg.token, host: cfg.api && cfg.api.host });
        if (sc.code === -1) return sendJson(res, 200, { ok: false, message: sc.message || '登录失效', code: sc.code });
        if (sc.code !== 0 || !sc.data) return sendJson(res, 200, { ok: false, message: sc.message || '获取流量信息失败' });
        const s = sc.data;
        const id = String(s.id || '');
        const fl = await api.simcardFlow(id, { token: cfg.token, host: cfg.api && cfg.api.host });
        if (fl.code === -1) return sendJson(res, 200, { ok: false, message: fl.message || '登录失效', code: fl.code });
        const daily = (Array.isArray(fl.data) ? fl.data : [])
          .map((x) => ({
            date: String(x.date || '').slice(0, 10),
            data_m: num(x.data_m) ?? 0,
            data_api: num(x.data_api),
            data_device: num(x.data_device),
            last_data_time: x.last_data_time || '',
          }))
          .sort((a, b) => (a.date < b.date ? 1 : -1));
        const data = {
          ok: true,
          updatedAt: Date.now(),
          device: { id, name: s.name || s.remark || '', iccid: s.iccid || '' },
          sim: {
            state: s.state ?? '',
            month_flow: num(s.month_flow),
            residual_flow: num(s.residual_flow),
            available_flow: num(s.available_flow),
            residual_day: num(s.residual_day),
            package_flow: num(s.package_flow),
            package_enddate: s.package_enddate ?? '',
          },
          daily,
        };
        flowCache = { at: Date.now(), data };
        log(`看板查看流量: 本月已用 ${data.sim.month_flow ?? '-'}G，剩余 ${data.sim.residual_flow ?? '-'}G，明细 ${daily.length} 天`);
        sendJson(res, 200, data);
      } catch (e) {
        sendJson(res, 500, { ok: false, message: '获取流量失败: ' + e.message });
      }
      return;
    }
    if (u.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ updatedAt: state.updatedAt || null, now: Date.now(), devices: state.devices, thresholds: cfg.thresholds || {}, pollSeconds: cfg.poll_seconds || 300 }));
      return;
    }
    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DASHBOARD_HTML);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  server.on('error', (e) => log('看板启动失败:', e.message));
  server.listen(port, host, () => log(`看板监听: http://${host}:${port}${accessKey ? '/?k=***' : ''}`));
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PISEN 设备电量监控</title>
<style>
:root{--bg:#f5f7fa;--card:#fff;--text:#1f2937;--sub:#6b7280;--line:#e5e7eb;--green:#10b981;--amber:#f59e0b;--red:#ef4444;--blue:#3b82f6}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{padding:18px 22px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line);background:#fff}
header h1{font-size:18px;margin:0}header .meta{color:var(--sub);font-size:13px}
main{max-width:980px;margin:0 auto;padding:18px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px}
@media (max-width:640px){header{padding:14px 16px}header h1{font-size:16px}main{padding:12px}.card{padding:14px}.batt .num{font-size:36px}.kv{grid-template-columns:repeat(2,1fr)}}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.card h2{font-size:15px;margin:0 0 2px;display:flex;align-items:center;gap:8px}.card .iccid{color:var(--sub);font-size:12px;margin-bottom:12px}
.batt{display:flex;align-items:baseline;gap:10px}.batt .num{font-size:42px;font-weight:700;line-height:1}.batt .unit{font-size:16px;color:var(--sub)}
.batt .tag{margin-left:auto;font-size:12px;padding:3px 9px;border-radius:999px;font-weight:600}
.ok{background:#ecfdf5;color:#047857}.warn{background:#fffbeb;color:#b45309}.bad{background:#fef2f2;color:#b91c1c}.muted{background:#f3f4f6;color:#6b7280}
.bar{height:10px;border-radius:999px;background:#eef2f7;margin:12px 0 6px;overflow:hidden}.bar>i{display:block;height:100%;border-radius:999px;transition:width .4s}
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px;margin-top:12px}.kv div{background:#f9fafb;border-radius:10px;padding:8px 10px}.kv span{display:block;font-size:11px;color:var(--sub)}.kv b{font-size:14px;font-weight:600}
.livebar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.livebtn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:11px 20px;border:none;border-radius:12px;background:var(--blue);color:#fff;font-size:15px;font-weight:700;cursor:pointer;box-shadow:0 4px 12px rgba(59,130,246,.28)}
.livebtn.on{background:var(--red);box-shadow:0 4px 12px rgba(239,68,68,.25)}
.livebtn:disabled{opacity:.6}
.livemsg{font-size:12px;color:var(--sub)}
.flowbtn{background:#0d9488;box-shadow:0 4px 12px rgba(13,148,136,.25)}
.flowbtn.on{background:#0f766e}
.flowhead{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.flowhead h2{margin:0}
.smbtn{padding:7px 12px;border:none;border-radius:9px;background:#eef2ff;color:#1d4ed8;font-size:13px;font-weight:600;cursor:pointer}
.flowlist{margin-top:12px}
.flowrow{display:flex;justify-content:space-between;padding:8px 4px;border-bottom:1px solid var(--line);font-size:13px}
.flowrow:last-child{border-bottom:none}
.flowrow b{color:#0f766e}
.flow-note{font-size:12px;color:var(--sub);margin-top:8px}
@media (max-width:640px){.livebar{flex-direction:column;align-items:stretch}.livebtn{width:100%;padding:13px 16px}.livemsg{text-align:center}}
canvas{width:100%;height:120px;margin-top:12px;display:block}
.empty{padding:40px;text-align:center;color:var(--sub)}
.tk{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}
.tk input{flex:1;min-width:120px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font-size:16px;outline:none}
.tk button{padding:10px 14px;border:none;border-radius:10px;background:var(--blue);color:#fff;font-size:14px;font-weight:600}
.tk button.ghost{background:#eef2ff;color:#1d4ed8}.tk button:disabled{opacity:.5}
footer{color:var(--sub);font-size:12px;text-align:center;padding:14px}
</style></head><body>
<header><h1>🔋 PISEN 设备电量监控</h1><div class="meta" id="meta">加载中…</div></header>
<main><div class="livebar"><button id="livebtn" class="livebtn">⚡ 实时查看使用情况</button><button id="flowbtn" class="livebtn flowbtn">📶 流量使用情况</button><span id="livemsg" class="livemsg"></span></div><div id="flowcard" class="card" style="margin-bottom:16px;display:none"></div><div id="tokencard" class="card" style="margin-bottom:16px;display:none"></div><div id="root" class="empty">加载中…</div></main>
<footer>数据每 30 秒自动刷新 · 点「实时查看」可立即拉取并每 5 秒刷新 · 监控端每 <span id="poll">-</span> 秒轮询一次</footer>
<script>
const fmt=n=>{const d=new Date(n);const p=x=>String(x).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds())};
function colorOf(b,th){if(b===null)return '#9ca3af';if(b<=(th.critical_battery??15))return '#ef4444';if(b<=(th.low_battery??30))return '#f59e0b';return '#10b981'}
function drawSpark(cv,hist,th){const dpr=devicePixelRatio||1;const w=cv.clientWidth,h=cv.clientHeight;cv.width=w*dpr;cv.height=h*dpr;const ctx=cv.getContext('2d');ctx.scale(dpr,dpr);ctx.clearRect(0,0,w,h);
if(!hist||hist.length<2){ctx.fillStyle='#9ca3af';ctx.font='12px sans-serif';ctx.fillText('采样不足，等待更多数据…',10,60);return}
const pad={l:30,r:10,t:10,b:18};const pts=hist.slice(-288);const t0=pts[0].t,t1=pts[pts.length-1].t||t0+1;
const x=t=>pad.l+(t-t0)/(t1-t0)*(w-pad.l-pad.r);const y=b=>pad.t+(100-b)/100*(h-pad.t-pad.b);
ctx.strokeStyle='#eef2f7';ctx.fillStyle='#9ca3af';ctx.font='10px sans-serif';ctx.lineWidth=1;
[0,25,50,75,100].forEach(v=>{const yy=y(v);ctx.beginPath();ctx.moveTo(pad.l,yy);ctx.lineTo(w-pad.r,yy);ctx.stroke();ctx.fillText(v+'%',2,yy+3)});
const g=ctx.createLinearGradient(0,pad.t,0,h-pad.b);g.addColorStop(0,'rgba(59,130,246,.22)');g.addColorStop(1,'rgba(59,130,246,0)');
ctx.beginPath();pts.forEach((p,i)=>{const px=x(p.t),py=y(p.b);i?ctx.lineTo(px,py):ctx.moveTo(px,py)});ctx.lineTo(x(pts[pts.length-1].t),h-pad.b);ctx.lineTo(x(pts[0].t),h-pad.b);ctx.closePath();ctx.fillStyle=g;ctx.fill();
ctx.beginPath();pts.forEach((p,i)=>{const px=x(p.t),py=y(p.b);i?ctx.lineTo(px,py):ctx.moveTo(px,py)});ctx.strokeStyle='#3b82f6';ctx.lineWidth=2;ctx.stroke();
ctx.fillStyle='#9ca3af';ctx.fillText(fmt(t0).slice(5,16),pad.l,h-4);const last=fmt(t1).slice(5,16);ctx.fillText(last,w-pad.r-ctx.measureText(last).width,h-4)}
function render(s){const th=s.thresholds||{};document.getElementById('meta').textContent='最近更新：'+(s.updatedAt?fmt(s.updatedAt):'-');window.__poll=s.pollSeconds||'-';document.getElementById('poll').textContent=window.__poll;
const devs=Object.entries(s.devices||{});const root=document.getElementById('root');if(!devs.length){root.className='empty';root.textContent='暂无设备数据，等待首次轮询完成…';return}
root.className='grid';root.innerHTML=devs.map(([id,d])=>{const l=d.last||{};const b=l.battery;const c=colorOf(b,th);let tag='在线',cls='ok';if(l.online===false){tag='离线';cls='bad'}else if(!d.isManager){tag='非管理员';cls='muted'}else if(b!==null&&b<=(th.critical_battery??15)){tag='电量严重不足';cls='bad'}else if(b!==null&&b<=(th.low_battery??30)){tag='电量偏低';cls='warn'}
const rate=d.rate?d.rate.dropPerHour:null;const eta=(rate&&rate>0.3&&b!==null)?(b/rate>=1?(b/rate).toFixed(1)+' h':Math.max(1,Math.round(b/rate*60))+' min'):'-';
const flow=(d.sim&&d.sim.available_flow!==null&&d.sim.available_flow!==undefined)?d.sim.available_flow+'G':'-';
const rpt=l.rpt_time?String(l.rpt_time).slice(5,16):'-';
const active=Object.entries(d.alerts||{}).filter(([k,a])=>a&&a.active).map(([k])=>k);
return '<div class="card"><h2>'+((l.online===false)?'⚪':'🔋')+' '+(d.name||id)+'</h2><div class="iccid">ICCID: '+(d.iccid||'-')+'</div>'+
'<div class="batt"><div class="num" style="color:'+c+'">'+(b===null?'-':b)+'</div><div class="unit">%</div><div class="tag '+cls+'">'+tag+'</div></div>'+
'<div class="bar"><i style="width:'+(b===null?0:Math.max(0,Math.min(100,b)))+'%;background:'+c+'"></i></div>'+
'<div class="kv"><div><span>信号 rssi</span><b>'+(l.rssi??'-')+'</b></div><div><span>连接数</span><b>'+(l.linkers??'-')+'</b></div><div><span>耗电速率</span><b>'+(rate===null?'-':rate+'%/h')+'</b></div><div><span>预计可用</span><b>'+eta+'</b></div><div><span>剩余流量</span><b>'+flow+'</b></div><div><span>设备上报</span><b>'+rpt+'</b></div></div>'+
'<canvas data-id="'+id+'"></canvas>'+
(active.length?'<div style="margin-top:8px;font-size:12px;color:#b91c1c">当前告警：'+active.join('、')+'</div>':'')+
'</div>'}).join('');
devs.forEach(([id,d])=>{const cv=root.querySelector('canvas[data-id="'+id+'"]');if(cv)drawSpark(cv,(d.history||[]).map(p=>({t:p.t,b:p.b})),th)});
}
const KEY=new URLSearchParams(location.search).get('k')||'';
const qs=(p,params)=>{const a=[];if(KEY)a.push('k='+encodeURIComponent(KEY));if(params)a.push(params);return p+(a.length?'?'+a.join('&'):'')};
async function refresh(){try{const r=await fetch(qs('/api/state'));const s=await r.json();render(s)}catch(e){document.getElementById('meta').textContent='刷新失败: '+e.message}}
let liveTimer=null,liveCd=null,liveEnd=0,liveBusy=false,liveErr='';
function liveMsg(t){const m=document.getElementById('livemsg');if(m)m.textContent=t}
function liveCountdown(){if(!liveEnd)return;const left=Math.max(0,Math.ceil((liveEnd-Date.now())/1000));if(left<=0){stopLive();return}liveMsg(liveErr||('🟢 实时刷新中（每 5 秒拉取一次）· 剩余 '+left+' 秒'))}
function stopLive(){if(liveTimer){clearInterval(liveTimer);liveTimer=null}if(liveCd){clearInterval(liveCd);liveCd=null}liveEnd=0;liveErr='';const b=document.getElementById('livebtn');if(b){b.classList.remove('on');b.textContent='⚡ 实时查看使用情况'}liveMsg('已停止实时刷新，恢复每 30 秒自动更新')}
async function liveTick(){if(liveBusy||!liveEnd)return;liveBusy=true;try{const r=await fetch(qs('/api/refresh'),{method:'POST'});const s=await r.json();if(s.devices)render(s);liveErr=s.ok?'':('⚠️ 刷新失败：'+(s.message||'未知错误')+' · ')}catch(e){liveErr='⚠️ 刷新失败：'+e.message+' · '}finally{liveBusy=false;liveCountdown()}}
function startLive(sec){if(liveTimer)clearInterval(liveTimer);if(liveCd)clearInterval(liveCd);liveEnd=Date.now()+(sec||180)*1000;liveErr='';const b=document.getElementById('livebtn');b.classList.add('on');b.textContent='⏹ 停止实时查看';liveMsg('正在拉取最新数据…');liveTick();liveTimer=setInterval(liveTick,5000);liveCd=setInterval(liveCountdown,1000)}
document.getElementById('livebtn').onclick=()=>{if(liveEnd)stopLive();else startLive(180)};
refresh();setInterval(refresh,30000);
if(new URLSearchParams(location.search).get('live')==='1'){startLive(180)}
let flowOpen=false,flowLoading=false;
function fmtMB(mb){if(mb===null||mb===undefined)return '-';if(mb>=1024)return (mb/1024).toFixed(2)+' G';return mb.toFixed(0)+' MB'}
function drawFlow(cv,daily){const dpr=devicePixelRatio||1;const w=cv.clientWidth,h=cv.clientHeight;cv.width=w*dpr;cv.height=h*dpr;const ctx=cv.getContext('2d');ctx.scale(dpr,dpr);ctx.clearRect(0,0,w,h);
const pts=(daily||[]).slice(0,14).reverse();if(!pts.length){ctx.fillStyle='#9ca3af';ctx.font='12px sans-serif';ctx.fillText('暂无流量明细',10,60);return}
const pad={l:44,r:8,t:14,b:22};const max=Math.max.apply(null,pts.map(p=>p.data_m).concat([1]))*1.15;
const y=v=>pad.t+(1-v/max)*(h-pad.t-pad.b);const unit=max>=1024?'G':'MB';const lab=v=>unit==='G'?(v/1024).toFixed(1)+'G':Math.round(v)+'MB';
ctx.strokeStyle='#eef2f7';ctx.fillStyle='#9ca3af';ctx.font='10px sans-serif';ctx.lineWidth=1;
[0,0.5,1].forEach(r=>{const yy=y(max*r);ctx.beginPath();ctx.moveTo(pad.l,yy);ctx.lineTo(w-pad.r,yy);ctx.stroke();ctx.fillText(lab(max*r),2,yy+3)});
const n=pts.length;const bw=(w-pad.l-pad.r)/n;const barW=Math.max(4,bw*0.58);
pts.forEach((p,i)=>{const x=pad.l+bw*i+(bw-barW)/2;const yy=y(p.data_m);const bh=Math.max(1,h-pad.b-yy);const g=ctx.createLinearGradient(0,yy,0,h-pad.b);g.addColorStop(0,'#14b8a6');g.addColorStop(1,'#5eead4');ctx.fillStyle=g;ctx.fillRect(x,yy,barW,bh)});
ctx.fillStyle='#9ca3af';ctx.font='10px sans-serif';const step=Math.max(1,Math.ceil(n/5));pts.forEach((p,i)=>{if(i%step===0||i===n-1){const t=(p.date||'').slice(5);const x=pad.l+bw*i+bw/2;ctx.fillText(t,x-ctx.measureText(t).width/2,h-5)}});
}
function renderFlow(f){const el=document.getElementById('flowcard');const s=f.sim||{};const daily=f.daily||[];
const today=daily[0]||{};const yest=daily[1]||{};const l7=daily.slice(0,7);const avg7=l7.length?l7.reduce((a,x)=>a+x.data_m,0)/l7.length:null;
const gv=v=>(v===null||v===undefined)?'-':v+' G';
const pct=(s.package_flow&&s.month_flow!==null&&s.month_flow!==undefined)?Math.min(100,s.month_flow/s.package_flow*100):null;
const rows=daily.slice(0,7).map(x=>'<div class="flowrow"><span>'+(x.date||'-')+(x.last_data_time?' <span style="color:var(--sub)">更新 '+String(x.last_data_time).slice(11,16)+'</span>':'')+'</span><b>'+fmtMB(x.data_m)+'</b></div>').join('');
el.innerHTML='<div class="flowhead"><h2>📶 流量使用情况</h2><button class="smbtn" id="flowrefresh">🔄 刷新</button></div>'+
'<div class="iccid">'+((f.device&&f.device.name)||'')+' · '+((f.device&&f.device.iccid)||'')+'</div>'+
'<div class="kv"><div><span>本月已用</span><b>'+gv(s.month_flow)+'</b></div><div><span>今日已用</span><b>'+fmtMB(today.data_m)+'</b></div><div><span>昨日已用</span><b>'+fmtMB(yest.data_m)+'</b></div><div><span>近7日日均</span><b>'+fmtMB(avg7)+'</b></div><div><span>套餐总量</span><b>'+gv(s.package_flow)+'</b></div><div><span>剩余流量</span><b>'+gv(s.residual_flow)+'</b></div><div><span>可用流量</span><b>'+gv(s.available_flow)+'</b></div><div><span>预计可用</span><b>'+(s.residual_day!==null&&s.residual_day!==undefined?s.residual_day+' 天':'-')+'</b></div><div><span>套餐到期</span><b>'+(s.package_enddate||'-')+'</b></div></div>'+
(pct!==null?'<div class="bar"><i style="width:'+Math.max(pct,0.5)+'%;background:#0d9488"></i></div><div style="font-size:12px;color:var(--sub)">本月已用占套餐 '+pct.toFixed(2)+'%</div>':'')+
'<canvas id="flowchart" style="height:150px"></canvas>'+
'<div class="flowlist">'+rows+'</div>'+
'<div class="flow-note">今日为实时累计值（最后更新 '+(today.last_data_time||'-')+'）；柱状图为近 14 天每日用量；数据来自平台「流量查询」明细接口。</div>';
const cv=document.getElementById('flowchart');if(cv)drawFlow(cv,daily);
const rb=document.getElementById('flowrefresh');if(rb)rb.onclick=()=>loadFlow(true);
}
async function loadFlow(force){if(flowLoading)return;flowLoading=true;const el=document.getElementById('flowcard');if(!el.innerHTML)el.innerHTML='<div class="empty">加载流量数据中…</div>';
try{const r=await fetch(qs('/api/flow',force?'force=1':''));const f=await r.json();if(!f.ok){el.innerHTML='<div class="flowhead"><h2>📶 流量使用情况</h2><button class="smbtn" id="flowrefresh">🔄 重试</button></div><div class="flow-note">获取失败：'+(f.message||'未知错误')+'</div>';const rb=document.getElementById('flowrefresh');if(rb)rb.onclick=()=>loadFlow(true)}else{renderFlow(f)}}catch(e){el.innerHTML='<div class="flow-note">加载失败：'+e.message+'</div>'}finally{flowLoading=false}}
function toggleFlow(on){const el=document.getElementById('flowcard');const b=document.getElementById('flowbtn');flowOpen=(on===undefined)?!flowOpen:on;el.style.display=flowOpen?'block':'none';b.classList.toggle('on',flowOpen);b.textContent=flowOpen?'📶 收起流量详情':'📶 流量使用情况';if(flowOpen)loadFlow(false)}
document.getElementById('flowbtn').onclick=()=>toggleFlow();
if(new URLSearchParams(location.search).get('flow')==='1'){toggleFlow(true)}
async function loadToken(){try{const K=new URLSearchParams(location.search).get('k')||'';const r=await fetch('/api/token/status'+(K?'?k='+encodeURIComponent(K):''));const t=await r.json();const el=document.getElementById('tokencard');el.style.display='block';
const dl=t.daysLeft;let h='<h2>🔑 登录有效期</h2><div style="font-size:13px;color:var(--sub);margin:4px 0 2px">'+(t.exp?('Token 有效期至 '+fmt(t.exp)+'（剩 '+dl+' 天）'):'无法解析有效期')+'</div>';
if(t.canSms){h+='<div class="tk"><input id="smscode" inputmode="numeric" maxlength="6" placeholder="短信验证码"><button class="ghost" id="smsbtn">发送验证码</button><button id="loginbtn">登录续期</button></div><div id="tkmsg" style="font-size:12px;color:var(--sub);margin-top:8px">Token 过期前点这里：发送验证码 → 输入手机收到的数字 → 登录续期，无需电脑。</div>';}
else{h+='<div style="font-size:12px;color:var(--sub);margin-top:6px">未配置手机号，无法在手机续期</div>';}
el.innerHTML=h;
if(t.canSms){const msg=document.getElementById('tkmsg');const sb=document.getElementById('smsbtn');const lb=document.getElementById('loginbtn');
sb.onclick=async()=>{sb.disabled=true;try{const rr=await fetch('/api/token/sms'+(K?'?k='+encodeURIComponent(K):''),{method:'POST'});const j=await rr.json();msg.textContent=j.message||(j.ok?'验证码已发送':'发送失败');if(j.ok){let n=60;sb.textContent=n+'s';const iv=setInterval(()=>{n--;if(n<=0){clearInterval(iv);sb.disabled=false;sb.textContent='发送验证码'}else sb.textContent=n+'s'},1000)}else sb.disabled=false}catch(e){msg.textContent='发送失败: '+e.message;sb.disabled=false}};
lb.onclick=async()=>{const code=(document.getElementById('smscode').value||'').trim();if(!code){msg.textContent='请先输入短信验证码';return}lb.disabled=true;try{const rr=await fetch('/api/token/login'+(K?'?k='+encodeURIComponent(K):''),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});const j=await rr.json();msg.textContent=j.message||(j.ok?'登录成功':'登录失败');if(j.ok){await loadToken();}}catch(e){msg.textContent='登录失败: '+e.message;lb.disabled=false}};
}}catch(e){document.getElementById('tokencard').style.display='none'}}
loadToken();
</script></body></html>`;

/* ------------------------------ 入口 ------------------------------ */
async function main() {
  const cfg = loadConfig();

  if (FLAG.setToken !== null) {
    cfg.token = FLAG.setToken.trim().replace(/^["']|["']$/g, '');
    saveConfig(cfg);
    console.log('Token 已写入 config.json');
    return;
  }

  if (FLAG.setAccount) {
    const [userName, password] = FLAG.setAccount;
    if (!userName || !password) {
      console.log('用法：node monitor.js --set-account <手机号/用户名> <密码>');
      process.exitCode = 1;
      return;
    }
    cfg.account = cfg.account || {};
    cfg.account.user_name = userName.trim();
    cfg.account.password = password;
    cfg.account.mobile = /^1\d{10}$/.test(cfg.account.user_name) ? cfg.account.user_name : cfg.account.mobile || '';
    saveConfig(cfg);
    console.log(`账号已写入 config.json：${cfg.account.user_name}（密码仅保存在 config.json）`);
    const ok = await tryRelogin(cfg, '手动配置账号密码，验证登录');
    if (!ok) {
      console.log('登录验证失败：请确认账号密码正确。若从未设置过密码，可在登录页用「忘记密码」或验证码登录后设置密码。');
      process.exitCode = 1;
    } else {
      const exp = api.decodeJwtExp(cfg.token);
      console.log('自动续期已启用，当前 Token 有效期至：' + (exp ? ts(new Date(exp)) : '-'));
    }
    return;
  }

  if (FLAG.forceLogin) {
    const ok = await tryRelogin(cfg, '手动执行 --login');
    if (!ok) process.exitCode = 1;
    return;
  }

  if (FLAG.smsLogin !== null) {
    const mobile = FLAG.smsLogin.trim();
    if (!/^1\d{10}$/.test(mobile)) {
      console.log('用法：node monitor.js --sms-login <11位手机号>');
      process.exitCode = 1;
      return;
    }
    const r = await api.sendSmsCode(mobile, { host: cfg.api && cfg.api.host });
    console.log('发送验证码:', r.message || JSON.stringify(r));
    if (r.code !== 0) {
      process.exitCode = 1;
      return;
    }
    const readline = require('readline/promises');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const code = (await rl.question('请输入收到的短信验证码: ')).trim();
    rl.close();
    const lr = await api.loginSms(mobile, code, { host: cfg.api && cfg.api.host });
    if (lr.code === 0 && lr.data && lr.data.access_token) {
      cfg.token = lr.data.access_token;
      saveConfig(cfg);
      const exp = api.decodeJwtExp(cfg.token);
      console.log('登录成功，Token 已写入 config.json，有效期至：' + (exp ? ts(new Date(exp)) : '-'));
    } else {
      console.log('登录失败:', lr.message || JSON.stringify(lr).slice(0, 150));
      process.exitCode = 1;
    }
    return;
  }

  if (FLAG.testNotify) {
    const r = await notify(cfg.notify, '✅ PISEN 电量监控：测试通知', withLink(cfg, `这是一条测试消息，说明微信推送通道已配置成功。\n\n- 时间：${ts()}`));
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (!cfg.token) {
    console.log('config.json 中 token 为空。请先从浏览器 localStorage 复制 _USER_ACCESS_TOKEN，然后执行：node monitor.js --set-token <TOKEN>');
    process.exit(1);
  }

  if (FLAG.once) {
    const r = await pollWithAuth(cfg, state);
    if (r.error) {
      console.log('取数失败:', r.error, r.code === -1 ? '（Token 无效或已过期；可配置账号密码启用自动续期）' : '');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(r.devices.map((d) => ({
      id: d.id, iccid: d.iccid, name: d.name, isManager: d.isManager,
      battery: d.battery, online: d.online, rssi: d.rssi, linkers: d.linkers,
      rpt_time: d.rpt_time, last_active_time: d.last_active_time,
      sim: d.sim, rate: state.devices[d.id] && state.devices[d.id].rate, error: d.error,
    })), null, 2));
    if (FLAG.debug) console.log('RAW:', JSON.stringify(r.devices.map((d) => d.raw), null, 2));
    saveState(state);
    return;
  }

  const pollSec = Math.max(30, num(cfg.poll_seconds) ?? 300);
  log(`监控启动：轮询间隔 ${pollSec}s，设备过滤 ${cfg.devices && cfg.devices.length ? cfg.devices.join(',') : '全部(管理员设备)'}`);
  log(`通知通道：${hasChannel(cfg.notify) ? Object.keys(cfg.notify).filter((k) => cfg.notify[k] && cfg.notify[k].enabled).join(', ') : '未配置（仅记录日志与看板）'}`);
  const exp0 = api.decodeJwtExp(cfg.token);
  log(`Token 有效期至 ${exp0 ? ts(new Date(exp0)) : '未知'}${hasAccount(cfg) ? '（已配置账号密码，过期前自动续期）' : (cfg.account && cfg.account.mobile) ? '（未配置密码，过期前会微信提醒，可在手机看板短信续期）' : '（未配置手机号/密码，过期需手动更新）'}`);

  if (!FLAG.noDashboard && (!cfg.dashboard || cfg.dashboard.enabled !== false)) startDashboard(cfg);

  if (cfg.alert && cfg.alert.notify_on_start && hasChannel(cfg.notify)) {
    const r = await notify(cfg.notify, '✅ PISEN 电量监控已启动', withLink(cfg, `监控服务已启动，轮询间隔 ${pollSec} 秒。\n\n- 时间：${ts()}`));
    log('启动通知:', JSON.stringify(r.results));
  }

  // 启动时先记一次心跳时间，避免刚启动就立刻又发一条汇总
  lastHeartbeat = Date.now();
  await tick(cfg);

  const loop = async () => {
    await tick(cfg);
    await heartbeatIfNeeded(cfg);
    setTimeout(loop, pollSec * 1000);
  };
  setTimeout(loop, pollSec * 1000);
}

main().catch((e) => {
  console.error('运行异常:', e);
  process.exit(1);
});
