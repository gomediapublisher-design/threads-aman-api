# Panduan: Aplikasi Meta + Token + App Review (jalur resmi)

Panduan ini untuk Qnoy — langkah-langkah yang hanya bisa dilakukan dari
akun Meta/Facebook milikmu, karena butuh login. Backend (`server.js`)
sudah siap; langkah di bawah ini yang menghidupkannya.

## Gambaran 4 langkah

1. Buat aplikasi Meta + aktifkan produk Threads API.
2. Beri izin akun Threads (@kingofknockup) ke aplikasi itu, lalu ambil
   token jangka panjang (60 hari).
3. Pasang token itu di Render sebagai `THREADS_ACCESS_TOKEN`.
4. Ajukan App Review untuk izin `threads_profile_discovery` — baru setelah
   disetujui, pengecekan berlaku untuk semua akun publik (sebelumnya hanya
   akun resmi Meta seperti @threads yang bisa dicek).

## Langkah 1 — Buat aplikasi Meta

1. Buka https://developers.facebook.com dan login dengan akun Facebook kamu.
2. **My Apps → Create App.** (Tampilan Meta bisa berubah; cari tombol
   “Create App” / “Buat Aplikasi”.)
3. Pilih jenis aplikasi yang sesuai — untuk alat publik seperti ini,
   umumnya tipe **Business**. Perhatian: aplikasi Business yang memakai
   Threads API kabarnya harus menjadi **Tech Provider**, dan perubahan itu
   tidak bisa dibatalkan. Kalau ragu di titik ini, berhenti dan kabari
   Cooper sebelum lanjut — jangan asal klik.
4. Setelah aplikasi jadi, buka **Add Product / Tambah Produk** dan tambahkan
   **Threads API**.
5. Catat **App ID** dan **App Secret** (di Settings → Basic). App Secret
   itu rahasia — jangan pernah ditempel di web atau dibagikan.

## Langkah 2 — Izin akun Threads + token jangka panjang

1. Di pengaturan Threads API aplikasi, sambungkan akun Threads
   **@kingofknockup** dan beri scope:
   - `threads_basic` (wajib untuk semua endpoint)
   - `threads_profile_discovery` (untuk `profile_lookup` dan `profile_posts`)
2. Ambil token pengguna. Cara paling praktis untuk v1: **Graph API
   Explorer** (https://developers.facebook.com/tools/explorer) — pilih
   aplikasi yang baru dibuat, tambahkan kedua permission di atas, lalu
   **Generate Access Token**.
3. Token itu berumur pendek (1 jam). Tukarkan ke **token jangka panjang
   (60 hari)** dengan perintah ini (ganti APP_SECRET dan token pendekmu):
   `curl "https://graph.threads.com/access_token?grant_type=th_exchange_token&client_secret=APP_SECRET&access_token=TOKEN_PENDEK"`
   Jawabannya berisi `access_token` baru dan `expires_in` 5184000 (60 hari).
4. Untuk memperpanjang token jangka panjang sebelum habis (token harus
   berusia minimal 24 jam dan belum kedaluwarsa):
   `curl "https://graph.threads.com/refresh_access_token?grant_type=th_refresh_token&access_token=TOKEN_PANJANG"`
   Token baru berlaku 60 hari lagi. Catatan: persetujuan pengguna berlaku
   90 hari dan hanya diperpanjang bila profil Threads (@kingofknockup)
   publik; kalau persetujuan habis, ulangi langkah 2 dari awal.
5. Simpan token jangka panjang itu baik-baik. Ia berlaku 60 hari; catat
   tanggal kedaluwarsanya dan perbarui sebelum habis.

## Langkah 3 — Pasang token di Render

1. Di dashboard Render, buka service `threads-aman-api` → **Environment**.
2. Isi `THREADS_ACCESS_TOKEN` dengan token jangka panjang tadi → **Save**.
   Render akan restart otomatis.
3. Buka `https://threads-aman-api.onrender.com/health` — pastikan
   `token_configured` bernilai `true`.

## Langkah 4 — App Review untuk `threads_profile_discovery`

Tanpa persetujuan ini, `profile_lookup`/`profile_posts` hanya bisa membaca
akun resmi Meta (@meta, @threads, @instagram, @facebook). Jadi langkah ini
yang membuka pengecekan untuk semua akun publik.

1. Di dashboard aplikasi → **App Review → Permissions and Features** →
   minta `threads_profile_discovery`.
2. Siapkan yang biasanya diminta Meta:
   - **Verifikasi Bisnis (Business Verification)** — wajib untuk semua
     aplikasi yang meminta Advanced Access. Siapkan dokumen usaha
     Go Creative; tanpa ini pengajuan tidak bisa lanjut.
   - **Akses standar hanya mencakup sampai 5 pengguna Threads** (termasuk
     app testers) — jadi sebelum disetujui, pengecekan memang terbatas.
   - **Penjelasan penggunaan:** alat pencegahan penipuan untuk pengguna
     Threads di Indonesia; membaca profil dan postingan PUBLIK saja untuk
     menilai risiko (penjualan online, jasa online, dana pinjaman, alasan
     BU); tidak ada data pribadi, tidak ada lokasi, tidak ada aksi tulis
     apa pun ke Threads.
   - **Video demo (screencast) — wajib menunjukkan 3 hal:** (1) seluruh
     proses login OAuth Threads, (2) alur penautan akun Threads dan izin
     yang diminta, (3) mencari profil Threads publik dan/atau postingan
     publiknya. Dalam mode standar, contohkan dengan @threads (akun yang
     memang bisa dicek sebelum persetujuan).
   - **URL kebijakan privasi:** sediakan satu halaman privasi sederhana
     (bisa ditambahkan di situs Netlify; minta Cooper buatkan bila belum
     ada).
   - **Alasan bisnis:** untuk kebaikan bersama — alat gratis pencegahan
     penipuan, bukan untuk pengawasan atau pengumpulan data massal.
   - Setelah disetujui ada **Data Use Checkup tahunan** dari Meta.
3. Kirim dan tunggu. Proses ini bisa makan waktu **berhari-hari sampai
   berminggu-minggu**, dan Meta bisa menolak atau meminta perbaikan.
   Kalau ditolak, baca alasannya, perbaiki, dan ajukan lagi — jangan
   mengajukan ulang tanpa perubahan.

## Setelah disetujui

- Pengecekan berlaku untuk semua profil publik dengan **100 pengikut ke
  atas**, maks **1.000 lookup / 24 jam** per token.
- Akun di bawah 100 pengikut tetap tidak bisa dicek (batas Meta) — situs
  harus menjelaskan ini dengan jujur saat username tidak ditemukan.
- Langkah berikutnya: sambungkan situs Netlify ke API Render (ganti
  pengecekan sampel dengan panggilan `POST /api/check`), lalu uji dengan
  beberapa username nyata.

## Yang TIDAK boleh dilakukan

- Jangan pernah menempel token di kode web, di GitHub publik, atau di chat
  publik. Token hanya di Environment Variable Render.
- Jangan memakai token untuk membaca data privat atau melakukan aksi tulis
  (posting, membalas) — alat ini baca publik saja.
- Jangan mengajukan App Review sebelum situs + API benar-benar jalan
  (Meta meminta aplikasi yang sudah berfungsi).
