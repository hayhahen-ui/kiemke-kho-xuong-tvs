import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_PASSWORD_LENGTH,
  clearAuthHash,
  completePasswordSetup,
  parseAuthFlowFromHash,
  translateAuthError,
  validateNewPassword,
} from './auth-flow.js';

test('parseAuthFlowFromHash detects invite, recovery, errors, and ignores unrelated hashes', () => {
  assert.deepEqual(
    parseAuthFlowFromHash('#access_token=abc&refresh_token=def&type=invite'),
    { type: 'invite', errorCode: null, errorDescription: null },
  );
  assert.deepEqual(
    parseAuthFlowFromHash('access_token=abc&type=recovery'),
    { type: 'recovery', errorCode: null, errorDescription: null },
  );
  assert.deepEqual(
    parseAuthFlowFromHash('#access_token=abc&type=signup'),
    { type: null, errorCode: null, errorDescription: null },
  );
  assert.deepEqual(
    parseAuthFlowFromHash('#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired'),
    {
      type: null,
      errorCode: 'otp_expired',
      errorDescription: 'Email link is invalid or has expired',
    },
  );
  assert.deepEqual(parseAuthFlowFromHash(''), { type: null, errorCode: null, errorDescription: null });
});

test('validateNewPassword checks empty, minimum length, and confirmation mismatch in Vietnamese', () => {
  assert.match(validateNewPassword('', ''), /nhập mật khẩu/);
  assert.match(validateNewPassword('1234567', '1234567'), new RegExp(`${MIN_PASSWORD_LENGTH} ký tự`));
  assert.match(validateNewPassword('MatKhau123', 'MatKhau456'), /không khớp/);
  assert.equal(validateNewPassword('MatKhau123', 'MatKhau123'), '');
});

test('translateAuthError returns Vietnamese messages for common Supabase auth errors', () => {
  assert.match(translateAuthError({ code: 'otp_expired', message: 'Email link is invalid or has expired' }), /hết hạn|không hợp lệ/);
  assert.match(translateAuthError({ code: 'same_password', message: 'New password should be different from the old password.' }), /khác mật khẩu hiện tại/);
  assert.match(translateAuthError({ code: 'weak_password', message: 'Password should be at least 8 characters.' }), /quá yếu/);
  assert.match(translateAuthError({ message: 'Auth session missing!' }), /Không tìm thấy phiên xác thực/);
  assert.match(translateAuthError({ message: 'over_request_rate_limit' }), /quá nhiều lần/);
  assert.match(translateAuthError({ message: 'Failed to fetch' }), /Không kết nối được/);
  assert.match(translateAuthError({ message: 'Unexpected server error' }), /^Không thể đặt mật khẩu mới:/);
});

test('completePasswordSetup validates before calling updateUser, handles API success, API error, and thrown errors', async () => {
  let calls = [];
  const client = {
    auth: {
      async updateUser(payload) {
        calls.push(payload);
        return { data: { user: { id: 'u1', email: 'admin@tvs.local' } }, error: null };
      },
    },
  };

  // Validation short-circuit: never calls updateUser
  const bad = await completePasswordSetup(client, '123', '123');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /ít nhất 8 ký tự/);
  assert.equal(calls.length, 0);

  // Valid password calls supabase.auth.updateUser({ password })
  const ok = await completePasswordSetup(client, 'MatKhauMoi2026', 'MatKhauMoi2026');
  assert.equal(ok.ok, true);
  assert.equal(ok.user.id, 'u1');
  assert.deepEqual(calls, [{ password: 'MatKhauMoi2026' }]);

  // Supabase returned error -> Vietnamese message
  const errClient = {
    auth: {
      async updateUser() {
        return { data: { user: null }, error: { code: 'same_password', message: 'New password should be different from the old password.' } };
      },
    },
  };
  const same = await completePasswordSetup(errClient, 'MatKhauMoi2026', 'MatKhauMoi2026');
  assert.equal(same.ok, false);
  assert.match(same.error, /khác mật khẩu hiện tại/);

  // Thrown network error -> Vietnamese message
  const throwClient = {
    auth: {
      async updateUser() {
        throw new Error('Failed to fetch');
      },
    },
  };
  const net = await completePasswordSetup(throwClient, 'MatKhauMoi2026', 'MatKhauMoi2026');
  assert.equal(net.ok, false);
  assert.match(net.error, /Không kết nối được/);
});

test('clearAuthHash removes hash while keeping pathname and search', () => {
  const replaced = [];
  const fakeWin = {
    location: { pathname: '/app', search: '?tab=1', hash: '#access_token=xyz&type=invite' },
    history: { replaceState: (_s, _t, url) => replaced.push(url) },
  };
  clearAuthHash(fakeWin);
  assert.deepEqual(replaced, ['/app?tab=1']);

  // No-op when hash empty
  const fakeCleanWin = {
    location: { pathname: '/app', search: '', hash: '' },
    history: { replaceState: () => { throw new Error('should not call'); } },
  };
  clearAuthHash(fakeCleanWin);
});
