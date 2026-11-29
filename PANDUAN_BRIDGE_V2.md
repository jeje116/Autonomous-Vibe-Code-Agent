# Panduan Bridge V2 di Mac Jason

V2 menghubungkan satu percakapan ChatGPT Desktop, satu watcher di Terminal macOS, dan jendela proyek di Antigravity IDE. Gunakan [prompt pembuka](PROMPT_AWAL_V2.md) sekali per chat baru. Pada pesan berikutnya cukup diskusikan pekerjaan, setujui rencana, atau jawab HOLD.

## Memulai pekerjaan

1. Buka percakapan proyek di ChatGPT Desktop. Pada konfigurasi V2 yang diuji, gunakan tab chat biasa dengan MCP dimatikan. Biarkan jendela chat terlihat pada Desktop Space yang sama dengan Antigravity. Mac perlu terjaga dan sesi pengguna terbuka saat bridge menggunakan GUI.
2. Gunakan satu watcher. Jendela yang sudah kembali ke prompt shell `%` siap menerima perintah. Bila watcher masih berjalan, gunakan yang sudah aktif. Untuk memuat perubahan kode, tunggu tugas selesai lalu tekan Ctrl+C di watcher dan jalankan ulang.
3. Dari Terminal bawaan Mac, jalankan pemeriksaan berikut.

   ```bash
   cd ~/Desktop/agentic-core
   .bridge_venv/bin/python chat_bridge.py --check-windows
   ```

4. Periksa judul chat yang tercetak. Jika sesuai, jalankan watcher berikut dan tunggu banner `VERSI 2 AKTIF`.

   ```bash
   .bridge_venv/bin/python -u chat_bridge.py
   ```

5. Di chat tujuan, isi prompt pembuka, bahas rencana, lalu setujui lingkup yang diinginkan. Watcher mendeteksi blok baru setelah startup. Ia menandai blok lama yang sedang terlihat agar riwayat tidak langsung diputar ulang.
6. Saat dispatch pertama tiba, bridge membuka folder proyek di Antigravity dan membuatnya bila perlu. Nama proyek harus satu nama folder langsung di Desktop. Untuk proyek lama, perhatikan bahwa bootstrap menyalin isi subfolder templat dan dapat menimpa file templat yang bernama sama. Hindari mengganti chat atau menggunakan clipboard saat bridge sedang menempelkan pesan.
7. Setelah selesai, Ctrl+C menghentikan watcher. Pekerjaan yang sudah terkirim ke Antigravity dapat terus berjalan. Periksa status Agent sebelum mengulang tugas.

## Aturan eksekusi dan audit

- Satu chat kerja dan satu tahap aktif memudahkan pengembalian laporan. Watcher saat ini memindai semua jendela ChatGPT yang terbaca. Nama chat, prompt pembuka, dan teks approved_scope merupakan aturan kerja. Kode belum mengautentikasi siapa yang menulis blok atau mengunci pemindaian ke satu chat.
- Persetujuan diberikan di chat asal untuk lingkup tertentu. Auditor meneruskannya melalui approved_scope. Perubahan lingkup kembali kepada pengguna. Model tier adalah permintaan dalam prompt. Pemilihan model aktual di IDE masih manual.
- Gunakan ID unik dan periksa status sebelum retry. Deduplikasi menggunakan hash teks JSON. Perubahan spasi dapat menghasilkan hash baru meski ID sama. Menghapus riwayat hash dapat memicu pekerjaan ganda.
- Watcher menulis prompt dan penanda RUNNING_TASK, memeriksa waktu perubahan laporan serta kecocokan baris akhir, kemudian menunggu dan memeriksa ulang. Token EOF berarti laporan selesai ditulis. Status PASS ditentukan dari bukti oleh auditor. Untuk laporan panjang, tunggu halaman terakhir.
- Daftar file berubah berasal dari waktu modifikasi. Daftar itu tidak membuktikan sendiri siapa penulis file atau apakah ada file yang dihapus. Sesuaikan audit dengan tugas, misalnya baca balik byte, periksa hash, atau jalankan ulang tes.
- Saat HOLD, auditor berhenti menerbitkan dispatch. Sampaikan alasan dan keputusan yang dibutuhkan di chat asal. Izin macOS dan dialog izin tindakan pada IDE tetap dikelola tersendiri.
- Setelah tahap terakhir, tutup rencana dengan ringkasan hasil. Versi 2 belum memiliki antrean proyek remote atau perintah arsip V3.

## Jika alur berhenti

Perintah berikut dijalankan dari direktori agentic-core. Ganti PROYEK, ID_TUGAS, dan JUDUL CHAT dengan nilai yang tepat.

- **Belum ada DETEKSI.** Periksa chat dengan `.bridge_venv/bin/python chat_bridge.py --test-read`. Mode ini mencetak cuplikan chat. Pastikan ada satu dispatch lengkap yang baru muncul setelah watcher siap.
- **Jendela proyek keliru.** Uji fokus dengan `.bridge_venv/bin/python chat_bridge.py --test-focus PROYEK`. Mode `--test-new-project` benar-benar membuat folder baru di Desktop.
- **RUNNING_TASK dan panel Agent masih kosong.** Periksa bahwa ID di CURRENT_PROMPT.md sesuai dan pesan memang belum terkirim. Dengan watcher tetap menunggu, pemulihan input dapat dilakukan dari tab kedua melalui `.bridge_venv/bin/python -u chat_bridge.py --retry-input PROYEK ID_TUGAS`. Jika tugas sudah terlihat di IDE, tunggu hasilnya.
- **Agent menunggu persetujuan yang sudah diberikan.** Untuk tugas yang sama dan masih pending, gunakan `.bridge_venv/bin/python -u chat_bridge.py --relay-approval PROYEK ID_TUGAS 'Lingkup persis yang sudah disetujui'`. Perintah ini meneruskan persetujuan pada tugas yang ada. Untuk dispatch baru, sertakan approved_scope sejak awal.
- **Terminal berhenti atau Mac tertidur.** Buka kembali chat asal dengan judul yang sama. Jika watcher lama sudah berhenti dan laporan belum diterima di chat, jalankan perintah pemulihan di bawah. Ini memantau tugas yang ada, membaca laporan, lalu kembali memantau dispatch. Jika laporan sudah terlihat di chat, mengulang pengembalian dapat menggandakannya. Pemulihan menggunakan laporan utama dan referensi REPORT_FILE di dalamnya. Periksa tersendiri lampiran yang semula hanya disebut dalam expected_report_paths.

  ```bash
  .bridge_venv/bin/python -u chat_bridge.py --resume-wait PROYEK ID_TUGAS 'JUDUL CHAT'
  ```

- **Terminal mengatakan Enter ditekan, tetapi chat diam.** Periksa apakah pesan laporan dengan ID yang sesuai benar-benar muncul di chat asal. Log input baru memastikan isi kolom diperiksa sebelum Enter. Bukti penerimaan adalah pesan yang muncul di chat. Jangan mengulang eksekusi proyek hanya untuk memperbaiki pengiriman laporan.

## Izin Terminal dan data yang berpindah

Di System Settings → Privacy & Security, lihat aplikasi pemegang izin dan targetnya. Berikut kegunaan pada alur yang diuji.

- **Accessibility** memungkinkan pembacaan UI, aktivasi jendela, dan simulasi klik serta ketikan. **Automation** mengizinkan pengendalian aplikasi lain, misalnya System Events untuk pemeriksaan fokus. Tinjau target yang benar-benar diperlukan. [Apple — Accessibility](https://support.apple.com/en-ie/guide/mac-help/mh43185/mac) · [Apple — Privacy & Security](https://support.apple.com/en-lk/guide/mac-help/mchl211c911f/mac)
- **Screen & System Audio Recording** diperlukan untuk jalur OCR ketika Accessibility gagal mengenali kolom Agent. Implementasi ini mengambil tangkapan sementara dari area kanan bawah jendela dan memprosesnya secara lokal. Cakupan izin macOS lebih luas daripada area yang dipakai skrip. [Apple — Screen Recording](https://support.apple.com/en-by/guide/mac-help/mchld6aa7d23/mac)
- **Files & Folders** dapat diperlukan untuk folder Desktop. Full Disk Access jauh lebih luas. Bridge V2 yang diuji tidak memerlukan pemberian Full Disk Access, mikrofon, kamera, atau Input Monitoring sebagai langkah instalasi. [Apple — Privacy & Security](https://support.apple.com/en-lk/guide/mac-help/mchl211c911f/mac)
- Izin pada Terminal dapat dimanfaatkan oleh perintah atau skrip lain yang dijalankan melalui Terminal, bergantung pada atribusi izin macOS. Menutup tab atau menekan Ctrl+C menghentikan proses terkait, sedangkan izin aplikasi tetap dikelola di Settings. Wajar membiarkan izin yang diperlukan aktif pada Mac pribadi untuk sesi bridge rutin bila Anda mengendalikan skrip yang dijalankan. Pada Mac bersama atau saat menjalankan skrip yang belum dipercaya, matikan izin kuat yang sedang tidak digunakan.
- Watcher memakai clipboard sistem. Paket laporan serta isi lampiran diteruskan ke percakapan ChatGPT, dan instruksi tugas masuk ke Antigravity. Saat ini pembaca lampiran menerima expected_report_paths dan baris REPORT_FILE, lalu membuka path yang ditemukan tanpa memastikan hasil akhirnya tetap di dalam proyek. Gunakan hanya proyek dan laporan tepercaya, batasi lampiran ke file relatif yang Anda izinkan, dan hindari memasukkan kredensial. Aturan prompt ini membantu operator, tetapi pembatasan path di kode masih diperlukan sebelum penggunaan unattended dengan masukan yang kurang tepercaya.

## Hasil uji dan pekerjaan tersisa

TEST 01 menghasilkan dua daftar identik 10/10. TEST 02 menghasilkan 43 byte dan SHA-256 yang sesuai. TEST 03 lulus 7/7 kasus Python. TEST 01 sempat memerlukan pemulihan. Bukti disk membuktikan hasil executor. Sebelum V2 dinyatakan siap untuk operasi tanpa pengawasan, verifikasi satu rangkaian utuh tanpa pemulihan, penerimaan tiap laporan di chat yang benar, dan satu kasus HOLD yang berhenti sampai pengguna mengambil keputusan. Pemeriksaan isi kolom pengembalian terbaru sudah diuji dengan simulasi.

Sesudah pembahasan V2 selesai, agenda awal V3 adalah identitas chat dan proyek, kiriman dari HP/web, urutan antrean, pemulihan setelah restart, serta persetujuan penutupan. Uji pertama yang diusulkan adalah melihat apakah satu chat JMA dari HP terbaca di Mac tanpa klik.
