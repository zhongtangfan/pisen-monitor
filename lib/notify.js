'use strict';
/**
 * 微信通知通道（任选其一或多个，全部走 HTTP，无第三方依赖）
 *
 * 1) wecom_bot  企业微信群机器人（最稳，推荐）：企业微信群里加机器人 → 复制 Webhook
 * 2) wxpusher   WxPusher：微信扫码关注公众号，填 appToken + UID
 * 3) pushplus   PushPlus 推送加：微信扫码登录，填 token
 * 4) serverchan Server酱：微信扫码登录，填 SendKey
 * 5) webhook    通用 Webhook（POST JSON {title, content}）
 */
const http = require('http');
const https = require('https');

function postJson(urlStr, payload, timeout = 15000) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return reject(new Error('无效的推送地址: ' + urlStr));
    }
    const mod = u.protocol === 'https:' ? https : http;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (e) {
            /* ignore */
          }
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('推送请求超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function isOk(res) {
  if (!res || res.status < 200 || res.status >= 300) return false;
  const j = res.json;
  if (!j) return false;
  if (typeof j.errcode === 'number') return j.errcode === 0; // wecom
  if (typeof j.code === 'number') return j.code === 200 || j.code === 0 || j.code === 903 || j.code === 900 || j.code === 902 || j.code === 805; // wxpusher/pushplus/serverchan
  if (typeof j.errno === 'number') return j.errno === 0; // serverchan
  return true;
}

async function sendWecomBot(cfg, title, markdown) {
  const r = await postJson(cfg.webhook, { msgtype: 'markdown', markdown: { content: `### ${title}\n${markdown}` } });
  if (!isOk(r)) throw new Error('企业微信机器人返回异常: ' + r.text.slice(0, 200));
}

// 把简单 Markdown 转成微信内可读的 HTML（支持 **加粗** 与 [文字](链接)，特定链接渲染成按钮）
function mdToHtml(md) {
  let h = escapeHtml(md);
  h = h.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, text, href) => {
    if (text.indexOf('实时查看') >= 0) {
      return '<a href="' + href + '" style="display:inline-block;margin:6px 8px 0 0;padding:10px 16px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px">' + text + '</a>';
    }
    if (text.indexOf('流量') >= 0) {
      return '<a href="' + href + '" style="display:inline-block;margin:6px 8px 0 0;padding:10px 16px;background:#0d9488;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px">' + text + '</a>';
    }
    if (text.indexOf('看板') >= 0) {
      return '<a href="' + href + '" style="display:inline-block;margin:6px 8px 0 0;padding:10px 16px;background:#eef2ff;color:#1d4ed8;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px">' + text + '</a>';
    }
    return '<a href="' + href + '" style="color:#2563eb;word-break:break-all">' + text + '</a>';
  });
  h = h.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  return h.replace(/\n/g, '<br>');
}

async function sendWxPusher(cfg, title, markdown) {
  const payload = {
    appToken: cfg.appToken,
    content: `<h3 style="margin:0 0 8px">${escapeHtml(title)}</h3><div style="font-size:14px;line-height:1.7;color:#1f2937">${mdToHtml(markdown)}</div>`,
    contentType: 2, // html
    summary: title.slice(0, 90),
  };
  if (Array.isArray(cfg.uids) && cfg.uids.length) payload.uids = cfg.uids;
  if (Array.isArray(cfg.topicIds) && cfg.topicIds.length) payload.topicIds = cfg.topicIds;
  const r = await postJson('https://wxpusher.zjiecode.com/api/send/message', payload);
  if (!r.json || r.json.code !== 1000) throw new Error('WxPusher 返回异常: ' + r.text.slice(0, 200));
}

async function sendPushPlus(cfg, title, markdown) {
  const payload = { token: cfg.token, title, content: markdown, template: 'markdown' };
  if (cfg.topic) payload.topic = cfg.topic;
  const r = await postJson('https://www.pushplus.plus/send', payload);
  if (!r.json || r.json.code !== 200) throw new Error('PushPlus 返回异常: ' + r.text.slice(0, 200));
}

async function sendServerChan(cfg, title, markdown) {
  const r = await postJson(`https://sctapi.ftqq.com/${cfg.sendkey}.send`, { title, desp: markdown });
  if (!r.json || r.json.code !== 0) throw new Error('Server酱 返回异常: ' + r.text.slice(0, 200));
}

async function sendWebhook(cfg, title, markdown) {
  const r = await postJson(cfg.url, { title, content: markdown, text: title + '\n' + markdown });
  if (r.status < 200 || r.status >= 300) throw new Error('Webhook 返回异常: HTTP ' + r.status);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const CHANNELS = [
  ['wecom_bot', sendWecomBot],
  ['wxpusher', sendWxPusher],
  ['pushplus', sendPushPlus],
  ['serverchan', sendServerChan],
  ['webhook', sendWebhook],
];

/**
 * 向所有已启用通道发送
 * @returns {Promise<{ok:boolean, results:Array<{channel:string, ok:boolean, error?:string}>}>}
 */
async function notify(cfgNotify, title, markdown) {
  const results = [];
  for (const [name, fn] of CHANNELS) {
    const cfg = cfgNotify && cfgNotify[name];
    if (!cfg || !cfg.enabled) continue;
    try {
      await fn(cfg, title, markdown);
      results.push({ channel: name, ok: true });
    } catch (e) {
      results.push({ channel: name, ok: false, error: e.message });
    }
  }
  return { ok: results.some((r) => r.ok), results };
}

function hasChannel(cfgNotify) {
  return CHANNELS.some(([name]) => cfgNotify && cfgNotify[name] && cfgNotify[name].enabled);
}

module.exports = { notify, hasChannel };
