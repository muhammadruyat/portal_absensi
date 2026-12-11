/*
 * Konfigurasi Supabase. Isi 2 nilai di bawah, lalu commit.
 * Anon/public key AMAN ada di repo publik (data dilindungi RLS + RPC).
 * JANGAN pernah memasukkan service_role / secret key di sini.
 */
window.NADA_CONFIG = {
  SUPABASE_URL: 'https://uloqydsgqdyltsbsctfa.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_KEH1Bu28jIKKY3-AvSC-qg_xV6Yk6ZC',
  DEMO_MODE: true,
  APP_NAME: 'Nadasaurus Attendance',
  COMPANY_NAME: 'Nadasaurus Retail',
};
