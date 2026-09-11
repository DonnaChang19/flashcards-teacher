// ============================================================
// teacher.js：老师后台逻辑（登录 / 学生总览 / 高频错误 / Key 管理）
// Auth 使用教师专用 Supabase 客户端；旧 Key 过渡 RPC 仍可复用 cloudstore.js。
// ============================================================
(function () {
  'use strict';

  // 各套卡片总数（用于完成率分母；与 cards 表实际条数一致）
  const DECK_TOTALS = { vwords: 197, a2words: 282, edaswords: 174, eda2words: 332, apmicrowords: 251, macrowords: 193 };
  const TOTAL_ALL = Object.values(DECK_TOTALS).reduce((a, b) => a + b, 0);
  const DECK_TITLES = { vwords: 'CIE-AS', a2words: 'CIE-A2', edaswords: 'EDX-AS', eda2words: 'EDX-A2', apmicrowords: 'AP微观', macrowords: 'AP宏观' };

  let rpcFn = null; // 测试桩
  let ALL_STUDENTS = []; // 缓存学生列表，供高频错误按学生筛选
  let authSession = null; // Supabase Auth 教师会话；不持久化密码或 token
  let authListener = null;
  let teacherAuthClient = null;
  const TEACHER_AUTH_STORAGE_KEY = 'sb-teacher-auth';

  function getTeacherAuthClient() {
    if (teacherAuthClient) return teacherAuthClient;
    if (!window.supabase || typeof window.supabase.createClient !== 'function') return null;
    if (typeof SUPABASE_URL === 'undefined' || typeof SUPABASE_ANON_KEY === 'undefined') return null;
    teacherAuthClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        storageKey: TEACHER_AUTH_STORAGE_KEY,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    });
    return teacherAuthClient;
  }

  function rpc(name, params) {
    if (rpcFn) return rpcFn(name, params);
    const client = authSession ? getTeacherAuthClient() : (window.CloudStore && CloudStore.sb);
    if (!client) {
      return Promise.reject(new Error('Supabase 未连接'));
    }
    return client.rpc(name, params);
  }

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function fmtTime(t) { if (!t) return '—'; try { return new Date(t).toLocaleString('zh-CN'); } catch (e) { return String(t); } }
  function showErr(elId, msg) { const el = $(elId); el.textContent = msg; el.classList.remove('hidden'); }
  function clearErr(elId) { const el = $(elId); if (el) { el.classList.add('hidden'); el.textContent = ''; } }

  function isAuthFailure(error) {
    if (!error) return false;
    const status = Number(error.status || error.statusCode);
    return status === 401 || status === 403 || /jwt|token|auth|permission denied/i.test(String(error.message || ''));
  }

  async function handleAuthFailure(error) {
    if (!authSession || !isAuthFailure(error)) return false;
    await doAuthLogout();
    showErr('teacherAuthErr', '教师会话已失效，请重新登录');
    return true;
  }

  function hasTeacherAuthSession(session) {
    const user = session && session.user;
    // 匿名用户也占 authenticated 角色；字段缺失/未知时按不安全处理。
    return !!(user && user.is_anonymous === false);
  }

  function showDashboard(label) {
    $('loginGate').classList.add('hidden');
    $('dash').classList.remove('hidden');
    $('whoBar').classList.remove('hidden');
    $('whoBar').textContent = '👩‍🏫 ' + (label || '教师 Auth 会话');
    const logout = $('teacherLogoutBtn');
    if (logout) logout.classList.remove('hidden');
    initDeckSelect();
  }

  function showLogin() {
    $('loginGate').classList.remove('hidden');
    $('dash').classList.add('hidden');
    $('whoBar').classList.add('hidden');
    const logout = $('teacherLogoutBtn');
    if (logout) logout.classList.add('hidden');
    const password = $('teacherPassword');
    if (password) password.value = '';
  }

  async function doAuthLogin() {
    clearErr('teacherAuthErr');
    const email = $('teacherEmail').value.trim();
    const password = $('teacherPassword').value;
    if (!email || !password) {
      showErr('teacherAuthErr', '请输入教师账户邮箱和密码');
      return;
    }
    const authClient = getTeacherAuthClient();
    if (!authClient) {
      showErr('teacherAuthErr', 'Supabase 未连接');
      $('teacherPassword').value = '';
      return;
    }
    const btn = $('teacherAuthLoginBtn');
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      const { data, error } = await authClient.auth.signInWithPassword({ email, password });
      if (error || !hasTeacherAuthSession(data && data.session)) {
        showErr('teacherAuthErr', error ? '登录失败，请检查教师账户信息' : '匿名账户不能登录教师后台');
        return;
      }
      authSession = data.session;
      showDashboard('教师 Auth 会话');
      await loadStudents();
    } catch (e) {
      showErr('teacherAuthErr', '登录失败，请稍后重试');
    } finally {
      btn.disabled = false;
      btn.textContent = originalText;
      // 密码只存在于本次输入控件，不写入日志或本地存储。
      $('teacherPassword').value = '';
    }
  }

  async function restoreAuthSession() {
    const authClient = getTeacherAuthClient();
    if (!authClient) return;
    try {
      const { data, error } = await authClient.auth.getSession();
      if (error || !hasTeacherAuthSession(data && data.session)) {
        authSession = null;
        // 教师 Auth 使用独立 storageKey；不读取或覆盖 CloudStore 的学生匿名会话。
        // 不主动 signOut 另一个客户端的会话，避免同源学生页发生连带登出。
        return;
      }
      authSession = data.session;
      showDashboard('教师 Auth 会话（已恢复）');
      await loadStudents();
    } catch (e) {
      authSession = null;
    }
  }

  async function doAuthLogout() {
    try {
      const authClient = getTeacherAuthClient();
      if (authClient) {
        await authClient.auth.signOut();
      }
    } finally {
      authSession = null;
      showLogin();
    }
  }

  function watchAuthSession() {
    const authClient = getTeacherAuthClient();
    if (!authClient || authListener) return;
    const result = authClient.auth.onAuthStateChange((event, session) => {
      // 避免在 Supabase Auth 回调栈内再次调用 Auth API。
      setTimeout(async () => {
        if (event === 'SIGNED_OUT' || !hasTeacherAuthSession(session)) {
          authSession = null;
          showLogin();
          return;
        }
        authSession = session;
        if (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN' || event === 'INITIAL_SESSION') {
          showDashboard('教师 Auth 会话');
        }
      }, 0);
    });
    authListener = result && result.data && result.data.subscription;
  }

  async function doLogin() {
    clearErr('teacherErr');
    const key = $('teacherKey').value.trim();
    if (!key) { showErr('teacherErr', '请输入老师 Key'); return; }
    try {
      const { data, error } = await rpc('teacher_login', { p_key: key });
      if (error) { showErr('teacherErr', error.message || '登录失败'); return; }
      if (!data || !data.ok) { showErr('teacherErr', (data && data.message) || '老师 Key 不正确'); return; }
      showDashboard((data.teacher && data.teacher.name ? data.teacher.name : '老师') + '（旧 Key 过渡）');
      await loadStudents();
    } catch (e) {
      showErr('teacherErr', '连接失败：' + e.message);
    }
  }

  async function loadStudents() {
    clearErr('studentErr');
    try {
      const { data, error } = await rpc('admin_list_students');
      if (error) {
        if (await handleAuthFailure(error)) return;
        showErr('studentErr', error.message || '加载失败');
        return;
      }
      const rows = (data || []);
      const body = $('studentBody');
      body.innerHTML = '';
      rows.forEach(r => {
        const studied = Number(r.studied) || 0;
        // 完成率分母按该学生所属套卡的总卡数计算（deck 范围上线后每人只学一套）
        const denom = DECK_TOTALS[r.deck] || TOTAL_ALL;
        const pct = Math.round(studied / denom * 100);
        const deckTitle = r.deck ? (DECK_TITLES[r.deck] || r.deck) : '—';
        const devBadge = r.device_bound
          ? '<span class="badge bound">🔒 已绑</span>'
          : '<span class="badge free">🔓 未绑</span>';
        const tr = document.createElement('tr');
        tr.innerHTML =
          `<td><code>${esc(r.key)}</code></td>` +
          `<td>${esc(r.student_name || '—')}</td>` +
          `<td>${esc(deckTitle)}</td>` +
          `<td>${studied}</td>` +
          `<td><span class="bar"><i style="width:${pct}%"></i></span> ${pct}%</td>` +
          `<td>${Number(r.mastered) || 0}</td>` +
          `<td>${Number(r.weak) || 0}</td>` +
          `<td class="muted">${esc(fmtTime(r.last_login))}</td>` +
          `<td>${devBadge}</td>` +
          `<td><button class="rel-btn" data-k="${esc(r.key)}">释放设备</button></td>`;
        body.appendChild(tr);
      });
      $('studentCount').textContent = '共 ' + rows.length + ' 名学生';
      ALL_STUDENTS = rows;
      populateWeakFilter();
    } catch (e) { showErr('studentErr', '加载失败：' + e.message); }
  }

  // 用学生列表填充“高频错误”里的按学生筛选下拉
  function populateWeakFilter() {
    const sel = $('weakStudent');
    if (!sel) return;
    const cur = sel.value;
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = ''; all.textContent = '全部学生';
    sel.appendChild(all);
    ALL_STUDENTS.forEach(r => {
      const o = document.createElement('option');
      o.value = r.key;
      o.textContent = (r.student_name ? r.student_name + ' · ' : '') + r.key;
      sel.appendChild(o);
    });
    sel.value = cur;
  }

  function initDeckSelect() {
    const sel = $('weakDeck');
    if (sel.options.length) return;
    Object.keys(DECK_TITLES).forEach(slug => {
      const o = document.createElement('option');
      o.value = slug; o.textContent = DECK_TITLES[slug];
      sel.appendChild(o);
    });
  }

  async function loadWeak() {
    clearErr('weakErr');
    const deck = $('weakDeck').value;
    const stu = $('weakStudent') ? $('weakStudent').value : '';
    try {
      const { data, error } = await rpc('admin_top_weak_terms', { p_deck: deck, p_limit: 15, p_student_key: stu || null });
      if (error) {
        if (await handleAuthFailure(error)) return;
        showErr('weakErr', error.message || '查询失败');
        return;
      }
      const rows = (data || []);
      const body = $('weakBody');
      body.innerHTML = '';
      if (!rows.length) { body.innerHTML = '<tr><td colspan="4" class="muted">暂无错误记录</td></tr>'; return; }
      rows.forEach(r => {
        const list = Array.isArray(r.students) ? r.students : [];
        const valid = list.filter(s => s && (s.key || s.name));
        const students = valid.map(s =>
          `<span class="stu">${esc(s.key || '')}${s.name ? '·' + esc(s.name) : ''} <em>×${Number(s.cnt) || 0}</em></span>`
        ).join('');
        const debug = valid.length ? '' : ' <span class="muted" title="students 字段未返回有效数据">(数据异常)</span>';
        const tr = document.createElement('tr');
        tr.innerHTML =
          `<td>${esc(r.term)}</td>` +
          `<td>${Number(r.wrongs) || 0}</td>` +
          `<td>${Number(r.student_count) || 0}</td>` +
          `<td class="stus">${students || '—'}${debug}</td>`;
        body.appendChild(tr);
      });
    } catch (e) { showErr('weakErr', '加载失败：' + e.message); }
  }

  async function genKeys() {
    const n = Math.max(1, Math.min(200, parseInt($('genCount').value, 10) || 10));
    const msg = $('keyMsg');
    msg.className = 'msg'; msg.textContent = '生成中…';
    try {
      const deck = $('genDeck').value || null;
      const { data, error } = await rpc('admin_generate_keys', { p_count: n, p_note: null, p_deck: deck });
      if (error) {
        if (await handleAuthFailure(error)) return;
        msg.className = 'msg err'; msg.textContent = error.message || '生成失败'; return;
      }
      const keys = (data && data.keys) || [];
      const list = $('keyList');
      list.innerHTML = '';
      keys.forEach(k => {
        const chip = document.createElement('div');
        chip.className = 'keychip';
        chip.innerHTML = `<span>${esc(k)}</span><button data-k="${esc(k)}">复制</button>`;
        list.appendChild(chip);
      });
      msg.className = 'msg ok';
      msg.textContent = '已生成 ' + keys.length + ' 个 Key（点击复制分发）。';
      bindCopy();
    } catch (e) { msg.className = 'msg err'; msg.textContent = '生成失败：' + e.message; }
  }

  function bindCopy() {
    document.querySelectorAll('#keyList button').forEach(b => {
      b.addEventListener('click', () => {
        const k = b.getAttribute('data-k');
        if (navigator.clipboard) navigator.clipboard.writeText(k);
        b.textContent = '已复制';
        setTimeout(() => { b.textContent = '复制'; }, 1200);
      });
    });
  }

  async function resetKey() {
    const k = $('resetKey').value.trim();
    const msg = $('keyMsg');
    if (!k) { msg.className = 'msg err'; msg.textContent = '请输入要解绑的 Key'; return; }
    try {
      const { data, error } = await rpc('admin_reset_key', { p_key: k });
      if (error) {
        if (await handleAuthFailure(error)) return;
        msg.className = 'msg err'; msg.textContent = error.message || '操作失败'; return;
      }
      msg.className = (data && data.ok) ? 'msg ok' : 'msg err';
      msg.textContent = (data && data.message) || '完成';
    } catch (e) { msg.className = 'msg err'; msg.textContent = '操作失败：' + e.message; }
  }

  async function onReleaseClick(e) {
    const btn = e.target.closest && e.target.closest('.rel-btn');
    if (!btn) return;
    const k = btn.getAttribute('data-k');
    if (!k) return;
    if (!confirm(`确定释放 Key「${k}」绑定的设备吗？\n学生将可以在新浏览器 / 清除缓存后，用原 Key 重新激活；学习进度不受影响。`)) return;
    btn.disabled = true; btn.textContent = '释放中…';
    try {
      const { data, error } = await rpc('admin_reset_key', { p_key: k });
      if (error) {
        if (await handleAuthFailure(error)) return;
        alert('释放失败：' + (error.message || '操作失败')); btn.disabled = false; btn.textContent = '释放设备'; return;
      }
      alert((data && data.message) || '已释放设备');
      loadStudents(); // 刷新列表与设备状态徽章
    } catch (err) { alert('释放失败：' + err.message); btn.disabled = false; btn.textContent = '释放设备'; }
  }

  function switchTab(name) {
    document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    ['students', 'weak', 'keys'].forEach(t => $('tab-' + t).classList.toggle('hidden', t !== name));
  }

  function bind() {
    // 初始化 Supabase 客户端（teacher 不需要 deck）
    if (window.CloudStore && CloudStore.init) { try { CloudStore.init(null); } catch (e) {} }

    $('teacherAuthLoginBtn').addEventListener('click', doAuthLogin);
    $('teacherEmail').addEventListener('keydown', e => { if (e.key === 'Enter') doAuthLogin(); });
    $('teacherPassword').addEventListener('keydown', e => { if (e.key === 'Enter') doAuthLogin(); });
    $('teacherLoginBtn').addEventListener('click', doLogin);
    $('teacherKey').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
    $('teacherLogoutBtn').addEventListener('click', doAuthLogout);
    document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    $('refreshStudents').addEventListener('click', loadStudents);
    // 学生列表每行「释放设备」按钮：事件委托（tbody 重新渲染后监听仍在）
    $('studentBody').addEventListener('click', onReleaseClick);
    $('weakBtn').addEventListener('click', loadWeak);
    $('genBtn').addEventListener('click', genKeys);
    $('resetBtn').addEventListener('click', resetKey);
    watchAuthSession();
    restoreAuthSession();
  }

  window.Teacher = { doLogin, doAuthLogin, doAuthLogout, restoreAuthSession, loadStudents, loadWeak, genKeys, resetKey, switchTab, rpc, _setRpc(fn) { rpcFn = fn; } };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
