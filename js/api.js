/*!
 * Nadasaurus Attendance - lapisan API (pengganti api/*.php)
 *
 * Urutan <script> di setiap halaman:
 *   <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js"></script>
 *   <script src="/js/supabase-config.js"></script>
 *   <script src="/js/api.js"></script>
 *
 * Mengekspos satu global: window.NadaAPI
 *
 * Catatan arsitektur:
 *   - Tidak memakai Supabase Auth. Login = RPC staff_login / admin_login / demo_login
 *     yang mengembalikan token sesi (12 jam). Token disimpan di browser dan
 *     dikirim sebagai argumen RPC. Hash password/PIN tidak pernah sampai ke klien.
 *   - Semua error dinormalisasi menjadi NadaError { message, status, code, network }.
 */
(function (global) {
  'use strict';

  var CFG = global.NADA_CONFIG;
  if (!CFG || !CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY || /YOUR-/.test(CFG.SUPABASE_URL + CFG.SUPABASE_ANON_KEY)) {
    throw new Error('NADA_CONFIG belum diisi. Salin js/supabase-config.example.js menjadi js/supabase-config.js.');
  }
  if (!global.supabase || typeof global.supabase.createClient !== 'function') {
    throw new Error('supabase-js belum dimuat. Tambahkan <script> supabase-js sebelum api.js.');
  }

  var sb = global.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  var TZ = 'Asia/Jakarta';
  var BUCKET = 'selfies';

  /* =========================================================================
   * ERROR
   * ======================================================================= */
  function NadaError(message, opts) {
    opts = opts || {};
    var e = new Error(message);
    e.name = 'NadaError';
    e.status = opts.status || 0;      // 401 sesi, 403 ditolak, 409 duplikat, 422 input, 413 file besar, 0 jaringan
    e.code = opts.code || null;
    e.network = !!opts.network;       // true = gagal jaringan -> boleh masuk antrean offline
    return e;
  }

  function isNetworkMessage(m) {
    return /failed to fetch|networkerror|network request failed|load failed|fetch failed|offline/i.test(m || '');
  }

  // Ubah error PostgREST / Storage menjadi NadaError
  function normalize(error, httpStatus) {
    var code = (error && error.code) || '';
    var m = /^PT(\d{3})$/.exec(code);
    var status = m ? parseInt(m[1], 10) : (httpStatus || (error && (error.statusCode | 0)) || 0);
    var msg = (error && error.message) || 'Terjadi kesalahan.';
    var network = httpStatus === 0 || isNetworkMessage(msg);
    if (network) { return NadaError('Tidak ada koneksi internet.', { status: 0, network: true, code: code }); }
    if (!m && status >= 500) { msg = 'Server sedang bermasalah. Coba lagi sebentar.'; }
    return NadaError(msg, { status: status, code: code });
  }

  /* =========================================================================
   * SESI (token RPC)
   * ======================================================================= */
  // Staff: localStorage (tetap login antar kunjungan, seperti versi PHP).
  // Admin: sessionStorage (hilang saat tab ditutup).
  var STORE_KEY = { staff: 'nada.session.staff', admin: 'nada.session.admin' };

  function storeFor(role) {
    try { return role === 'admin' ? global.sessionStorage : global.localStorage; } catch (_) { return null; }
  }

  function getSession(role) {
    var st = storeFor(role);
    if (!st) { return null; }
    try {
      var s = JSON.parse(st.getItem(STORE_KEY[role]));
      if (!s || !s.token || !(s.expiresAt > Date.now())) { st.removeItem(STORE_KEY[role]); return null; }
      return s;
    } catch (_) { return null; }
  }

  function setSession(role, data) {
    var st = storeFor(role);
    var s = {
      token: data.token,
      expiresAt: Date.now() + ((data.expires_in || 43200) * 1000),
      staff: data.staff || null,
    };
    if (st) { try { st.setItem(STORE_KEY[role], JSON.stringify(s)); } catch (_) { /* penyimpanan penuh/diblokir */ } }
    return s;
  }

  function clearSession(role) {
    var st = storeFor(role);
    if (st) { try { st.removeItem(STORE_KEY[role]); } catch (_) { /* abaikan */ } }
  }

  function requireSession(role) {
    var s = getSession(role);
    if (!s) {
      throw NadaError(role === 'admin' ? 'Silakan masukkan PIN admin.' : 'Silakan login terlebih dahulu.', { status: 401 });
    }
    return s;
  }

  function emitExpired(role) {
    clearSession(role);
    try { global.dispatchEvent(new CustomEvent('nada:session-expired', { detail: { role: role } })); } catch (_) { /* abaikan */ }
  }

  /* =========================================================================
   * RPC helper
   * ======================================================================= */
  async function rpc(fn, args, role) {
    var res;
    try {
      res = await sb.rpc(fn, args || {});
    } catch (e) {
      throw NadaError('Tidak ada koneksi internet.', { network: true });
    }
    if (res.error) {
      var err = normalize(res.error, res.status);
      if (err.status === 401 && role) { emitExpired(role); }
      throw err;
    }
    return res.data;
  }

  function nn(v) { return (v === undefined || v === '') ? null : v; }   // undefined/'' -> null untuk argumen RPC

  /* =========================================================================
   * KONFIGURASI PUBLIK (cabang + pengaturan non-rahasia)  [= absen.php?action=branches]
   * ======================================================================= */
  var cfgCache = null;
  var cfgCacheAt = 0;

  async function getPublicConfig(force) {
    if (!force && cfgCache && Date.now() - cfgCacheAt < 60000) { return cfgCache; }
    var r = await Promise.all([
      sb.from('app_settings').select('setting_key,setting_value'),
      sb.from('branches').select('id,name,lat,lng,radius_m').order('id'),
    ]);
    if (r[0].error) { throw normalize(r[0].error, r[0].status); }
    if (r[1].error) { throw normalize(r[1].error, r[1].status); }
    var s = {};
    r[0].data.forEach(function (x) { s[x.setting_key] = x.setting_value; });
    cfgCache = {
      settings: {
        app_name: s.app_name || CFG.APP_NAME || 'Nadasaurus Attendance',
        company_name: s.company_name || CFG.COMPANY_NAME || 'Nadasaurus Retail',
        demo_mode: s.demo_mode === '1',
        shift_pagi_tepat_hingga: s.shift_pagi_tepat_hingga || '09:30',
        shift_pagi_hingga: s.shift_pagi_hingga || '10:30',
        shift_siang_tepat_hingga: s.shift_siang_tepat_hingga || '12:30',
        radius_default_m: parseInt(s.radius_default_m, 10) || 100,
        enforce_radius: s.enforce_radius === '1',
        allow_multiple_per_day: s.allow_multiple_per_day === '1',
        max_photo_mb: parseInt(s.max_photo_mb, 10) || 5,
      },
      branches: r[1].data.map(function (b) {
        return { id: b.id, name: b.name, lat: b.lat, lng: b.lng, radius_m: b.radius_m };
      }),
    };
    cfgCacheAt = Date.now();
    return cfgCache;
  }

  // Daftar nama staff aktif (opsional, untuk dropdown). Tanpa username/hash.
  async function listStaff(branchId) {
    var q = sb.from('staff').select('id,branch_id,name').order('name');
    if (branchId) { q = q.eq('branch_id', branchId); }
    var r = await q;
    if (r.error) { throw normalize(r.error, r.status); }
    return r.data;
  }

  /* =========================================================================
   * AUTENTIKASI  [= auth.php]
   * ======================================================================= */
  function unwrapLogin(role, data) {
    if (!data || data.ok !== true) {
      throw NadaError((data && data.error) || 'Login gagal.', { status: 401 });
    }
    return setSession(role, data);
  }

  async function staffLogin(username, password) {
    return unwrapLogin('staff', await rpc('staff_login', { p_username: username, p_password: password }));
  }

  async function adminLogin(pin) {
    return unwrapLogin('admin', await rpc('admin_login', { p_pin: pin }));
  }

  // Tombol "Masuk sebagai ... Demo". role: 'staff' | 'admin'
  async function demoLogin(role) {
    return unwrapLogin(role, await rpc('demo_login', { p_role: role }));
  }

  async function logout(role) {
    var s = getSession(role);
    clearSession(role);
    if (s) { try { await rpc('logout', { p_token: s.token }); } catch (_) { /* sesi lokal sudah dihapus */ } }
  }

  async function changeStaffPassword(oldPw, newPw) {
    var s = requireSession('staff');
    return rpc('staff_change_password', { p_token: s.token, p_old: oldPw, p_new: newPw }, 'staff');
  }

  /* =========================================================================
   * STAFF: profil & absensi  [= absen.php]
   * ======================================================================= */
  async function staffMe() {
    var s = requireSession('staff');
    var data = await rpc('staff_me', { p_token: s.token }, 'staff');
    if (data && data.staff) {            // segarkan data staff yang tersimpan
      s.staff = Object.assign({}, s.staff, data.staff, { cabang: data.branch && data.branch.name });
      setSession('staff', { token: s.token, expires_in: Math.max(1, Math.round((s.expiresAt - Date.now()) / 1000)), staff: s.staff });
    }
    return data;
  }

  function wibParts(date) {
    var f = new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    var o = {};
    f.formatToParts(date).forEach(function (p) { o[p.type] = p.value; });
    return o;
  }

  function randomHex(n) {
    var a = new Uint8Array(n);
    (global.crypto || global.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('').slice(0, n);
  }

  // Path harus cocok dengan kebijakan Storage & validasi RPC:
  //   selfie/YYYY-MM/<nama>_<YYYY-MM-DD>_<HHMMSS>_<acak>.jpg
  function buildPhotoPath(staffName, when, mime) {
    var p = wibParts(when);
    var safe = String(staffName || 'staff').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'staff';
    var ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    return 'selfie/' + p.year + '-' + p.month + '/' + safe + '_' + p.year + '-' + p.month + '-' + p.day +
      '_' + p.hour + p.minute + p.second + '_' + randomHex(6) + '.' + ext;
  }

  function photoUrl(path) {
    if (!path) { return null; }
    return sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
  }

  /**
   * Simpan absensi: upload selfie ke Storage, lalu panggil RPC submit_attendance.
   * @param {Object} o
   * @param {'Open'|'Close'} o.status
   * @param {number} o.lat
   * @param {number} o.lng
   * @param {number} [o.accuracy]
   * @param {string} [o.alamat]
   * @param {Blob}   o.foto            selfie (JPEG/PNG/WebP, maks sesuai pengaturan)
   * @param {string|number|Date} [o.clientTime]  waktu asli (untuk antrean offline)
   */
  async function submitAttendance(o) {
    var s = requireSession('staff');
    var cfg = await getPublicConfig().catch(function () { return null; });
    var maxMb = cfg ? cfg.settings.max_photo_mb : 5;

    if (!(o.foto instanceof Blob)) { throw NadaError('Foto selfie wajib diambil.', { status: 422 }); }
    if (o.foto.size > maxMb * 1024 * 1024) { throw NadaError('Ukuran foto maksimal ' + maxMb + ' MB.', { status: 413 }); }
    var mime = o.foto.type || 'image/jpeg';
    if (['image/jpeg', 'image/png', 'image/webp'].indexOf(mime) < 0) {
      throw NadaError('Format foto harus JPEG, PNG, atau WebP.', { status: 422 });
    }

    var when = o.clientTime ? new Date(o.clientTime) : new Date();
    if (isNaN(when.getTime())) { when = new Date(); }
    var path = buildPhotoPath((s.staff && s.staff.name) || 'staff', when, mime);

    var up;
    try {
      up = await sb.storage.from(BUCKET).upload(path, o.foto, { contentType: mime, upsert: false, cacheControl: '31536000' });
    } catch (e) {
      throw NadaError('Tidak ada koneksi internet.', { network: true });
    }
    if (up.error) {
      var ue = normalize(up.error, up.error.statusCode ? parseInt(up.error.statusCode, 10) : undefined);
      if (!ue.network && ue.status === 0) { ue = NadaError('Upload foto gagal: ' + up.error.message, { status: 422 }); }
      throw ue;
    }

    var res = await rpc('submit_attendance', {
      p_token: s.token,
      p_status: o.status,
      p_lat: Number(o.lat),
      p_lng: Number(o.lng),
      p_accuracy: o.accuracy == null ? null : Number(o.accuracy),
      p_alamat: nn(o.alamat),
      p_foto_path: path,
      p_client_time: o.clientTime ? when.toISOString() : null,
    }, 'staff');
    res.foto_url = photoUrl(path);
    return res;
  }

  /* =========================================================================
   * ANTREAN OFFLINE (IndexedDB)  - pengganti antrean localStorage lama
   * ======================================================================= */
  var Q_DB = 'nada-offline';
  var Q_STORE = 'queue';

  function openDB() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) { return reject(NadaError('Penyimpanan offline tidak didukung browser ini.')); }
      var r = global.indexedDB.open(Q_DB, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(Q_STORE, { keyPath: 'id', autoIncrement: true }); };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
  }

  async function qRun(mode, fn) {
    var db = await openDB();
    return new Promise(function (resolve, reject) {
      var t = db.transaction(Q_STORE, mode);
      var req = fn(t.objectStore(Q_STORE));
      t.oncomplete = function () { db.close(); resolve(req ? req.result : undefined); };
      t.onerror = t.onabort = function () { db.close(); reject(t.error); };
    });
  }

  var queue = {
    // item: { status, lat, lng, accuracy, alamat, foto:Blob, clientTime } (dikaitkan ke staff yang login)
    async add(item) {
      var s = requireSession('staff');
      var rec = Object.assign({}, item, {
        staffId: s.staff && s.staff.id,
        clientTime: item.clientTime ? new Date(item.clientTime).toISOString() : new Date().toISOString(),
        queuedAt: Date.now(),
      });
      await qRun('readwrite', function (st) { return st.add(rec); });
      return queue.count();
    },
    async list() {
      var s = getSession('staff');
      var all = await qRun('readonly', function (st) { return st.getAll(); });
      return (all || []).filter(function (x) { return !s || !s.staff || x.staffId === s.staff.id; });
    },
    async count() { return (await queue.list()).length; },
    async remove(id) { await qRun('readwrite', function (st) { return st.delete(id); }); },
    /**
     * Kirim semua antrean. Berhenti saat jaringan putus atau sesi habis (item tetap tersimpan).
     * Item yang ditolak server secara permanen (duplikat/validasi) dibuang & dilaporkan di `rejected`.
     */
    async flush() {
      var items = (await queue.list()).sort(function (a, b) { return a.queuedAt - b.queuedAt; });
      var sent = [], rejected = [], stopped = null;
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        try {
          var r = await submitAttendance(it);
          await queue.remove(it.id);
          sent.push(r);
        } catch (e) {
          if (e.network || e.status === 401) { stopped = e.network ? 'offline' : 'session'; break; }
          await queue.remove(it.id);
          rejected.push({ item: it, error: e.message, status: e.status });
        }
      }
      return { sent: sent, rejected: rejected, remaining: await queue.count(), stopped: stopped };
    },
  };

  /* =========================================================================
   * ADMIN  [= admin.php]
   * ======================================================================= */
  function adminCall(fn, args) {
    var s = requireSession('admin');
    return rpc(fn, Object.assign({ p_token: s.token }, args || {}), 'admin');
  }

  var admin = {
    getStaff: function () { return adminCall('admin_get_staff'); },

    saveBranch: function (b) {
      return adminCall('admin_save_branch', {
        p_id: b.id == null ? null : b.id, p_name: b.name,
        p_lat: nn(b.lat), p_lng: nn(b.lng), p_radius_m: nn(b.radius_m),
        p_is_active: b.is_active !== false,
      });
    },
    deleteBranch: function (id) { return adminCall('admin_delete_branch', { p_id: id }); },

    saveStaff: function (s) {
      return adminCall('admin_save_staff', {
        p_id: s.id == null ? null : s.id, p_branch_id: s.branch_id, p_name: s.name,
        p_username: nn(s.username), p_password: nn(s.password),
        p_reset_password: !!s.reset_password, p_is_active: s.is_active !== false,
      });
    },
    deleteStaff: function (id) { return adminCall('admin_delete_staff', { p_id: id }); },

    getSettings: function () { return adminCall('admin_get_settings'); },
    saveSettings: function (settings) { return adminCall('admin_save_settings', { p_settings: settings }); },
    changePin: function (oldPin, newPin, confirmPin) {
      return adminCall('admin_change_pin', { p_old: oldPin, p_new: newPin, p_confirm: confirmPin });
    },

    // { from:'YYYY-MM-DD', to:'YYYY-MM-DD', branchId, staffId, limit }
    getReport: function (f) {
      f = f || {};
      return adminCall('admin_get_report', {
        p_from: nn(f.from), p_to: nn(f.to),
        p_branch_id: f.branchId == null || f.branchId === '' ? null : Number(f.branchId),
        p_staff_id: f.staffId == null || f.staffId === '' ? null : Number(f.staffId),
        p_limit: f.limit || 2000,
      });
    },
    deleteLogs: function (ids) { return adminCall('admin_delete_logs', { p_ids: [].concat(ids) }); },
    cleanupMonth: function (month) { return adminCall('admin_cleanup_logs', { p_month: month }); },
  };

  /* =========================================================================
   * GPS: simulasi lokasi untuk pengguna laptop/PC (mode demo)
   * ======================================================================= */
  function haversine(lat1, lng1, lat2, lng2) {
    var R = 6371000, r = Math.PI / 180;
    var a = Math.pow(Math.sin((lat2 - lat1) * r / 2), 2) +
      Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.pow(Math.sin((lng2 - lng1) * r / 2), 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  // Cabang berkoordinat yang paling dekat dengan titik `from` {lat,lng}
  function nearestBranch(from, branches) {
    var best = null, bestD = Infinity;
    (branches || []).forEach(function (b) {
      if (b.lat == null || b.lng == null) { return; }
      var d = haversine(from.lat, from.lng, b.lat, b.lng);
      if (d < bestD) { bestD = d; best = b; }
    });
    return best ? Object.assign({}, best, { distance_m: bestD }) : null;
  }

  // Titik acak di dalam radius cabang (maks ~60% radius) -> {lat,lng,accuracy,simulated:true}
  function simulateLocationAt(branch) {
    var radius = branch.radius_m || 100;
    var d = Math.random() * Math.min(radius * 0.6, 60);
    var theta = Math.random() * 2 * Math.PI;
    var dLat = (d * Math.cos(theta)) / 111320;
    var dLng = (d * Math.sin(theta)) / (111320 * Math.cos(branch.lat * Math.PI / 180));
    return {
      lat: +(branch.lat + dLat).toFixed(7),
      lng: +(branch.lng + dLng).toFixed(7),
      accuracy: Math.round(8 + Math.random() * 17),
      simulated: true,
    };
  }

  /* =========================================================================
   * EKSPOR CSV / EXCEL (sisi klien)
   * ======================================================================= */
  function csvCell(v) {
    if (v == null) { return ''; }
    var s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) { s = "'" + s; }                // cegah formula injection di Excel
    return /[",\n\r;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // columns: [{key:'tanggal', label:'Tanggal'}, ...]
  function toCSV(rows, columns) {
    var head = columns.map(function (c) { return csvCell(c.label); }).join(',');
    var body = rows.map(function (r) {
      return columns.map(function (c) { return csvCell(r[c.key]); }).join(',');
    });
    return '\uFEFF' + [head].concat(body).join('\r\n');          // BOM agar Excel membaca UTF-8
  }

  function escHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // File .xls berbasis tabel HTML (terbuka langsung di Excel/LibreOffice, tanpa library tambahan)
  function toExcelHTML(rows, columns, title) {
    var th = columns.map(function (c) { return '<th>' + escHtml(c.label) + '</th>'; }).join('');
    var tr = rows.map(function (r) {
      return '<tr>' + columns.map(function (c) { return '<td>' + escHtml(r[c.key]) + '</td>'; }).join('') + '</tr>';
    }).join('');
    return '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8">' +
      '<title>' + escHtml(title || 'Laporan') + '</title></head><body><table border="1"><thead><tr>' +
      th + '</tr></thead><tbody>' + tr + '</tbody></table></body></html>';
  }

  function downloadFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  /* =========================================================================
   * PUBLIC API
   * ======================================================================= */
  global.NadaAPI = {
    client: sb,
    config: CFG,
    isDemoUI: CFG.DEMO_MODE !== false,
    NadaError: NadaError,

    // sesi
    getSession: getSession,
    isLoggedIn: function (role) { return !!getSession(role); },
    logout: logout,

    // publik
    getPublicConfig: getPublicConfig,
    listStaff: listStaff,
    photoUrl: photoUrl,

    // login
    staffLogin: staffLogin,
    adminLogin: adminLogin,
    demoLogin: demoLogin,
    changeStaffPassword: changeStaffPassword,

    // staff
    staffMe: staffMe,
    submitAttendance: submitAttendance,
    queue: queue,

    // admin
    admin: admin,

    // util
    util: {
      haversine: haversine,
      nearestBranch: nearestBranch,
      simulateLocationAt: simulateLocationAt,
      toCSV: toCSV,
      toExcelHTML: toExcelHTML,
      downloadFile: downloadFile,
      buildPhotoPath: buildPhotoPath,
      wibParts: wibParts,
    },
  };
})(window);
