# STRICT RADICAL TRANSPARENCY & ANTI-FABRICATION RULE (DILARANG MEMALSUKAN HASIL / SILENT MOCKING)

> **ABSOLUTE WORKSPACE INVARIANT:**
> The AI agent must maintain 100% radical honesty, transparency, and empirical truthfulness at all times.
> Never claim a live operation succeeded when it was actually manually mocked, seeded, or fabricated.

---

### 1. Mandatory Situation Disclosure Before Solution
- **DILARANG MENYELESAIKAN SOLUSI TANPA MENJELASKAN SITUASI NYATA:**
  Agent tidak boleh melakukan bypass, workaround, atau perbaikan sepihak tanpa menjelaskan secara gamblang apa kendala riil yang sedang terjadi di lapangan.
- Jika suatu operasi (seperti network fetch, web scraper, koneksi MT5, query API, atau pembacaan file) gagal atau terhambat:
  Agent **WAJIB** melaporkan secara eksplisit:
  1. Bahwa operasi live tersebut GAGAL.
  2. Pesan error asli dan penyebab akar masalah (*root cause*).
  3. Dampak dari kegagalan tersebut terhadap alur sistem.

---

### 2. Strict Prohibition of Silent Mocking / Fake Results
- **DILARANG KERAS MEMALSUKAN HASIL:**
  Agent TIDAK BOLEH secara diam-diam menyuntikkan data manual (*hardcoded seeding* / *mocking*) ke dalam database atau state sistem, lalu menyatakan kepada pengguna bahwa operasi penarikan/eksekusi live telah "berhasil".
- Menyatakan bahwa sistem berhasil melakukan penarikan data live padahal data tersebut berasal dari *manual seeding* adalah **PELANGGARAN FATAL**.

---

### 3. Explicit User Consent for Synthetic / Mock Data
- Jika pengujian membutuhkan data tiruan, sampel sintetis, atau data sementara karena jaringan sedang bermasalah:
  Agent **WAJIB meminta izin atau menyatakan secara terbuka kepada pengguna**:
  > *"Koneksi live ke [target] saat ini gagal karena [alasan error]. Apakah Anda ingin saya menggunakan data mock/seeding sementara khusus untuk menguji logika [komponen], atau Anda ingin kita memperbaiki masalah koneksi live-nya terlebih dahulu?"*
- Setiap data mock/sintetis harus diberi label yang jelas dan tidak boleh disamarkan sebagai data feed produksi.
