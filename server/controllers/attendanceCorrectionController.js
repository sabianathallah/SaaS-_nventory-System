'use strict';
const { AttendanceCorrectionRequest, Attendance, LateExcuseRequest, User, Shift, sequelize } = require('../models');
const { companyFilter, companyId } = require('../helpers/tenancy');
const { paginate, buildFilter, paginatedResponse } = require('../helpers/queryHelper');
const { userHasPermission } = require('../helpers/permCheck');
const { todayDateOnly, partsInJakarta, addDaysStr } = require('../helpers/timezone');
const { getHrisSettings } = require('../helpers/hrisSettings');

const USER_ATTRS = ['id', 'name', 'email', 'divisi'];

// Batas mundur pengajuan koreksi. Koreksi untuk hari yang sudah terlalu lama
// sulit diverifikasi, jadi dibatasi kira-kira satu periode gaji.
const MAX_DAYS_BACK = 31;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// "HH:MM" pada tanggal tertentu, waktu Jakarta (UTC+7, tanpa DST).
function jakartaDateTime(date, time) {
    return new Date(`${date}T${time}:00+07:00`);
}

function minutesOfDayInJakarta(d) {
    const { hour, minute } = partsInJakarta(d);
    return hour * 60 + minute;
}

// Koreksi Absen — pengajuan untuk hari yang SUDAH LEWAT (lupa check-in/out,
// aplikasi error, dsb). Berbeda dengan edit admin langsung (PATCH
// /attendance/:id), di sini karyawan sendiri yang mengajukan jam beserta
// bukti, dan jam itu baru ditulis ke Attendance setelah di-approve oleh
// reviewer lain. Siapa pun, termasuk admin/HR, tidak bisa meng-approve
// pengajuannya sendiri.
class AttendanceCorrectionController {
    static async list(req, res, next) {
        try {
            const { page, limit, offset } = paginate(req.query);
            const filter = buildFilter(req.query, { status: 'exact' });

            const canViewAll = await userHasPermission(req, 'hris.attendance.review') || await userHasPermission(req, 'hris.reports.view');
            const selfFilter = canViewAll
                ? (req.query.userId ? { userId: req.query.userId } : {})
                : { userId: req.user.id };

            const { rows, count } = await AttendanceCorrectionRequest.findAndCountAll({
                where: { ...companyFilter(req), ...filter, ...selfFilter },
                include: [
                    { model: User, as: 'user', attributes: USER_ATTRS },
                    { model: User, as: 'reviewer', attributes: USER_ATTRS },
                ],
                order: [['date', 'DESC'], ['id', 'DESC']],
                limit, offset,
                distinct: true,
            });
            res.json(paginatedResponse(rows, count, page, limit));
        } catch (err) { next(err); }
    }

    static async create(req, res, next) {
        try {
            const { date, checkInTime, checkOutTime, reason, evidence } = req.body;
            // Pulang lewat tengah malam (mis. masuk 10.00, pulang 02.00 besoknya).
            const checkOutNextDay = req.body.checkOutNextDay === true || req.body.checkOutNextDay === 'true';

            if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw { name: 'BadRequest', message: 'Tanggal wajib diisi (YYYY-MM-DD)' };
            const today = todayDateOnly();
            if (date >= today) {
                throw { name: 'BadRequest', message: 'Koreksi hanya untuk tanggal yang sudah lewat. Untuk hari ini, silakan check-in/check-out seperti biasa' };
            }
            if (date < addDaysStr(today, -MAX_DAYS_BACK)) {
                throw { name: 'BadRequest', message: `Koreksi hanya bisa diajukan maksimal ${MAX_DAYS_BACK} hari ke belakang` };
            }
            if (!checkInTime || !TIME_RE.test(checkInTime)) throw { name: 'BadRequest', message: 'Jam masuk wajib diisi (HH:MM)' };
            if (checkOutTime && !TIME_RE.test(checkOutTime)) throw { name: 'BadRequest', message: 'Format jam pulang tidak valid (HH:MM)' };
            if (checkOutNextDay && !checkOutTime) throw { name: 'BadRequest', message: 'Jam pulang wajib diisi kalau pulang keesokan harinya' };
            if (checkOutTime && !checkOutNextDay && checkOutTime <= checkInTime) {
                throw { name: 'BadRequest', message: 'Jam pulang harus setelah jam masuk. Kalau pulang lewat tengah malam, centang "pulang keesokan harinya"' };
            }
            if (checkOutNextDay && checkOutTime >= checkInTime) {
                throw { name: 'BadRequest', message: 'Durasi kerja lebih dari 24 jam tidak bisa diajukan' };
            }
            if (!reason || !reason.trim()) throw { name: 'BadRequest', message: 'Alasan wajib diisi' };
            if (!evidence || !evidence.trim()) {
                throw { name: 'BadRequest', message: 'Bukti wajib diisi (mis. jam chat/email kerja, commit, saksi, foto)' };
            }

            const request = await sequelize.transaction(async (t) => {
                const existing = await AttendanceCorrectionRequest.findOne({
                    where: { userId: req.user.id, date, status: ['PENDING', 'APPROVED'] },
                    transaction: t,
                    lock: t.LOCK.UPDATE,
                });
                if (existing) throw { name: 'BadRequest', message: 'Sudah ada pengajuan koreksi untuk tanggal ini' };

                const attendance = await Attendance.findOne({ where: { userId: req.user.id, date }, transaction: t });
                if (attendance?.status === 'LEAVE') {
                    throw { name: 'BadRequest', message: 'Tanggal ini tercatat cuti, tidak bisa dikoreksi lewat pengajuan ini' };
                }

                return AttendanceCorrectionRequest.create({
                    userId: req.user.id,
                    date,
                    attendanceId: attendance?.id ?? null,
                    requestedCheckInAt: jakartaDateTime(date, checkInTime),
                    requestedCheckOutAt: checkOutTime
                        ? jakartaDateTime(checkOutNextDay ? addDaysStr(date, 1) : date, checkOutTime)
                        : null,
                    originalCheckInAt: attendance?.checkInAt ?? null,
                    originalCheckOutAt: attendance?.checkOutAt ?? null,
                    originalStatus: attendance?.status ?? null,
                    reason: reason.trim(),
                    evidence: evidence.trim(),
                    proofUrl: req.file?.path ?? null,
                    status: 'PENDING',
                    companyId: companyId(req) ?? req.user.companyId,
                }, { transaction: t });
            });
            res.status(201).json(request);
        } catch (err) { next(err); }
    }

    static async review(req, res, next) {
        try {
            const { status, reviewNote } = req.body;
            if (!['APPROVED', 'REJECTED'].includes(status)) {
                throw { name: 'BadRequest', message: 'Status harus APPROVED atau REJECTED' };
            }
            if (status === 'REJECTED' && (!reviewNote || !reviewNote.trim())) {
                throw { name: 'BadRequest', message: 'Catatan wajib diisi saat menolak pengajuan' };
            }

            const result = await sequelize.transaction(async (t) => {
                const request = await AttendanceCorrectionRequest.findOne({
                    where: { id: req.params.id, ...companyFilter(req) },
                    transaction: t,
                    lock: t.LOCK.UPDATE,
                });
                if (!request) throw { name: 'NotFound', message: 'Pengajuan koreksi tidak ditemukan' };
                if (request.status !== 'PENDING') throw { name: 'BadRequest', message: 'Pengajuan sudah direview' };
                if (request.userId === req.user.id) {
                    throw { name: 'Forbidden', message: 'Tidak bisa me-review pengajuan koreksi milik sendiri' };
                }

                const reviewedAt = new Date();
                await request.update({
                    status,
                    reviewedBy: req.user.id,
                    reviewedAt,
                    reviewNote: reviewNote?.trim() || null,
                }, { transaction: t });

                if (status === 'APPROVED') {
                    const attendance = await applyCorrection(req, request, reviewedAt, t);
                    if (request.attendanceId !== attendance.id) {
                        await request.update({ attendanceId: attendance.id }, { transaction: t });
                    }
                }
                return request;
            });

            res.json(result);
        } catch (err) { next(err); }
    }

    static async cancel(req, res, next) {
        try {
            const request = await AttendanceCorrectionRequest.findOne({ where: { id: req.params.id, userId: req.user.id, ...companyFilter(req) } });
            if (!request) throw { name: 'NotFound', message: 'Pengajuan koreksi tidak ditemukan' };
            if (request.status !== 'PENDING') throw { name: 'BadRequest', message: 'Hanya pengajuan PENDING yang bisa dibatalkan' };
            await request.update({ status: 'CANCELLED' });
            res.json(request);
        } catch (err) { next(err); }
    }
}

// Tulis jam yang disetujui ke Attendance. Status telat dihitung ulang dari
// jam masuk yang dikoreksi dengan aturan yang sama seperti check-in biasa
// (jam mulai shift + toleransi), jadi koreksi tidak otomatis menghapus telat.
async function applyCorrection(req, request, reviewedAt, t) {
    const user = await User.findByPk(request.userId, { include: [{ model: Shift, as: 'shift' }], transaction: t });
    const checkInAt = request.requestedCheckInAt;
    const checkOutAt = request.requestedCheckOutAt;

    let status = 'PRESENT';
    let lateExcusePatch = {};
    if (user.shift) {
        const [h, m] = user.shift.startTime.split(':').map(Number);
        const { lateGraceMinutes } = await getHrisSettings(req);
        if (minutesOfDayInJakarta(checkInAt) > h * 60 + m + lateGraceMinutes) status = 'LATE';
    }
    if (status === 'LATE') {
        const approvedExcuse = await LateExcuseRequest.findOne({
            where: { userId: request.userId, date: request.date, status: 'APPROVED' },
            transaction: t,
        });
        if (approvedExcuse) {
            status = 'PRESENT';
            lateExcusePatch = {
                lateExcuseStatus: 'APPROVED',
                lateExcuseReason: approvedExcuse.reason,
                lateExcuseRequestId: approvedExcuse.id,
                lateExcuseReviewedBy: approvedExcuse.reviewedBy,
                lateExcuseReviewedAt: approvedExcuse.reviewedAt,
            };
        }
    }

    const editPatch = {
        checkInAt,
        checkOutAt: checkOutAt ?? undefined,
        autoCheckOut: checkOutAt ? false : undefined,
        scoreSnapshot: null,
        scoreSnapshotAt: null,
        editedBy: req.user.id,
        editedAt: reviewedAt,
        editReason: `Koreksi absen #${request.id} (diajukan karyawan, disetujui reviewer): ${request.reason}`,
    };
    Object.keys(editPatch).forEach(k => editPatch[k] === undefined && delete editPatch[k]);

    const attendance = await Attendance.findOne({
        where: { userId: request.userId, date: request.date },
        transaction: t,
        lock: t.LOCK.UPDATE,
    });

    if (attendance) {
        if (attendance.status === 'LEAVE') {
            throw { name: 'BadRequest', message: 'Tanggal ini sudah tercatat cuti, koreksi tidak bisa diterapkan' };
        }
        // HALF_DAY ditetapkan admin secara sadar, jadi tidak ditimpa.
        const nextStatus = attendance.status === 'HALF_DAY' ? 'HALF_DAY' : status;
        await attendance.update({ ...editPatch, status: nextStatus, ...lateExcusePatch }, { transaction: t });
        return attendance;
    }

    return Attendance.create({
        userId: request.userId,
        date: request.date,
        shiftId: user.shiftId || null,
        workMode: 'ON_SITE',
        status,
        ...lateExcusePatch,
        ...editPatch,
        companyId: request.companyId,
    }, { transaction: t });
}

module.exports = AttendanceCorrectionController;
