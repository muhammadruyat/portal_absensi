# Nadasaurus Attendance

Portal absensi staff multi-cabang untuk **Nadasaurus Retail** (data demo fiktif).
Selfie + GPS, deteksi keterlambatan per shift, dan dashboard admin. Tanpa server sendiri:
frontend statis di **Cloudflare Pages**, backend, database, dan storage di **Supabase**.

Live demo: https://absensi.nadasaurus.my.id

## Fitur
- Absen Open/Close dengan selfie, koordinat GPS, alamat, dan validasi radius cabang
- Shift Pagi/Siang dengan status Tepat Waktu / Terlambat (jam bisa diatur)
- Antrean offline (IndexedDB): absen tersimpan lalu terkirim saat online
- Dashboard admin: statistik, tren harian, ringkasan per cabang/staff, ekspor CSV/Excel
- Mode demo: login 1 klik, simulasi GPS untuk laptop/PC, data bawaan dilindungi

## Arsitektur
```
Browser (HTML/JS statis) ──supabase-js──► Supabase
                                          ├─ PostgreSQL + RLS + fungsi RPC (SECURITY DEFINER)
                                          └─ Storage bucket "selfies"
```
Frontend hanya memakai **anon key**. Tabel sensitif (log, hash, sesi) tidak bisa diakses langsung;
semua operasi lewat RPC yang memvalidasi token sesi. Mode demo diberlakukan di server.

## Menjalankan
1. Buat project di [supabase.com](https://supabase.com), buka **SQL Editor**, jalankan `supabase_schema.sql`.
2. `cp js/supabase-config.example.js js/supabase-config.js`, isi `SUPABASE_URL` dan `SUPABASE_ANON_KEY`.
3. Sajikan folder ini secara statis: `npx serve .`
   (kamera dan GPS butuh HTTPS atau `localhost`).

## Deploy ke Cloudflare Pages
- Build command: `node scripts/build-config.js`
- Build output directory: `.`
- Environment variables: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `DEMO_MODE` (opsional, default `true`)
- Custom domain: `absensi.nadasaurus.my.id`

## Akun demo
| Peran | Cara masuk |
|---|---|
| Staff | tombol **Masuk sebagai Staff Demo** (atau `demo.staff` / `demo1234`) |
| Admin | tombol **Masuk sebagai Admin Demo** (atau PIN `123456`) |

## Untuk produksi
Di tabel `app_settings` set `demo_mode = 0`, `allow_multiple_per_day = 0`, `enforce_radius = 1`;
ganti PIN admin dan password semua akun; hapus data seed.

## Catatan privasi
Bucket `selfies` bersifat publik-baca agar foto tampil di dashboard. Di demo, gunakan foto dummy.
Hapus data pengunjung berkala dengan `select cleanup_demo_data(24);` atau jadwalkan via pg_cron.

## Struktur
```
index.html            portal + tombol demo
staff/index.html      halaman absensi staff
admin/admin.html      dashboard admin
css/app.css           gaya bersama
js/api.js             lapisan API Supabase (window.NadaAPI)
js/supabase-config.example.js
scripts/build-config.js
sw.js, manifest.webmanifest   PWA
_headers              header keamanan Cloudflare Pages
icons/                ikon PWA (salin dari proyek lama / ganti)
supabase_schema.sql   skema, RLS, storage, data demo
```

## Lisensi
MIT
