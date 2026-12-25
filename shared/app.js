export const THEME_KEY = 'car-parking-theme';
export const TOKEN_KEY = 'car-parking-auth-token';
export const USER_KEY = 'car-parking-auth-user';

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

export function getUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function saveAuth(token, user) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  } catch { /* ignore storage errors */ }
}

export function clearAuth() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } catch { /* ignore */ }
}

export async function api(path, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(options.headers || {})
  };
  const res = await fetch('/api/' + path.replace(/^\/+/, ''), { ...options, headers });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.message || `Request failed (${res.status})`);
  }
  return data;
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

export function money(val) {
  const num = Number(val || 0);
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function moneyShort(val) {
  const num = Number(val || 0);
  return '₹' + (Number.isInteger(num) ? num.toLocaleString('en-IN') : num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
}

export function initTheme(buttonEl) {
  const root = document.documentElement;
  let saved = '';
  try { saved = localStorage.getItem(THEME_KEY) || ''; } catch { /* ignore */ }

  function apply(dark) {
    if (dark) root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    if (buttonEl) buttonEl.textContent = dark ? '☀ Light' : '☾ Dark';
  }

  apply(saved === 'dark');
  if (buttonEl) {
    buttonEl.addEventListener('click', () => {
      const next = root.dataset.theme !== 'dark';
      apply(next);
      try { localStorage.setItem(THEME_KEY, next ? 'dark' : 'light'); } catch { /* ignore */ }
    });
  }
}

export function showToast(msg, el = document.querySelector('#toast')) {
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('show'), 2800);
}

export function todayLocalDate() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// Next full hour as local date + time. Rolls the date to tomorrow when it passes midnight.
export function nextRoundedDateTime() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1, 0, 0, 0);
  const pad = n => String(n).padStart(2, '0');
  return {
    date: `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`,
    time: `${pad(next.getHours())}:00`
  };
}


export function statusLabel(status) {
  const map = {
    confirmed: 'Confirmed',
    pending_payment: 'Payment pending',
    cancelled: 'Cancelled',
    completed: 'Completed',
    expired: 'Expired'
  };
  return map[status] || status;
}
