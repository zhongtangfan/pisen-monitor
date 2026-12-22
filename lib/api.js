'use strict';
/**
 * PISEN 物联（pisenwl3.chenyuwulian.com）H5 接口客户端
 *
 * 请求签名规则（从前端 bundle 还原）：
 *   g = { app_id, app_key, timestamp, uuid, data }
 *   _sid = md5( JSON.stringify(g) + APP_ID + APP_SECRET + timestamp + uuid )
 * 鉴权：请求头 X-Token = 登录后 localStorage 里的 _USER_ACCESS_TOKEN
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const APP_ID = '600005';
const APP_KEY = '6789JH35';
const APP_SECRET = 'MM888888';
const DEFAULT_HOST = 'pisenwl3.chenyuwulian.com';

function md5(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function rawRequest({ host, path, method = 'POST', headers = {}, body = '', timeout = 20000 }) {
  return new Promise((resolve, reject) => {
    const mod = host.startsWith('https') ? https : http;
    const url = new URL(host.includes('://') ? host : 'http://' + host);
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path,
        method,
        headers: Object.assign({ 'Content-Length': Buffer.byteLength(body || '') }, headers),
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * 调用平台接口
 * @param {string} action 形如 user/simcard_default_check
 * @param {object} data   请求体 data 字段
 * @param {object} opts   { token, host }
 */
async function callApi(action, data = {}, opts = {}) {
  const token = opts.token || '';
  const host = opts.host || DEFAULT_HOST;
  const g = {
    app_id: APP_ID,
    app_key: APP_KEY,
    timestamp: Math.floor(Date.now() / 1000),
    uuid: crypto.randomUUID().replace(/-/g, ''),
    data,
  };
  const sid = md5(JSON.stringify(g) + APP_ID + APP_SECRET + g.timestamp + g.uuid);
  const path = '/api/service/index?_action=' + action + '&_sid=' + sid;
  const headers = {
    'content-type': 'application/json',
    'X-App': 'wechat',
    'X-Version': '1.0.0',
  };
  if (token) headers['X-Token'] = token;

  const res = await rawRequest({ host, path, method: 'POST', headers, body: JSON.stringify(g) });
  let json;
  try {
    json = JSON.parse(res.body);
  } catch (e) {
    throw new Error(`接口返回非 JSON（HTTP ${res.status}）: ${String(res.body).slice(0, 200)}`);
  }
  return json;
}

/* ---------------- 业务封装 ---------------- */

// 用户默认设备信息（诊断页进入时调用）
function simcardDefaultCheck(opts) {
  return callApi('user/simcard_default_check', {}, opts);
}

// 用户所属设备列表
function simcardList(opts) {
  return callApi('user/simcard_list', {}, opts);
}

// 设备实时信息：电量 battery、在线 is_online、信号 rssi、连接数 linker_number、上报时间 rpt_time
function simcardDevice(simcardId, opts) {
  return callApi('simcard/device', { simcard_id: simcardId }, opts);
}

// 登录用户信息
function userInfo(opts) {
  return callApi('user/user_info', {}, opts);
}

// 每日流量明细：返回 [{date, data_m(MB), data_api, data_device, last_data_time, ...}]
function simcardFlow(simcardId, opts) {
  return callApi('simcard/flow', { simcard_id: simcardId }, opts);
}

/* ---------------- 登录 / 续期 ---------------- */

// 账号密码登录（type=1）：user_name 可填手机号/用户名，密码按前端约定做 base64
function loginPassword({ userName, password, mobile }, opts) {
  return callApi(
    'auth/login',
    {
      mode: '',
      type: '1',
      mobile: mobile || '',
      sms_code: '',
      user_name: userName,
      user_pass: Buffer.from(String(password), 'utf8').toString('base64'),
    },
    opts
  );
}

// 发送短信验证码（type=auth）
function sendSmsCode(mobile, opts) {
  return callApi('service/sms', { type: 'auth', mobile }, opts);
}

// 短信验证码登录（type=2）
function loginSms(mobile, smsCode, opts) {
  return callApi(
    'auth/login',
    { mode: '', type: '2', mobile, sms_code: smsCode, user_name: '', user_pass: '' },
    opts
  );
}

// 解析 JWT 里的过期时间（毫秒），失败返回 null
function decodeJwtExp(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload.exp ? payload.exp * 1000 : null;
  } catch (e) {
    return null;
  }
}

module.exports = {
  APP_ID,
  APP_KEY,
  APP_SECRET,
  DEFAULT_HOST,
  callApi,
  simcardDefaultCheck,
  simcardList,
  simcardDevice,
  simcardFlow,
  userInfo,
  loginPassword,
  sendSmsCode,
  loginSms,
  decodeJwtExp,
};
