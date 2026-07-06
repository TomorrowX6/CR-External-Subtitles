// 设置页：API 密钥、OpenSubtitles 登录、语言偏好、播放行为
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const bg = (msg) => chrome.runtime.sendMessage(msg);

  function setStatus(id, text, ok) {
    const el = $(id);
    el.textContent = text || '';
    el.className = 'status ' + (text ? (ok ? 'ok' : 'err') : '');
  }

  // ---- API 密钥 ----
  chrome.storage.local.get(['ccs:assrtToken', 'ccs:osKey']).then(s => {
    $('assrtToken').value = s['ccs:assrtToken'] || '';
    $('osKey').value = s['ccs:osKey'] || '';
  });
  $('saveKeys').addEventListener('click', async () => {
    await chrome.storage.local.set({
      'ccs:assrtToken': $('assrtToken').value.trim(),
      'ccs:osKey': $('osKey').value.trim()
    });
    setStatus('keyStatus', '已保存', true);
  });

  // ---- OpenSubtitles 账号 ----
  async function refresh() {
    const s = await bg({ type: 'os:status' });
    const loggedIn = !!s?.loggedIn;
    $('loggedOut').style.display = loggedIn ? 'none' : '';
    $('loggedIn').style.display = loggedIn ? '' : 'none';
    if (loggedIn && s.user) {
      $('userName').textContent = s.user.name || '';
      $('userLevel').textContent = s.user.vip ? '(VIP)' : (s.user.level ? `(${s.user.level})` : '');
      $('quotaLine').textContent = s.quota?.remaining != null ? `下载配额剩余 ${s.quota.remaining}` : '';
    }
  }

  $('loginBtn').addEventListener('click', async () => {
    const username = $('username').value.trim();
    const password = $('password').value;
    if (!username || !password) { setStatus('loginStatus', '请输入用户名和密码', false); return; }
    setStatus('loginStatus', '登录中…', true);
    const r = await bg({ type: 'os:login', username, password });
    if (r?.error) { setStatus('loginStatus', r.error, false); return; }
    setStatus('loginStatus', '登录成功', true);
    refresh();
  });

  $('logoutBtn').addEventListener('click', async () => {
    await bg({ type: 'os:logout' });
    setStatus('loginStatus', '已退出', true);
    refresh();
  });

  // ---- 主源 ----
  const primaryRadios = [...document.querySelectorAll('input[name="primary"]')];
  chrome.storage.local.get('ccs:primarySource').then(({ 'ccs:primarySource': v }) => {
    const r = primaryRadios.find(x => x.value === (v === 'os' ? 'os' : 'assrt'));
    if (r) r.checked = true;
  });
  primaryRadios.forEach(r => r.addEventListener('change', () => {
    if (r.checked) chrome.storage.local.set({ 'ccs:primarySource': r.value });
  }));

  // ---- 语言偏好 ----
  const langRadios = [...document.querySelectorAll('input[name="langs"]')];
  chrome.storage.local.get('ccs:langs').then(({ 'ccs:langs': langs }) => {
    if (Array.isArray(langs) && langs.length) {
      const r = langRadios.find(x => x.value === langs.join(','));
      if (r) r.checked = true;
    }
  });
  langRadios.forEach(r => r.addEventListener('change', () => {
    if (r.checked) chrome.storage.local.set({ 'ccs:langs': r.value.split(',') });
  }));

  // ---- 播放行为 ----
  chrome.storage.local.get('ccs:autoNativeOff').then(({ 'ccs:autoNativeOff': v }) => {
    $('autoNativeOff').checked = v !== false;
  });
  $('autoNativeOff').addEventListener('change', (e) => {
    chrome.storage.local.set({ 'ccs:autoNativeOff': e.target.checked });
  });

  refresh();
})();
