// Threads Aman — backend publik (jalur resmi Meta / Threads API).
//
// Arsitektur: situs statis di Netlify memanggil API kecil ini (Render, paket
// gratis). API ini yang memegang token Threads — token TIDAK PERNAH dikirim
// ke browser. Hanya data publik yang dibaca: profil + postingan publik.
// Tidak ada data pribadi, tidak ada lokasi.
//
// Endpoint resmi Meta yang dipakai (terverifikasi dari dokumen resmi Meta,
// 7 Des 2026 — host graph.threads.com, bukan graph.threads.net; halaman
// "Get started" lama masih memakai .net, tetapi semua contoh Discovery dan
// token terbaru memakai .com):
//   GET {API_BASE}/profile_lookup?username=...   (perlu threads_profile_discovery)
//   GET {API_BASE}/profile_posts?username=...    (perlu threads_profile_discovery)
// Batas resmi Meta: maks 1.000 permintaan / 24 jam bergulir per pengguna
// (token) — setiap permintaan yang dikirim dihitung, termasuk yang gagal —
// dan hanya profil publik dengan 100 pengikut ke atas yang bisa dicek.
// profile_posts menyertakan like_count, reply_count, repost_count,
// quote_count, dan views_count per postingan (koreksi atas dugaan awal
// bahwa angka engagement tidak tersedia).
//
// Token: token jangka pendek (1 jam) ditukar ke jangka panjang (60 hari)
// lewat GET {API_BASE}/access_token?grant_type=th_exchange_token, dan
// diperbarui lewat GET {API_BASE}/refresh_access_token?grant_type=th_refresh_token
// (syarat: token berusia minimal 24 jam dan belum kedaluwarsa; persetujuan
// pengguna berlaku 90 hari dan hanya diperpanjang bila profil publik).

import http from "node:http";

const PORT = Number(process.env.PORT || 3000);
const TOKEN = process.env.THREADS_ACCESS_TOKEN || "";
const API_BASE =
  process.env.THREADS_API_BASE || "https://graph.threads.com/v1.0";
const DAILY_BUDGET = Number(process.env.DAILY_BUDGET || 900); // di bawah batas 1.000/hari
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 jam
const CACHE_MAX = 500;
const IP_LIMIT_PER_HOUR = 10;
const UPSTREAM_TIMEOUT_MS = 15000;

// Field yang diminta ke API resmi (nama persis dari dokumen resmi Meta).
const PROFILE_FIELDS = [
  "username",
  "name",
  "threads_profile_picture_url",
  "threads_biography",
  "threads_join_date",
  "threads_followers_count",
  "threads_following_count",
  "threads_posts_count",
  "threads_reposts_count",
  "is_verified",
  "is_public_profile",
  "has_active_private_profile",
].join(",");
const POST_FIELDS = [
  "id",
  "text",
  "timestamp",
  "permalink",
  "media_type",
  "username",
  "like_count",
  "reply_count",
  "repost_count",
  "quote_count",
  "views_count",
].join(",");

// ---------------------------------------------------------------------------
// Penyimpanan sementara (in-memory). Catatan jujur: paket gratis Render tidur
// setelah 15 menit tanpa trafik, dan saat bangun memori ini kosong lagi —
// cache dan hitungan harian ikut reset. Untuk v1 ini bisa diterima; kalau
// nanti butuh yang menetap, pakai database kecil (mis. Render Key Value
// gratis / Upstash Redis).
// ---------------------------------------------------------------------------
const cache = new Map(); // username -> { data, expiresAt }
const ipHits = new Map(); // ip -> { count, windowStart }
let dailyUsed = 0;
let dailyDate = new Date().toISOString().slice(0, 10);

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function checkDailyBudget() {
  const today = todayStr();
  if (today !== dailyDate) {
    dailyDate = today;
    dailyUsed = 0;
  }
  return dailyUsed < DAILY_BUDGET;
}

function checkIpLimit(ip) {
  const now = Date.now();
  const rec = ipHits.get(ip);
  if (!rec || now - rec.windowStart > 60 * 60 * 1000) {
    ipHits.set(ip, { count: 1, windowStart: now });
    return true;
  }
  if (rec.count >= IP_LIMIT_PER_HOUR) return false;
  rec.count += 1;
  return true;
}

function getCached(username) {
  const hit = cache.get(username);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(username);
    return null;
  }
  return hit.data;
}

function setCached(username, data) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(username, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function normalizeUsername(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(cleaned)) return null;
  return cleaned;
}

// ---------------------------------------------------------------------------
// Analisis risiko berbasis aturan (Bahasa Indonesia).
// Skor 0-100; 0-30 rendah, 31-65 sedang, 66-100 tinggi (sama seperti Live).
// Setiap sinyal hanya dari data publik yang benar-benar diterima.
// ---------------------------------------------------------------------------
const SIGNALS = [
  // Dana pinjaman (dapin)
  { re: /dana\s*cepat/i, cat: "dapin", pts: 22, label: "Menyebut “dana cepat”" },
  { re: /pinjol|pinjaman\s*online/i, cat: "dapin", pts: 20, label: "Menyebut pinjaman online" },
  { re: /tanpa\s*(jaminan|agunan|slip\s*gaji|bi\s*checking|riwayat\s*kredit)/i, cat: "dapin", pts: 16, label: "Menawarkan pinjaman tanpa jaminan/syarat" },
  { re: /ktp\s*saja|cukup\s*ktp/i, cat: "dapin", pts: 14, label: "Pinjaman cukup dengan KTP saja" },
  { re: /cair\s*(dalam|dlm)?\s*\d*\s*(menit|jam)|langsung\s*cair/i, cat: "dapin", pts: 14, label: "Menjanjikan pencairan sangat cepat" },
  { re: /bunga\s*(0|nol|rendah|kecil)/i, cat: "dapin", pts: 10, label: "Menjanjikan bunga 0/rendah" },
  { re: /limit\s*(besar|tinggi|hingga|sd)\s*Rp/i, cat: "dapin", pts: 8, label: "Menawarkan limit pinjaman besar" },
  // Penjualan dengan alasan BU
  { re: /\bBU\b|butuh\s*(uang|duit)/i, cat: "penjualan_bu", pts: 16, label: "Menyebut BU / butuh uang" },
  { re: /jual\s*cepat|jual\s*butuh/i, cat: "penjualan_bu", pts: 14, label: "Menekankan jual cepat karena butuh" },
  { re: /nego\s*sampai\s*jadi|nego\s*keras/i, cat: "penjualan_bu", pts: 8, label: "Harga sangat bisa dinego" },
  // Penjualan online
  { re: /ready\s*stock|restock/i, cat: "penjualan_online", pts: 8, label: "Menyebut stok barang dagangan", flag: false },
  { re: /order\s*(via|lewat|di)|open\s*order/i, cat: "penjualan_online", pts: 8, label: "Membuka pemesanan", flag: false },
  { re: /\bPO\b|pre[\s-]?order/i, cat: "penjualan_online", pts: 6, label: "Menyebut sistem pre-order", flag: false },
  { re: /diskon|promo|sale\b/i, cat: "penjualan_online", pts: 5, label: "Menawarkan diskon/promo", flag: false },
  { re: /pengiriman|ongkir|COD/i, cat: "penjualan_online", pts: 5, label: "Menyebut pengiriman/COD", flag: false },
  // Jasa online
  { re: /jasa\s*(follow|like|desain|edit|top\s*up|joki)/i, cat: "jasa_online", pts: 12, label: "Menawarkan jasa online" },
  { re: /followers?\s*(murah|instan|cepat)|tambah\s*follower/i, cat: "jasa_online", pts: 12, label: "Menjual followers/like" },
  { re: /joki\s*(tugas|game|skripsi)/i, cat: "jasa_online", pts: 10, label: "Menawarkan jasa joki" },
  // Pola pembayaran berisiko (lintas kategori)
  { re: /transfer\s*dulu|tf\s*dulu|bayar\s*dulu|dp\s*dulu/i, cat: null, pts: 18, label: "Meminta transfer/DP di awal" },
  { re: /full\s*payment\s*di\s*awal|bayar\s*lunas\s*di\s*awal/i, cat: null, pts: 14, label: "Meminta pelunasan di awal" },
  { re: /tanpa\s*rekber|no\s*rekber/i, cat: null, pts: 14, label: "Menolak rekening bersama" },
  { re: /hari\s*ini\s*saja|slot\s*terbatas|terakhir\s*hari\s*ini|buruan/i, cat: null, pts: 8, label: "Tekanan waktu berlebihan (terburu-buru)" },
  { re: /harga\s*(miring|dibawah\s*pasar|jauh\s*lebih\s*murah)|murah\s*banget/i, cat: null, pts: 8, label: "Harga jauh di bawah pasaran" },
  { re: /amanah\s*(100%|banget|terpercaya)|dijamin\s*amanah/i, cat: null, pts: 6, label: "Terlalu menekankan kata “amanah”" },
];

const CATEGORY_LABELS = {
  penjualan_online: "Penjualan online",
  jasa_online: "Jasa online",
  dapin: "Dana pinjaman (dapin)",
  penjualan_bu: "Penjualan dengan alasan BU",
  tidak_terdeteksi: "Tidak terdeteksi pola jualan/jasa/pinjaman",
};

function analyzeRisk(profile, posts) {
  const haystack = [
    profile.biography || "",
    profile.name || "",
    ...posts.map((p) => p.text || ""),
  ].join("\n");

  const found = [];
  const catPoints = {};
  let score = 0;
  for (const s of SIGNALS) {
    if (s.re.test(haystack)) {
      if (s.flag !== false) found.push(s.label);
      score += s.pts;
      if (s.cat) catPoints[s.cat] = (catPoints[s.cat] || 0) + s.pts;
    }
  }

  const positive = [];
  if (profile.is_verified) {
    positive.push("Akun terverifikasi oleh Threads.");
    score -= 8;
  }
  const followers = profile.follower_count ?? 0;
  if (followers >= 10000) {
    positive.push(`Pengikut cukup banyak (${followers.toLocaleString("id-ID")}), bukan akun baru.`);
    score -= 6;
  } else if (followers > 0 && followers < 100) {
    // Catatan: API resmi sebenarnya tidak mengembalikan profil di bawah 100
    // pengikut; cabang ini hanya berjaga-jaga bila Meta mengubah batasnya.
    found.push("Pengikut masih sangat sedikit (di bawah 100) — akun baru/kecil.");
    score += 10;
  }
  const postCount = profile.post_count ?? posts.length;
  if (postCount >= 50) {
    positive.push(`Riwayat postingan cukup panjang (${postCount} postingan).`);
    score -= 4;
  } else if (postCount > 0 && postCount < 5) {
    found.push("Postingan sangat sedikit — sulit menilai rekam jejaknya.");
    score += 8;
  }
  const following = profile.following_count ?? 0;
  if (followers > 0 && following > followers * 5) {
    found.push("Mengikuti jauh lebih banyak akun daripada pengikutnya (pola kejar pengikut).");
    score += 6;
  }
  if (posts.length > 0) {
    const texts = posts.map((p) => (p.text || "").trim()).filter(Boolean);
    const unique = new Set(texts.map((t) => t.slice(0, 80)));
    if (texts.length >= 5 && unique.size <= Math.ceil(texts.length / 3)) {
      found.push("Postingan yang sama diulang-ulang (pola promosi massal).");
      score += 10;
    }
  }
  // Sinyal interaksi nyata (angka like/balasan tersedia di profile_posts).
  const withEngagement = posts.filter(
    (p) => (p.like_count ?? 0) + (p.reply_count ?? 0) + (p.repost_count ?? 0) > 0,
  ).length;
  if (posts.length >= 5 && withEngagement === 0) {
    found.push("Tidak ada interaksi (suka/balasan) sama sekali pada 5+ postingan terakhir.");
    score += 4;
  } else if (posts.length >= 5 && withEngagement >= Math.ceil(posts.length / 2)) {
    positive.push("Postingannya mendapat interaksi nyata (suka/balasan).");
    score -= 4;
  }

  score = Math.max(0, Math.min(100, score));
  const verdict = score <= 30 ? "rendah" : score <= 65 ? "sedang" : "tinggi";

  let category = "tidak_terdeteksi";
  let best = 0;
  for (const [c, pts] of Object.entries(catPoints)) {
    if (pts > best) {
      best = pts;
      category = c;
    }
  }
  if (category === "tidak_terdeteksi") {
    positive.push("Tidak ditemukan pola jualan, jasa, atau pinjaman pada postingan publiknya.");
  }

  const displayName = profile.name || `@${profile.username}`;
  let summary;
  if (verdict === "tinggi") {
    summary = `${displayName} menunjukkan beberapa pola yang umum pada modus ${CATEGORY_LABELS[category].toLowerCase()} — misalnya ${found.slice(0, 2).join("; ").toLowerCase()}. Ini bukan vonis bahwa akun ini penipu, tetapi risikonya tinggi: jangan transfer sebelum barang/jasa jelas, dan gunakan rekening bersama bila tetap ingin bertransaksi.`;
  } else if (verdict === "sedang") {
    summary = `${displayName} menunjukkan sebagian sinyal yang perlu diwaspadai (${found.slice(0, 2).join("; ").toLowerCase()}). Tetap berhati-hati: periksa jejak postingan lamanya, jangan terburu-buru, dan utamakan transaksi yang bisa diverifikasi.`;
  } else {
    summary = `${displayName} tidak menunjukkan pola penipuan yang jelas pada data publiknya. ${positive[0] || ""} Tetap terapkan kehati-hatian dasar sebelum bertransaksi dengan siapa pun.`;
  }

  const advice = [
    "Jangan transfer sebelum barang/jasa diterima atau terverifikasi — gunakan rekening bersama (rekber) bila tersedia.",
    "Simpan tangkapan layar profil, postingan, dan isi chat sebagai bukti bila terjadi masalah.",
    "Waspadai harga jauh di bawah pasaran dan desakan “transfer sekarang, hari ini saja”.",
    "Cek konsistensi akun: postingan lama, interaksi nyata, dan identitas yang jelas.",
  ];
  if (verdict === "tinggi") {
    advice.unshift("Skor risiko tinggi: disarankan tidak melanjutkan transaksi dengan akun ini.");
  }

  return {
    risk_score: score,
    verdict,
    category,
    category_label: CATEGORY_LABELS[category],
    summary,
    red_flags: found.slice(0, 10),
    positive_signals: positive.slice(0, 10),
    advice: advice.slice(0, 10),
  };
}

// ---------------------------------------------------------------------------
// Pemanggilan API resmi Meta.
// ---------------------------------------------------------------------------
async function fetchJson(url, label) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    // Dokumen resmi memakai access_token sebagai parameter query.
    const sep = url.includes("?") ? "&" : "?";
    const res = await fetch(`${url}${sep}access_token=${encodeURIComponent(TOKEN)}`, {
      signal: ctrl.signal,
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, raw: text };
  } catch (err) {
    return { status: 0, body: null, raw: "", error: err?.name === "AbortError" ? "timeout" : String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

function unwrap(body) {
  if (!body || typeof body !== "object") return null;
  if (body.data && typeof body.data === "object") return body.data;
  return body;
}

function upstreamErrorKind(res) {
  const err = res.body?.error;
  const code = err?.code;
  const message = String(err?.message || res.raw || "");
  if (res.status === 429) return "rate_limited";
  if (res.status === 401 || res.status === 403) return "token";
  if (code === 100 || /not found|tidak ditemukan|no .* user|invalid.*username/i.test(message)) return "not_found";
  return "failed";
}

async function checkUsername(username) {
  const profileUrl =
    `${API_BASE}/profile_lookup?username=${encodeURIComponent(username)}` +
    `&fields=${encodeURIComponent(PROFILE_FIELDS)}`;
  const profileRes = await fetchJson(profileUrl, "profile_lookup");
  if (profileRes.status !== 200) {
    const kind = upstreamErrorKind(profileRes);
    if (kind === "not_found") {
      return {
        status: "not_found",
        username,
        hint: "Akun tidak ditemukan, atau pengikutnya di bawah 100 (batas API resmi Meta — akun kecil/bari tidak bisa dicek lewat jalur ini).",
      };
    }
    if (kind === "rate_limited") {
      return { status: "failed", username, error_message: "Batas cek harian Meta tercapai. Coba lagi besok." };
    }
    if (kind === "token") {
      return { status: "failed", username, error_message: "Token Threads di server bermasalah. Pemilik perlu memperbarui token." };
    }
    return { status: "failed", username, error_message: "Gagal mengambil data dari Threads. Coba lagi sebentar lagi." };
  }

  const profileRaw = unwrap(profileRes.body);
  if (!profileRaw || !profileRaw.username) {
    return {
      status: "not_found",
      username,
      hint: "Akun tidak ditemukan, atau pengikutnya di bawah 100 (batas API resmi Meta).",
    };
  }

  const profile = {
    username: profileRaw.username,
    name: profileRaw.name ?? null,
    bio: profileRaw.threads_biography ?? null,
    follower_count: typeof profileRaw.threads_followers_count === "number" ? profileRaw.threads_followers_count : null,
    following_count: typeof profileRaw.threads_following_count === "number" ? profileRaw.threads_following_count : null,
    post_count: typeof profileRaw.threads_posts_count === "number" ? profileRaw.threads_posts_count : null,
    is_verified: profileRaw.is_verified ?? null,
    is_private: profileRaw.is_public_profile === false || profileRaw.has_active_private_profile === true,
    profile_url: `https://www.threads.net/@${profileRaw.username}`,
    picture_url: profileRaw.threads_profile_picture_url ?? null,
    join_date: profileRaw.threads_join_date ?? null,
  };

  if (profile.is_private) {
    return {
      status: "private",
      username,
      profile,
      posts: [],
      analysis: null,
      hint: "Akun ini privat — postingannya tidak bisa dibaca lewat API resmi.",
    };
  }

  const postsUrl =
    `${API_BASE}/profile_posts?username=${encodeURIComponent(username)}` +
    `&fields=${encodeURIComponent(POST_FIELDS)}&limit=20`;
  const postsRes = await fetchJson(postsUrl, "profile_posts");
  let posts = [];
  if (postsRes.status === 200) {
    const data = unwrap(postsRes.body);
    const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
    posts = list.slice(0, 20).map((p) => ({
      text: p.text ?? null,
      created_at: p.timestamp ?? null,
      like_count: typeof p.like_count === "number" ? p.like_count : null,
      reply_count: typeof p.reply_count === "number" ? p.reply_count : null,
      repost_count: typeof p.repost_count === "number" ? p.repost_count : null,
      quote_count: typeof p.quote_count === "number" ? p.quote_count : null,
      views_count: typeof p.views_count === "number" ? p.views_count : null,
      url: p.permalink ?? null,
    }));
  }
  if (profile.post_count == null) profile.post_count = posts.length;

  const analysis = analyzeRisk(profile, posts);
  return { status: "done", username, profile, posts, analysis };
}

// ---------------------------------------------------------------------------
// HTTP server (tanpa dependensi).
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGINS || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 10000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  if (req.method === "OPTIONS") {
    sendJson(res, 204, {});
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "threads-aman-api",
      token_configured: Boolean(TOKEN),
      daily_used: dailyUsed,
      daily_budget: DAILY_BUDGET,
      cache_size: cache.size,
      uptime_seconds: Math.floor(process.uptime()),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/check") {
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").toString().split(",")[0].trim();
    if (!checkIpLimit(ip)) {
      sendJson(res, 429, { ok: false, error: "Terlalu banyak pengecekan dari alamat ini. Coba lagi satu jam lagi." });
      return;
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      sendJson(res, 400, { ok: false, error: "Body permintaan tidak valid (harus JSON)." });
      return;
    }
    const username = normalizeUsername(body?.username);
    if (!username) {
      sendJson(res, 400, { ok: false, error: "Username tidak valid. Gunakan huruf, angka, titik, atau garis bawah (maksimal 30 karakter)." });
      return;
    }
    if (!TOKEN) {
      sendJson(res, 503, { ok: false, error: "Server belum dikonfigurasi (token Threads belum dipasang)." });
      return;
    }
    const cached = getCached(username);
    if (cached) {
      sendJson(res, 200, { ok: true, cached: true, ...cached });
      return;
    }
    if (!checkDailyBudget()) {
      sendJson(res, 429, { ok: false, error: "Batas cek harian (900) tercapai. Coba lagi besok." });
      return;
    }
    dailyUsed += 1;
    const result = await checkUsername(username);
    if (result.status === "done" || result.status === "private" || result.status === "not_found") {
      setCached(username, result);
    }
    // Gagal teknis tetap dihitung: Meta menghitung setiap permintaan yang
    // dikirim terhadap batas 1.000/hari, termasuk yang gagal.
    sendJson(res, 200, { ok: true, cached: false, ...result });
    return;
  }

  sendJson(res, 404, { ok: false, error: "Tidak ditemukan." });
});

server.listen(PORT, () => {
  console.log(`threads-aman-api listening on :${PORT} (token ${TOKEN ? "configured" : "MISSING"})`);
});

// Diekspor hanya untuk pengujian unit (node --test / skrip uji).
export { analyzeRisk, normalizeUsername };
