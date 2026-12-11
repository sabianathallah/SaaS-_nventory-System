export const cutiAbsensiPolicies = [
  {
    id: 5,
    category: "Cuti & Absensi",
    title: "Jam Kerja & Absensi",
    lastUpdated: "11 Des 2026",
    tags: ["Absensi", "Jam Kerja", "Terlambat"],
    summary: "8 jam kerja, jam masuk fleksibel, paling lambat pukul 10.00.",
    content: `
**Jam Kerja**
- Kerja **8 jam efektif** per hari di kantor.
- Jam masuk fleksibel, **paling lambat pukul 10.00 WIB**.
- Wajib absen **masuk** saat sampai di kantor dan absen **pulang** saat pulang.

**Terlambat**
Karena jam masuknya sudah fleksibel sampai pukul 10.00, lewat dari jam itu langsung dihitung terlambat. Hitungannya per **3 bulan**, lalu di-reset:

| Jumlah Terlambat | Tindakan |
|-----------|----------|
| **3x** | Reminder tertulis dari HR |
| **5x** | Surat teguran, masuk catatan kinerja |
| **8x** | Meeting evaluasi (review kontrak & rencana perbaikan) |

**Habis Lembur, Boleh Datang Lebih Siang**
Kalau kemarin kamu kerja sampai malam, kamu boleh masuk **maksimal 1 jam** lebih siang keesokan harinya. Caranya:
1. Ajukan izin telat ke HR paling lambat **pukul 17.00 di hari yang sama** dan sertakan alasannya.
2. Tunggu persetujuan HR. Pengajuan lewat dari pukul 17.00 tidak diproses.

*Ini kelonggaran jam masuk, bukan uang lembur. Uang lembur hanya berlaku untuk kerja di hari libur (lihat "Lembur").*
`,
  },
  {
    id: 6,
    category: "Cuti & Absensi",
    title: "Cuti, Sakit & Izin",
    lastUpdated: "11 Des 2026",
    tags: ["Cuti", "Annual Leave", "Izin", "Sakit"],
    summary: "12 hari cuti per tahun, aturan izin sakit, dan izin pribadi.",
    content: `
**Cuti Tahunan**
- **12 hari kerja per tahun**, berlaku setelah kamu bekerja **12 bulan**.
- Boleh diambil sekaligus atau dicicil.
- Sisa cuti hangus di akhir tahun dan tidak bisa diuangkan.
- Ajukan minimal **7 hari kerja** sebelumnya lewat form: https://forms.gle/m8PNq4dN1LhEdBy59
- Persetujuan dari atasan dan HR, maksimal 3 hari kerja.
- Cuti bersama dan libur nasional **tidak memotong** jatah cuti.

**Sakit**
- Kabari atasan **sebelum jam masuk** (lewat WA grup tim atau langsung ke atasan).
- Sakit **1 hari**: cukup kabari, tidak perlu surat dokter.
- Sakit **2 hari atau lebih**: wajib ada surat dokter.
- Izin sakit yang valid **tidak memotong gaji**. Kalau sakit 2 hari lebih tanpa surat dokter, akan ada evaluasi dengan HR.

**Izin Pribadi**
- Untuk urusan mendesak (keluarga, urusan penting yang tidak bisa ditunda).
- Kabari atasan minimal **1 hari sebelumnya** kalau memungkinkan. Untuk keadaan darurat boleh mendadak, asal ada buktinya.
- Kalau disetujui HR, izin bisa dipotong dari cuti tahunan supaya tidak mengurangi hari kerja.

*Penyalahgunaan izin atau sakit bisa berujung ke tindakan disiplin.*
`,
  },
];
