// fetch có thông báo lỗi mạng rõ ràng: thay "fetch failed" bằng tên hệ thống không kết nối được + lý do.
const WHY = {
  UND_ERR_CONNECT_TIMEOUT: 'hết thời gian chờ kết nối — máy chủ không trả lời (đang tắt, hoặc tường lửa / IT chặn truy cập từ ngoài công ty)',
  ETIMEDOUT: 'hết thời gian chờ kết nối — máy chủ không trả lời (đang tắt, hoặc tường lửa / IT chặn truy cập từ ngoài công ty)',
  UND_ERR_HEADERS_TIMEOUT: 'kết nối được nhưng máy chủ xử lý quá lâu',
  UND_ERR_BODY_TIMEOUT: 'kết nối được nhưng máy chủ trả dữ liệu quá lâu',
  ECONNREFUSED: 'máy chủ từ chối kết nối (dịch vụ đang tắt?)',
  ECONNRESET: 'kết nối bị ngắt giữa chừng',
  UND_ERR_SOCKET: 'kết nối bị ngắt giữa chừng',
  EHOSTUNREACH: 'không có đường mạng tới máy chủ',
  ENETUNREACH: 'không có đường mạng tới máy chủ',
  ENOTFOUND: 'không tìm thấy tên miền (kiểm tra lại địa chỉ cấu hình)',
  EAI_AGAIN: 'không tra được tên miền (lỗi DNS tạm thời)',
};
const hostOf = (url) => { try { return new URL(url).host; } catch (_) { return ''; } };

/** name: tên hệ thống hiện trong thông báo, vd 'ERP'. */
module.exports = (name) => async (url, options) => {
  try {
    return await fetch(url, options);
  } catch (e) {
    const c = e.cause || {};
    if (e.message !== 'fetch failed') throw e; // lỗi khác (vd URL sai, tự huỷ do quá hạn) giữ nguyên
    const code = c.code || (c.errors && c.errors[0] && c.errors[0].code) || '';
    const why = WHY[code] || (/CERT|SSL|TLS/i.test(code) ? 'lỗi chứng chỉ HTTPS' : c.message || 'lỗi mạng');
    const err = new Error(`Không kết nối được ${name} (${hostOf(url)}): ${why}${code ? ` [${code}]` : ''}`);
    err.code = 'NETWORK_ERROR'; err.cause = c;
    console.error(`[net] ${err.message}`);
    throw err;
  }
};
