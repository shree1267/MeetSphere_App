(() => {
  'use strict';
  const $ = (sel) => document.querySelector(sel);
  let authMode = 'login';

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong');
    return data;
  }

  function showAuth() {
    $('#dash-view').classList.add('hidden');
    $('#auth-view').classList.remove('hidden');
  }

  function showDashboard(user) {
    $('#auth-view').classList.add('hidden');
    $('#dash-view').classList.remove('hidden');
    $('#greet-name').textContent = user.displayName;
    $('#who').textContent = '@' + user.username;
  }

  // Auth tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      authMode = btn.dataset.mode;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.signup-only').forEach((el) => el.classList.toggle('hidden', authMode !== 'signup'));
      $('#auth-submit').textContent = authMode === 'login' ? 'Log in' : 'Create account';
      $('#auth-error').textContent = '';
    });
  });

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { user } = await api(authMode === 'login' ? '/api/login' : '/api/signup', {
        method: 'POST',
        body: {
          username: $('#a-username').value.trim(),
          password: $('#a-password').value,
          displayName: $('#a-display').value.trim(),
        },
      });
      showDashboard(user);
    } catch (err) {
      $('#auth-error').textContent = err.message;
    }
  });

  $('#logout').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' });
    showAuth();
  });

  // Create a meeting: the passphrase is kept only in this browser tab
  $('#create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#dash-error').textContent = '';
    try {
      const pass = $('#c-pass').value;
      const { id } = await api('/api/rooms', { method: 'POST', body: { name: $('#c-name').value.trim() } });
      sessionStorage.setItem('meet-pass-' + id, pass);
      location.href = `/room.html?id=${id}`;
    } catch (err) {
      $('#dash-error').textContent = err.message;
    }
  });

  // Join a meeting by code
  $('#join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#dash-error').textContent = '';
    const code = $('#j-code').value.trim().toUpperCase();
    try {
      await api(`/api/rooms/${encodeURIComponent(code)}`);
      sessionStorage.setItem('meet-pass-' + code, $('#j-pass').value);
      location.href = `/room.html?id=${code}`;
    } catch (err) {
      $('#dash-error').textContent = err.message;
    }
  });

  // Start: check whether the user is already logged in
  api('/api/me')
    .then(({ user }) => (user ? showDashboard(user) : showAuth()))
    .catch(showAuth);
})();
