'use strict';
// The JSON API needs the same session as the admin page, so the tests sign in once and
// send the token with every call.

async function signIn(base, password = 'test-admin-password') {
  const res = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('sign in failed: ' + (body.error || res.status));
  return body.token;
}

function withAuth(token) {
  return (url, opts = {}) => fetch(url, {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token },
  });
}

module.exports = { signIn, withAuth };
