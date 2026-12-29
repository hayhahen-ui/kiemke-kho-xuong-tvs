export const MIN_PASSWORD_LENGTH = 8;

const SUPPORTED_AUTH_FLOWS = new Set(['invite', 'recovery']);

/**
 * Phân tích URL hash do Supabase Auth redirect về (invite / recovery / lỗi link).
 * Phải gọi đồng bộ trước khi createClient() để tránh detectSessionInUrl xóa mất hash.
 */
export function parseAuthFlowFromHash(rawHash = '') {
  const cleaned = String(rawHash ?? '').replace(/^#/, '').trim();
  if (!cleaned) {
    return { type: null, errorCode: null, errorDescription: null };
  }
  const params = new URLSearchParams(cleaned);
  const rawType = (params.get('type') || '').trim().toLowerCase();
  const type = SUPPORTED_AUTH_FLOWS.has(rawType) ? rawType : null;
  const errorCode = (params.get('error_code') || params.get('error') || '').trim() || null;
  const errorDescription = (params.get('error_description') || '').trim() || null;
  return { type, errorCode, errorDescription };
}

export function validateNewPassword(password, confirmPassword) {
  const pw = String(password ?? '');
  const confirm = String(confirmPassword ?? '');
  if (!pw) return 'Vui lòng nhập mật khẩu mới.';
  if (pw.length < MIN_PASSWORD_LENGTH) {
    return `Mật khẩu mới cần ít nhất ${MIN_PASSWORD_LENGTH} ký tự.`;
  }
  if (pw !== confirm) return 'Mật khẩu xác nhận không khớp.';
  return '';
}

export function translateAuthError(error) {
  if (!error) return '';
  const code = String(error.code || error.error_code || '').trim().toLowerCase();
  const msg = String(error.message || error.error_description || error || '').trim();
  const combined = `${code} ${msg}`.toLowerCase();

  if (code === 'otp_expired' || /otp_expired|token has expired|email link is invalid|has expired/.test(combined)) {
    return 'Liên kết mời hoặc đặt lại mật khẩu đã hết hạn hoặc không hợp lệ. Vui lòng nhờ quản trị viên gửi lại liên kết mới.';
  }
  if (code === 'same_password' || /different from the old password|same password/.test(combined)) {
    return 'Mật khẩu mới phải khác mật khẩu hiện tại.';
  }
  if (code === 'weak_password' || /password should be at least|weak password|too short/.test(combined)) {
    return `Mật khẩu quá yếu. Vui lòng dùng ít nhất ${MIN_PASSWORD_LENGTH} ký tự (nên gồm chữ hoa, chữ thường và số).`;
  }
  if (code === 'reauthentication_needed' || /reauthentication/.test(combined)) {
    return 'Phiên xác thực đã hết hạn. Vui lòng mở lại liên kết trong email.';
  }
  if (code === 'session_not_found' || /auth session missing|not authenticated|jwt expired/.test(combined)) {
    return 'Không tìm thấy phiên xác thực từ liên kết email. Vui lòng mở lại liên kết mời hoặc đặt lại mật khẩu mới nhất.';
  }
  if (code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit' || /rate[_ ]limit|too many requests|429/.test(combined)) {
    return 'Bạn thao tác quá nhiều lần. Vui lòng chờ một lát rồi thử lại.';
  }
  if (code === 'invalid_credentials' || /invalid login credentials/.test(combined)) {
    return 'Email hoặc mật khẩu không đúng.';
  }
  if (/failed to fetch|networkerror|network request failed|offline/.test(combined)) {
    return 'Không kết nối được tới máy chủ xác thực. Vui lòng kiểm tra mạng và thử lại.';
  }
  return msg ? `Không thể đặt mật khẩu mới: ${msg}` : 'Không thể đặt mật khẩu mới. Vui lòng thử lại.';
}

export function clearAuthHash(win = typeof window !== 'undefined' ? window : null) {
  if (!win?.location?.hash || typeof win.history?.replaceState !== 'function') return;
  const nextUrl = `${win.location.pathname || '/'}${win.location.search || ''}`;
  win.history.replaceState(null, '', nextUrl);
}

/**
 * Kiểm tra mật khẩu hợp lệ rồi gọi supabase.auth.updateUser({ password }).
 * Trả về `{ ok: true, user }` hoặc `{ ok: false, error }` (tiếng Việt).
 */
export async function completePasswordSetup(client, password, confirmPassword) {
  const validationError = validateNewPassword(password, confirmPassword);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  if (!client?.auth || typeof client.auth.updateUser !== 'function') {
    return { ok: false, error: 'Chưa kết nối được dịch vụ xác thực Supabase.' };
  }
  try {
    const { data, error } = await client.auth.updateUser({ password: String(password) });
    if (error) {
      return { ok: false, error: translateAuthError(error) };
    }
    return { ok: true, user: data?.user ?? null };
  } catch (error) {
    return { ok: false, error: translateAuthError(error) };
  }
}
