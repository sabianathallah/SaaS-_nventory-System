'use strict';
const { Op } = require('sequelize');
const { Attendance, Shift, OfficeLocation, User, WfaRequest, LateExcuseRequest, SickLeaveRequest, LeaveRequest } = require('../models');
const { companyFilter, companyId } = require('../helpers/tenancy');
const { paginate, buildFilter, paginatedResponse } = require('../helpers/queryHelper');
const { distanceInMeters } = require('../helpers/geo');
const { userHasPermission } = require('../helpers/permCheck');
const { todayDateOnly, nowPartsInJakarta, partsInJakarta, addDaysStr, weekdayOf } = require('../helpers/timezone');
const { lateSeverity } = require('../helpers/lateSeverity');
const { dailyScore } = require('../helpers/attendanceScore');
const { getHrisSettings, fmtMinutes, MAX_SCORE } = require('../helpers/hrisSettings');
const { backfillAbsentForDates } = require('../helpers/absentBackfill');

const USER_ATTRS = ['id', 'name', 'email', 'divisi'];

// Record yang datanya berubah setelah skornya dibekukan harus dihitung ulang,
// jadi snapshot-nya dibatalkan. Ditempel ke setiap update admin/reviewer yang
// memengaruhi skor.
const CLEAR_SCORE_SNAPSHOT = { scoreSnapshot: null, scoreSnapshotAt: null };

async function resolveOfficeLocation(req, lat, lng) {
    const locations = await OfficeLocation.findAll({ where: { ...companyFilter(req) } });
    if (!locations.length) {
        throw { name: 'BadRequest', message: 'Belum ada lokasi kantor yang dikonfigurasi' };
    }
    let nearest = null;
    let nearestDistance = Infinity;
    for (const loc of locations) {
        const d = distanceInMeters(lat, lng, Number(loc.latitude), Number(loc.longitude));
        if (d < nearestDistance) {
            nearestDistance = d;
            nearest = loc;
        }
    }
    if (nearestDistance > nearest.radiusMeters) {
        throw {
            name: 'BadRequest',
            message: `Anda berada ${Math.round(nearestDistance)}m dari lokasi kantor terdekat (${nearest.name}), maksimal ${nearest.radiusMeters}m`,
        };
    }
    return nearest;
}

const WORK_MODES = ['ON_SITE', 'WFA', 'FIELD'];

// Menentukan lokasi & mode kerja saat check-in/out. ON_SITE tetap divalidasi
// jarak ke kantor; WFA butuh pengajuan yang sudah APPROVED untuk tanggal itu;
// FIELD (kerja lapangan) self-declared, wajib isi catatan tujuan (hanya saat
// check-in), tanpa approval.
async function resolveWorkContext(req, { lat, lng, note, workMode, date, requireFieldNote = false }) {
    const mode = WORK_MODES.includes(workMode) ? workMode : 'ON_SITE';

    if (mode === 'FIELD') {
        if (requireFieldNote && (!note || !note.trim())) {
            throw { name: 'BadRequest', message: 'Catatan tujuan wajib diisi untuk mode Kerja Lapangan' };
        }
        return { mode, locationId: null };
    }

    if (mode === 'WFA') {
        const approved = await WfaRequest.findOne({
            where: { userId: req.user.id, date, status: 'APPROVED' },
        });
        if (!approved) {
            throw { name: 'BadRequest', message: 'Belum ada pengajuan WFA yang disetujui untuk tanggal ini' };
        }
        return { mode, locationId: null };
    }

    const location = await resolveOfficeLocation(req, lat, lng);
    return { mode: 'ON_SITE', locationId: location.id };
}

class AttendanceController {
    static async today(req, res, next) {
        try {
            const attendance = await Attendance.findOne({
                where: { userId: req.user.id, date: todayDateOnly() },
                include: [
                    { model: Shift, as: 'shift' },
                    { model: OfficeLocation, as: 'checkInLocation' },
                    { model: OfficeLocation, as: 'checkOutLocation' },
                ],
            });
            res.json(attendance);
        } catch (err) { next(err); }
    }

    static async checkIn(req, res, next) {
        try {
            const { lat, lng, note, workMode, lateReason } = req.body;
            if (lat === undefined || lng === undefined) {
                throw { name: 'BadRequest', message: 'Lokasi (lat, lng) wajib diisi' };
            }
            if (!req.file) {
                throw { name: 'BadRequest', message: 'Foto selfie wajib diambil saat check-in' };
            }

            const date = todayDateOnly();
            let attendance = await Attendance.findOne({ where: { userId: req.user.id, date } });
            if (attendance?.checkInAt) {
                throw { name: 'BadRequest', message: 'Anda sudah check-in hari ini' };
            }

            const { mode, locationId } = await resolveWorkContext(req, { lat, lng, note, workMode, date, requireFieldNote: true });

            // Kerja Lapangan self-declared tanpa approval sebelumnya — record
            // masuk antrean review, tapi timestamp & foto tetap terkunci sekarang.
            const reviewStatus = mode === 'FIELD' ? 'PENDING_REVIEW' : 'NONE';

            const user = await User.findByPk(req.user.id, { include: [{ model: Shift, as: 'shift' }] });
            let status = 'PRESENT';
            const now = new Date();
            if (user.shift) {
                const { hour, minute } = nowPartsInJakarta();
                const nowMinutes = hour * 60 + minute;
                const [h, m] = user.shift.startTime.split(':').map(Number);
                const shiftStartMinutes = h * 60 + m;
                const { lateGraceMinutes } = await getHrisSettings(req);
                if (nowMinutes > shiftStartMinutes + lateGraceMinutes) status = 'LATE';
            }

            // Izin Telat — kalau sebelumnya sudah ada pengajuan yang di-approve
            // untuk tanggal ini, telat otomatis dianggap PRESENT (tidak perlu
            // direview lagi). Kalau belum ada & user langsung isi alasan saat
            // check-in, masuk antrean review dulu.
            let lateExcusePatch = { lateExcuseStatus: 'NONE', lateExcuseReason: null, lateExcuseRequestId: null };
            if (status === 'LATE') {
                const approvedRequest = await LateExcuseRequest.findOne({
                    where: { userId: req.user.id, date, status: 'APPROVED' },
                });
                if (approvedRequest) {
                    status = 'PRESENT';
                    lateExcusePatch = {
                        lateExcuseStatus: 'APPROVED',
                        lateExcuseReason: approvedRequest.reason,
                        lateExcuseRequestId: approvedRequest.id,
                        lateExcuseReviewedBy: approvedRequest.reviewedBy,
                        lateExcuseReviewedAt: approvedRequest.reviewedAt,
                    };
                } else if (lateReason && lateReason.trim()) {
                    lateExcusePatch = { lateExcuseStatus: 'PENDING_REVIEW', lateExcuseReason: lateReason.trim() };
                }
            }

            const payload = {
                userId: req.user.id,
                date,
                shiftId: user.shiftId || null,
                checkInAt: now,
                checkInLat: lat,
                checkInLng: lng,
                checkInLocationId: locationId,
                checkInPhoto: req.file.path,
                status,
                workMode: mode,
                note: note || null,
                reviewStatus,
                ...lateExcusePatch,
                companyId: companyId(req) ?? req.user.companyId,
            };

            try {
                if (attendance) {
                    await attendance.update(payload);
                } else {
                    attendance = await Attendance.create(payload);
                }
            } catch (err) {
                if (err.name === 'SequelizeUniqueConstraintError') {
                    throw { name: 'BadRequest', message: 'Anda sudah check-in hari ini' };
                }
                throw err;
            }

            res.status(200).json(attendance);
        } catch (err) { next(err); }
    }

    static async checkOut(req, res, next) {
        try {
            const { lat, lng, note, workMode } = req.body;
            if (lat === undefined || lng === undefined) {
                throw { name: 'BadRequest', message: 'Lokasi (lat, lng) wajib diisi' };
            }
            if (!req.file) {
                throw { name: 'BadRequest', message: 'Foto selfie wajib diambil saat check-out' };
            }

            const date = todayDateOnly();
            const attendance = await Attendance.findOne({ where: { userId: req.user.id, date } });
            if (!attendance || !attendance.checkInAt) {
                throw { name: 'BadRequest', message: 'Anda belum check-in hari ini' };
            }
            if (attendance.checkOutAt) {
                throw { name: 'BadRequest', message: 'Anda sudah check-out hari ini' };
            }

            // Mode kerja mengikuti yang dipakai saat check-in, kecuali user
            // menyatakan pindah ke Kerja Lapangan (mis. check-in di kantor tapi
            // siangnya ada tugas ke vendor). Satu-satunya transisi yang
            // diperbolehkan: ON_SITE -> FIELD. Transisi lain tetap ditolak.
            const isSwitchingToField = workMode === 'FIELD' && attendance.workMode !== 'FIELD';
            if (isSwitchingToField && attendance.workMode !== 'ON_SITE') {
                throw { name: 'BadRequest', message: 'Perubahan mode saat check-out tidak diperbolehkan untuk mode ini' };
            }
            const effectiveMode = isSwitchingToField ? 'FIELD' : attendance.workMode;

            const { locationId } = await resolveWorkContext(req, {
                lat, lng, note, workMode: effectiveMode, date,
                requireFieldNote: isSwitchingToField,
            });

            // Kebijakan durasi kerja minimal (default 8 jam, bisa diatur admin).
            // Kurang dari itu tetap boleh check-out, tapi wajib isi alasan pulang
            // cepat — masuk antrean review admin, murni catatan (gak ubah status).
            const { minWorkMinutes } = await getHrisSettings(req);
            const workedMinutes = Math.floor((Date.now() - new Date(attendance.checkInAt).getTime()) / 60000);
            let earlyLeavePatch = {};
            if (workedMinutes < minWorkMinutes) {
                const earlyLeaveReason = (req.body.earlyLeaveReason || '').trim();
                if (!earlyLeaveReason) {
                    throw {
                        name: 'BadRequest',
                        message: `Durasi kerja baru ${fmtMinutes(workedMinutes)}, kurang ${fmtMinutes(minWorkMinutes - workedMinutes)} dari minimal ${fmtMinutes(minWorkMinutes)}. Isi alasan pulang cepat untuk melanjutkan check-out.`,
                    };
                }
                earlyLeavePatch = { earlyLeaveStatus: 'PENDING_REVIEW', earlyLeaveReason };
            }

            await attendance.update({
                ...earlyLeavePatch,
                checkOutAt: new Date(),
                checkOutLat: lat,
                checkOutLng: lng,
                checkOutLocationId: locationId,
                checkOutPhoto: req.file.path,
                checkOutWorkMode: isSwitchingToField ? 'FIELD' : attendance.checkOutWorkMode,
                note: note || attendance.note,
                reviewStatus: (isSwitchingToField || attendance.workMode === 'FIELD')
                    ? 'PENDING_REVIEW'
                    : attendance.reviewStatus,
            });

            res.status(200).json(attendance);
        } catch (err) { next(err); }
    }

    static async list(req, res, next) {
        try {
            const { page, limit, offset } = paginate(req.query);
            const filter = buildFilter(req.query, {
                status:   'exact',
                dateFrom: { field: 'date', type: 'gte' },
                dateTo:   { field: 'date', type: 'lte' },
            });

            const canViewAll = await userHasPermission(req, 'hris.attendance.edit')
                || await userHasPermission(req, 'hris.reports.view');
            const selfFilter = canViewAll && req.query.userId ? { userId: req.query.userId } : (canViewAll ? {} : { userId: req.user.id });

            const { rows, count } = await Attendance.findAndCountAll({
                where: { ...companyFilter(req), ...filter, ...selfFilter },
                include: [
                    { model: User, as: 'user', attributes: USER_ATTRS },
                    { model: Shift, as: 'shift' },
                    { model: OfficeLocation, as: 'checkInLocation' },
                    { model: OfficeLocation, as: 'checkOutLocation' },
                ],
                order: [['date', 'DESC']],
                limit, offset,
                distinct: true,
            });
            res.json(paginatedResponse(rows, count, page, limit));
        } catch (err) { next(err); }
    }

    static async summary(req, res, next) {
        try {
            const { year: jakartaYear, month: jakartaMonth } = nowPartsInJakarta();
            const month = parseInt(req.query.month) || jakartaMonth;
            const year  = parseInt(req.query.year)  || jakartaYear;
            const start = `${year}-${String(month).padStart(2, '0')}-01`;
            const endDate = new Date(year, month, 0).getDate();
            const end   = `${year}-${String(month).padStart(2, '0')}-${String(endDate).padStart(2, '0')}`;

            const canViewAll = await userHasPermission(req, 'hris.attendance.edit')
                || await userHasPermission(req, 'hris.reports.view');
            const userId = canViewAll && req.query.userId ? req.query.userId : req.user.id;

            const rows = await Attendance.findAll({
                where: {
                    userId,
                    date: { [Op.between]: [start, end] },
                    ...companyFilter(req),
                },
            });

            const summary = { PRESENT: 0, LATE: 0, ABSENT: 0, LEAVE: 0, HALF_DAY: 0, total: rows.length };
            rows.forEach(r => { summary[r.status] = (summary[r.status] || 0) + 1; });
            res.json(summary);
        } catch (err) { next(err); }
    }

    // Leaderboard kehadiran perusahaan bulan berjalan — cuma nama + avatar +
    // angka ringkasan, tanpa jam check-in/out atau data sensitif lain, karena
    // ditampilkan ke semua karyawan (bukan cuma admin) sebagai reminder.
    static async lateLeaderboard(req, res, next) {
        try {
            const today = todayDateOnly();
            const { year: jakartaYear, month: jakartaMonth } = nowPartsInJakarta();
            const month = parseInt(req.query.month) || jakartaMonth;
            const year  = parseInt(req.query.year)  || jakartaYear;
            const start = `${year}-${String(month).padStart(2, '0')}-01`;
            const endDate = new Date(year, month, 0).getDate();
            const end   = `${year}-${String(month).padStart(2, '0')}-${String(endDate).padStart(2, '0')}`;
            const dateRange = { [Op.between]: [start, end] };

            const [rows, sickRows, hrisSettings] = await Promise.all([
                Attendance.findAll({
                    where: { date: dateRange, ...companyFilter(req) },
                    include: [
                        { model: User, as: 'user', attributes: ['id', 'name', 'avatar'] },
                        { model: Shift, as: 'shift', attributes: ['startTime', 'endTime'] },
                    ],
                }),
                SickLeaveRequest.findAll({
                    where: { date: dateRange, status: 'APPROVED', ...companyFilter(req) },
                    include: [{ model: User, as: 'user', attributes: ['id', 'name', 'avatar'] }],
                }),
                getHrisSettings(req),
            ]);

            const byUser = new Map();
            const getUser = (id, u) => {
                let cur = byUser.get(id);
                if (!cur) {
                    cur = { userId: id, name: u?.name ?? '—', avatar: u?.avatar ?? null, lateCount: 0, presentCount: 0, onTimeCount: 0, absentCount: 0, sickCount: 0, severity: { RINGAN: 0, SEDANG: 0, BERAT: 0 }, scoreSum: 0, scoredDays: 0 };
                    byUser.set(id, cur);
                }
                return cur;
            };

            rows.forEach(r => {
                if (!r.userId) return;
                const cur = getUser(r.userId, r.user);
                if (r.status === 'LATE') {
                    cur.lateCount += 1;
                    const severity = lateSeverity(r.checkInAt, r.shift?.startTime);
                    if (severity) cur.severity[severity.key] += 1;
                }
                if (r.status === 'PRESENT') {
                    cur.presentCount += 1;
                    // Hadir via izin telat approved tetap PRESENT, tapi bukan
                    // "tepat waktu" — jangan dihitung buat list Paling Rajin.
                    if (r.lateExcuseStatus !== 'APPROVED') cur.onTimeCount += 1;
                }
                if (r.status === 'ABSENT') cur.absentCount += 1;
                // Skor kedisiplinan harian — telat dibobot per menit, izin telat
                // & FIELD dapat poin parsial, hari netral (cuti) tidak dihitung.
                // Hari yang skornya sudah dibekukan cron dipakai apa adanya,
                // supaya kebijakan poin yang berubah hari ini tidak menulis
                // ulang ranking hari-hari yang sudah lewat.
                const daily = r.scoreSnapshotAt
                    ? { score: r.scoreSnapshot, counted: r.scoreSnapshot != null }
                    : dailyScore(r, hrisSettings);
                if (daily.counted) {
                    cur.scoreSum += daily.score;
                    cur.scoredDays += 1;
                }
            });
            sickRows.forEach(r => {
                if (!r.userId) return;
                getUser(r.userId, r.user).sickCount += 1;
            });

            // Hari kerja yang tidak ada presensinya sama sekali tetap dinilai 0
            // (bolong = absen), supaya rata-rata tidak cuma dihitung dari hari
            // yang hadir. Rentangnya dari tanggal 1 (atau tanggal akun dibuat
            // untuk karyawan baru) sampai kemarin; hari ini baru dihitung kalau
            // sudah check-in. Cuti/sakit/WFA disetujui = netral, Sabtu/Minggu
            // libur. Hanya untuk karyawan aktif yang bershift atau pernah absen
            // bulan ini, supaya akun non-karyawan tidak ikut muncul.
            const lastClosed = addDaysStr(today, -1);
            const periodEnd = end < lastClosed ? end : lastClosed;
            if (periodEnd >= start) {
                const rowUserIds = [...byUser.keys()];
                const [employees, leaves, wfas] = await Promise.all([
                    User.findAll({
                        where: {
                            isActive: true, ...companyFilter(req),
                            [Op.or]: [{ shiftId: { [Op.ne]: null } }, { id: rowUserIds }],
                        },
                        attributes: ['id', 'name', 'avatar', 'createdAt'],
                    }),
                    LeaveRequest.findAll({
                        where: { status: 'APPROVED', startDate: { [Op.lte]: periodEnd }, endDate: { [Op.gte]: start }, ...companyFilter(req) },
                        attributes: ['userId', 'startDate', 'endDate'],
                    }),
                    WfaRequest.findAll({
                        where: { status: 'APPROVED', date: { [Op.between]: [start, periodEnd] }, ...companyFilter(req) },
                        attributes: ['userId', 'date'],
                    }),
                ]);

                const covered = new Set(); // `${userId}_${date}` yang sudah punya record / izin resmi
                rows.forEach(r => r.userId && covered.add(`${r.userId}_${r.date}`));
                sickRows.forEach(r => r.userId && covered.add(`${r.userId}_${r.date}`));
                wfas.forEach(w => covered.add(`${w.userId}_${w.date}`));
                leaves.forEach(l => {
                    const from = l.startDate > start ? l.startDate : start;
                    const to = l.endDate < periodEnd ? l.endDate : periodEnd;
                    for (let d = from; d <= to; d = addDaysStr(d, 1)) covered.add(`${l.userId}_${d}`);
                });

                employees.forEach(u => {
                    const c = partsInJakarta(new Date(u.createdAt));
                    const joined = `${c.year}-${String(c.month).padStart(2, '0')}-${String(c.day).padStart(2, '0')}`;
                    const from = joined > start ? joined : start;
                    let missing = 0;
                    for (let d = from; d <= periodEnd; d = addDaysStr(d, 1)) {
                        const wd = weekdayOf(d);
                        if (wd === 0 || wd === 6 || covered.has(`${u.id}_${d}`)) continue;
                        missing += 1;
                    }
                    if (!missing) return;
                    const cur = getUser(u.id, u);
                    cur.absentCount += missing;
                    cur.scoredDays += missing; // skor 0, jadi scoreSum tidak bertambah
                });
            }

            const all = Array.from(byUser.values());
            const mostLate = all.filter(u => u.lateCount > 0).sort((a, b) => b.lateCount - a.lateCount);
            const mostOnTime = all.filter(u => u.lateCount === 0 && u.onTimeCount > 0)
                .sort((a, b) => b.onTimeCount - a.onTimeCount);
            const mostAbsent = all.filter(u => u.absentCount > 0).sort((a, b) => b.absentCount - a.absentCount);
            const mostSick = all.filter(u => u.sickCount > 0).sort((a, b) => b.sickCount - a.sickCount);

            // Ranking: rata-rata skor harian dari semua hari terhitung (termasuk
            // hari bolong = 0). Karena hari bolong ikut membagi, tidak perlu lagi
            // batas minimal hari. Tie-break: yang lebih banyak hari terhitung.
            const scoreboard = all.filter(u => u.scoredDays > 0)
                .map(({ userId, name, avatar, scoreSum, scoredDays }) => ({
                    userId, name, avatar, scoredDays,
                    score: Math.round(scoreSum / scoredDays),
                }))
                .sort((a, b) => b.score - a.score || b.scoredDays - a.scoredDays);

            // Nilai skor ikut dikirim supaya penjelasan cara hitung di UI
            // transparan dan selalu sinkron dengan setting company.
            const SCORING_KEYS = [
                'scoreOnTime', 'scoreLateTier1', 'scoreLateTier2', 'scoreLateTier3', 'scoreLateTier4',
                'lateExcuseBonus', 'fieldPendingScore',
                'lateTier1Max', 'lateTier2Max', 'lateTier3Max',
                'workDurationWeight', 'scoreWorkOvertime', 'scoreWorkFull',
                'scoreWorkTier1', 'scoreWorkTier2', 'scoreWorkTier3',
                'workShortTier1Max', 'workShortTier2Max', 'workOvertimeMinMinutes', 'minWorkMinutes',
            ];
            const scoring = Object.fromEntries(SCORING_KEYS.map(k => [k, hrisSettings[k]]));

            res.json({ scoreboard, scoring, mostLate, mostOnTime, mostAbsent, mostSick });
        } catch (err) { next(err); }
    }

    // Backfill ABSENT untuk karyawan bershift yang gak check-in, dari Senin
    // minggu ini sampai kemarin (Sabtu/Minggu di-skip, weekend dianggap
    // libur). Dilewati kalau user itu sudah punya record attendance hari
    // itu, atau punya cuti/WFA/izin sakit yang APPROVED buat tanggal itu —
    // supaya nggak salah tandai orang yang sebenarnya udah izin resmi.
    static async backfillAbsent(req, res, next) {
        try {
            const today = todayDateOnly();
            const daysSinceMonday = (weekdayOf(today) + 6) % 7;
            const monday = addDaysStr(today, -daysSinceMonday);
            const yesterday = addDaysStr(today, -1);

            if (yesterday < monday) {
                return res.json({ created: 0, dates: [], message: 'Belum ada hari kerja yang lewat minggu ini' });
            }

            const dates = [];
            for (let d = monday; d <= yesterday; d = addDaysStr(d, 1)) {
                const wd = weekdayOf(d);
                if (wd === 0 || wd === 6) continue;
                dates.push(d);
            }
            if (!dates.length) {
                return res.json({ created: 0, dates: [], message: 'Tidak ada hari kerja (Senin-Jumat) yang perlu dicek minggu ini' });
            }

            const result = await backfillAbsentForDates(dates, companyFilter(req), req.user.id);
            res.json({ dates, ...result });
        } catch (err) { next(err); }
    }

    static async pendingReview(req, res, next) {
        try {
            const { page, limit, offset } = paginate(req.query);

            const { rows, count } = await Attendance.findAndCountAll({
                where: {
                    ...companyFilter(req),
                    [Op.or]: [
                        { reviewStatus: 'PENDING_REVIEW' },
                        { lateExcuseStatus: 'PENDING_REVIEW' },
                        { earlyLeaveStatus: 'PENDING_REVIEW' },
                    ],
                },
                include: [
                    { model: User, as: 'user', attributes: USER_ATTRS },
                    { model: Shift, as: 'shift' },
                ],
                order: [['date', 'DESC']],
                limit, offset,
                distinct: true,
            });
            res.json(paginatedResponse(rows, count, page, limit));
        } catch (err) { next(err); }
    }

    static async review(req, res, next) {
        try {
            const { status, reviewNote, fieldScore } = req.body;
            if (!['APPROVED', 'REJECTED'].includes(status)) {
                throw { name: 'BadRequest', message: 'Status review harus APPROVED atau REJECTED' };
            }

            // Skor manual hanya relevan saat approve klaim yang absennya
            // belum di lokasi vendor. NULL = sudah di vendor, dihitung normal.
            let fieldScorePatch = { fieldScore: null };
            if (status === 'APPROVED' && fieldScore != null) {
                const score = Number(fieldScore);
                if (!Number.isInteger(score) || score < 0 || score > MAX_SCORE) {
                    throw { name: 'BadRequest', message: `Skor kerja lapangan harus 0–${MAX_SCORE}` };
                }
                fieldScorePatch = { fieldScore: score };
            }

            const attendance = await Attendance.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
            if (!attendance) throw { name: 'NotFound', message: 'Data absensi tidak ditemukan' };
            if (attendance.reviewStatus !== 'PENDING_REVIEW') {
                throw { name: 'BadRequest', message: 'Data absensi ini tidak sedang menunggu review' };
            }

            // Reject klaim kerja lapangan berarti kehadiran hari itu nggak
            // tervalidasi — jangan biarkan tetap terhitung PRESENT di laporan.
            const statusPatch = (status === 'REJECTED' && attendance.status === 'PRESENT')
                ? { status: 'ABSENT' }
                : {};

            await attendance.update({
                ...statusPatch,
                ...fieldScorePatch,
                ...CLEAR_SCORE_SNAPSHOT,
                reviewStatus: status,
                reviewedBy: req.user.id,
                reviewedAt: new Date(),
                reviewNote: reviewNote || null,
            });

            res.json(attendance);
        } catch (err) { next(err); }
    }

    // Self-service — karyawan nempelin alasan telat ke record presensinya
    // sendiri (kasus dadakan, gak sempat izin duluan). Cuma bisa sekali,
    // sebelum direview.
    static async submitLateReason(req, res, next) {
        try {
            const { reason } = req.body;
            if (!reason || !reason.trim()) throw { name: 'BadRequest', message: 'Alasan wajib diisi' };

            const attendance = await Attendance.findOne({ where: { id: req.params.id, userId: req.user.id, ...companyFilter(req) } });
            if (!attendance) throw { name: 'NotFound', message: 'Data absensi tidak ditemukan' };
            if (attendance.status !== 'LATE') throw { name: 'BadRequest', message: 'Hanya berlaku untuk presensi yang berstatus Terlambat' };
            if (attendance.lateExcuseStatus !== 'NONE') throw { name: 'BadRequest', message: 'Alasan keterlambatan sudah pernah diisi' };

            await attendance.update({ lateExcuseStatus: 'PENDING_REVIEW', lateExcuseReason: reason.trim() });
            res.json(attendance);
        } catch (err) { next(err); }
    }

    // Admin/superadmin review klaim telat dadakan. Approve -> dianggap tidak
    // telat sama sekali (status jadi PRESENT). Reject -> tetap LATE.
    static async reviewLate(req, res, next) {
        try {
            const { status, reviewNote } = req.body;
            if (!['APPROVED', 'REJECTED'].includes(status)) {
                throw { name: 'BadRequest', message: 'Status review harus APPROVED atau REJECTED' };
            }

            const attendance = await Attendance.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
            if (!attendance) throw { name: 'NotFound', message: 'Data absensi tidak ditemukan' };
            if (attendance.lateExcuseStatus !== 'PENDING_REVIEW') {
                throw { name: 'BadRequest', message: 'Data ini tidak sedang menunggu review keterlambatan' };
            }

            await attendance.update({
                status: status === 'APPROVED' ? 'PRESENT' : attendance.status,
                ...CLEAR_SCORE_SNAPSHOT,
                lateExcuseStatus: status,
                lateExcuseReviewedBy: req.user.id,
                lateExcuseReviewedAt: new Date(),
                lateExcuseReviewNote: reviewNote || null,
            });

            res.json(attendance);
        } catch (err) { next(err); }
    }

    // Admin/superadmin review alasan pulang cepat (check-out sebelum durasi
    // kerja minimal terpenuhi). Approve/reject murni catatan — jam & status
    // kehadiran tetap seperti tercatat.
    static async reviewEarlyLeave(req, res, next) {
        try {
            const { status, reviewNote } = req.body;
            if (!['APPROVED', 'REJECTED'].includes(status)) {
                throw { name: 'BadRequest', message: 'Status review harus APPROVED atau REJECTED' };
            }

            const attendance = await Attendance.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
            if (!attendance) throw { name: 'NotFound', message: 'Data absensi tidak ditemukan' };
            if (attendance.earlyLeaveStatus !== 'PENDING_REVIEW') {
                throw { name: 'BadRequest', message: 'Data ini tidak sedang menunggu review pulang cepat' };
            }

            await attendance.update({
                earlyLeaveStatus: status,
                earlyLeaveReviewedBy: req.user.id,
                earlyLeaveReviewedAt: new Date(),
                earlyLeaveReviewNote: reviewNote || null,
            });

            res.json(attendance);
        } catch (err) { next(err); }
    }

    static async update(req, res, next) {
        try {
            const attendance = await Attendance.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
            if (!attendance) throw { name: 'NotFound', message: 'Data absensi tidak ditemukan' };

            const { status, note, checkInAt, checkOutAt, workMode, editReason } = req.body;
            if (!editReason || !editReason.trim()) {
                throw { name: 'BadRequest', message: 'Alasan koreksi wajib diisi' };
            }
            if (workMode && !WORK_MODES.includes(workMode)) {
                throw { name: 'BadRequest', message: 'workMode tidak valid' };
            }

            const nextWorkMode = workMode ?? attendance.workMode;
            // Admin yang mengedit dianggap sudah memvalidasi sendiri — kalau
            // hasilnya FIELD, langsung disetujui, tidak perlu masuk antrean
            // review lagi.
            const reviewPatch = nextWorkMode === 'FIELD'
                ? { reviewStatus: 'APPROVED', reviewedBy: req.user.id, reviewedAt: new Date() }
                : {};

            // Jam check-out yang dikoreksi manual = jam pulang sebenarnya sudah
            // diketahui, jadi penalti auto check-out dicabut.
            const autoCheckOutPatch = checkOutAt ? { autoCheckOut: false } : {};

            await attendance.update({
                status:     status     ?? attendance.status,
                note:       note       ?? attendance.note,
                checkInAt:  checkInAt  ?? attendance.checkInAt,
                checkOutAt: checkOutAt ?? attendance.checkOutAt,
                workMode:   nextWorkMode,
                ...autoCheckOutPatch,
                ...CLEAR_SCORE_SNAPSHOT,
                ...reviewPatch,
                editedBy:   req.user.id,
                editedAt:   new Date(),
                editReason: editReason.trim(),
            });

            res.json(attendance);
        } catch (err) { next(err); }
    }

    static async adminCreate(req, res, next) {
        try {
            const { userId, date, checkInAt, checkOutAt, status, workMode, note, editReason } = req.body;
            if (!userId || !date) {
                throw { name: 'BadRequest', message: 'userId dan date wajib diisi' };
            }
            if (!editReason || !editReason.trim()) {
                throw { name: 'BadRequest', message: 'Alasan wajib diisi' };
            }
            if (workMode && !WORK_MODES.includes(workMode)) {
                throw { name: 'BadRequest', message: 'workMode tidak valid' };
            }

            const user = await User.findOne({ where: { id: userId, ...companyFilter(req) } });
            if (!user) throw { name: 'NotFound', message: 'Pengguna tidak ditemukan' };

            const existing = await Attendance.findOne({ where: { userId, date } });
            if (existing) {
                throw { name: 'BadRequest', message: 'Data presensi untuk tanggal ini sudah ada, gunakan edit' };
            }

            const mode = workMode ?? 'ON_SITE';
            const reviewStatus = mode === 'FIELD' ? 'APPROVED' : 'NONE';

            const attendance = await Attendance.create({
                userId,
                date,
                shiftId: user.shiftId || null,
                checkInAt: checkInAt || null,
                checkOutAt: checkOutAt || null,
                status: status || 'PRESENT',
                workMode: mode,
                note: note || null,
                reviewStatus,
                reviewedBy: mode === 'FIELD' ? req.user.id : null,
                reviewedAt: mode === 'FIELD' ? new Date() : null,
                editedBy: req.user.id,
                editedAt: new Date(),
                editReason: editReason.trim(),
                companyId: companyId(req) ?? req.user.companyId,
            });

            res.status(201).json(attendance);
        } catch (err) { next(err); }
    }

    static async companyUsers(req, res, next) {
        try {
            const users = await User.findAll({
                where: { ...companyFilter(req), isActive: true },
                attributes: USER_ATTRS,
                order: [['name', 'ASC']],
            });
            res.json(users);
        } catch (err) { next(err); }
    }
}

module.exports = AttendanceController;
