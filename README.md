# Threads Aman API — backend publik (jalur resmi Meta)

API kecil tanpa dependensi (Node.js 18+, hanya modul bawaan) yang menjadi
jembatan antara situs statis Threads Aman di Netlify dan API resmi Meta
(Threads API). Token Threads hanya hidup di server — tidak pernah dikirim
ke browser.

## Cara kerja

```
Pengunjung (Netlify) → POST /api/check {username} → server ini
  → GET graph.threads.com/profile_lookup  (threads_profile_discovery)
  → GET graph.threads.com/profile_posts   (threads_profile_discovery)
  → analisis risiko berbasis aturan → JSON ke pengunjung
```

## Endpoint

- `GET /health` — status server, pemakaian kuota harian, ukuran cache.
- `POST /api/check` — body `{ "username": "nama_akun" }` (boleh pakai `@`).
  Jawaban: `{ ok, status, username, profile, posts, analysis, hint? }`
  - `status: "done"` — profil + postingan terbaca, `analysis` berisi skor
    0–100, verdict rendah/sedang/tinggi, kategori, tanda bahaya, tanda
    positif, dan saran.
  - `status: "not_found"` — akun tidak ditemukan, **atau pengikutnya di
    bawah 100** (batas API resmi Meta; akun kecil/baru tidak bisa dicek
    lewat jalur ini).
  - `status: "private"` — akun privat; postingannya tidak bisa dibaca.
  - `status: "failed"` — gangguan teknis / token bermasalah / batas
    harian tercapai, dengan pesan berbahasa Indonesia.

## Variabel lingkungan

| Nama | Wajib | Keterangan |
| --- | --- | --- |
| `THREADS_ACCESS_TOKEN` | ya | Token pengguna jangka panjang akun Threads yang memberi izin (mis. @kingofknockup), dengan scope `threads_basic` + `threads_profile_discovery`. Tanpa ini, `/api/check` menjawab 503. |
| `DAILY_BUDGET` | tidak | Batas cek/hari di server (default 900, di bawah batas Meta 1.000). |
| `ALLOWED_ORIGINS` | tidak | CORS; default `*`. Setelah situs Netlify jadi, kunci ke domain itu, mis. `https://threads-aman.netlify.app`. |
| `THREADS_API_BASE` | tidak | Basis API Meta; default `https://graph.threads.com/v1.0` (terverifikasi dari dokumen resmi Meta, 7 Des 2026; halaman lama masih memakai graph.threads.net). |

## Deploy ke Render (paket gratis)

1. Push folder ini ke repositori GitHub baru (mis. `threads-aman-api`).
2. Di [dashboard Render](https://dashboard.render.com) → **New + → Web Service**
   → pilih repositori itu. Render membaca `render.yaml` otomatis.
3. Isi **Environment Variable** `THREADS_ACCESS_TOKEN` dengan token jangka
   panjang (cara mendapatkannya: lihat `PANDUAN-META-APP.md`).
4. Deploy. Alamatnya jadi seperti `https://threads-aman-api.onrender.com`.
5. Cek `GET /health` — `token_configured` harus `true`.

Catatan paket gratis Render: layanan tidur setelah 15 menit tanpa trafik
dan butuh sekitar 1 menit untuk bangun. Cek pertama setelah lama sepi akan
terasa lambat — itu normal. Kalau nanti ramai, naik ke paket Starter
$7/bulan supaya selalu menyala.

## Batas dan kejujuran

- **Hanya profil publik dengan 100 pengikut ke atas** yang bisa dicek
  (aturan Meta). Akun penipu baru yang pengikutnya masih sedikit tidak
  terjangkau jalur ini — itu kelemahan nyata jalur resmi.
- **Maks 1.000 permintaan / 24 jam bergulir** per token (aturan Meta),
  dan setiap permintaan yang dikirim dihitung — termasuk yang gagal. Server
  membatasi diri di 900/hari dan membatasi 10 cek/jam per alamat IP, plus
  cache 24 jam per username supaya username yang sama tidak dihitung dua kali.
- **Angka engagement per postingan tersedia** (`like_count`, `reply_count`,
  `repost_count`, `quote_count`, `views_count` di `profile_posts`) dan
  dipakai sebagai sinyal interaksi nyata dalam analisis.
- **Analisis v1 berbasis aturan**, bukan AI seperti versi Live di Muse.
  Deterministik dan gratis, tetapi tidak senuansa penilaian LLM.
- **Cache dan hitungan harian tersimpan di memori.** Saat layanan gratis
  tidur/bangun lagi, keduanya reset. Bila nanti butuh yang menetap, tambah
  database kecil.
- **Token berlaku 60 hari** (token jangka panjang Threads). Penukaran token
  jangka pendek → jangka panjang:
  `GET graph.threads.com/access_token?grant_type=th_exchange_token`.
  Perpanjangan:
  `GET graph.threads.com/refresh_access_token?grant_type=th_refresh_token`
  (syarat: token berusia minimal 24 jam dan belum kedaluwarsa; persetujuan
  pengguna berlaku 90 hari dan hanya diperpanjang bila profil Threads publik).
  Perbarui manual lewat perintah di `PANDUAN-META-APP.md` sebelum token habis.

## Menjalankan lokal

```sh
THREADS_ACCESS_TOKEN=xxx node server.js
# lalu: curl -X POST localhost:3000/api/check -H 'Content-Type: application/json' -d '{"username":"threads"}'
```

Tanpa token, server tetap jalan tetapi `/api/check` menjawab 503.
