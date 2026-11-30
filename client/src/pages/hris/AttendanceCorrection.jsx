import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { hrisApi } from '../../api'
import { useAuth } from '../../context/AuthContext'
import { Plus, X, Check, Ban } from 'lucide-react'

const STATUS_LABEL = { PENDING: 'Menunggu', APPROVED: 'Disetujui', REJECTED: 'Ditolak', CANCELLED: 'Dibatalkan' }
const STATUS_COLOR = { PENDING: 'badge-amber', APPROVED: 'badge-green', REJECTED: 'badge-red', CANCELLED: 'badge-muted' }
const fmtDate = (d) => d ? new Date(d).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
const fmtTime = (d) => d ? new Date(d).toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' }) : '—'

const EMPTY_FORM = { date: '', checkInTime: '', checkOutTime: '', checkOutNextDay: false, reason: '', evidence: '' }
const MAX_DAYS_BACK = 31

const jakartaDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d))

function jakartaDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

// Koreksi Absen — untuk hari yang sudah lewat (lupa check-in/out, aplikasi
// error). Jam yang diajukan baru masuk ke presensi setelah disetujui reviewer
// lain; pengaju tidak bisa menyetujui pengajuannya sendiri.
export default function AttendanceCorrection() {
  const { hasPermission, user } = useAuth()
  const canReview = hasPermission('hris.attendance.review') || user?.role === 'SUPER_ADMIN' || user?.role === 'COMPANY_ADMIN'
  const qc = useQueryClient()
  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState(EMPTY_FORM)
  const [proof, setProof] = useState(null)
  const [rejecting, setRejecting] = useState(null) // { id, note }

  const { data: list, isLoading } = useQuery({
    queryKey: ['hris-attendance-correction'],
    queryFn: () => hrisApi.attendanceCorrectionList({ limit: 50 }),
  })

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['hris-attendance-correction'] })
    qc.invalidateQueries({ queryKey: ['hris-attendance'] })
  }

  const create = useMutation({
    mutationFn: hrisApi.createAttendanceCorrection,
    onSuccess: () => {
      toast.success('Koreksi absen diajukan, menunggu persetujuan')
      setShowForm(false); setForm(EMPTY_FORM); setProof(null); invalidate()
    },
    onError: (e) => toast.error(e.response?.data?.message ?? 'Gagal mengajukan koreksi'),
  })
  const review = useMutation({
    mutationFn: ({ id, status, reviewNote }) => hrisApi.reviewAttendanceCorrection(id, { status, reviewNote }),
    onSuccess: () => { toast.success('Pengajuan direview'); setRejecting(null); invalidate() },
    onError: (e) => toast.error(e.response?.data?.message ?? 'Gagal review'),
  })
  const cancel = useMutation({
    mutationFn: hrisApi.cancelAttendanceCorrection,
    onSuccess: () => { toast.success('Pengajuan dibatalkan'); invalidate() },
    onError: (e) => toast.error(e.response?.data?.message ?? 'Gagal membatalkan'),
  })

  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }))
  const rows = list?.data ?? []
  const colSpan = canReview ? 8 : 7

  return (
    <div className="px-6 py-6 max-w-6xl">
      <div className="flex items-center justify-between mb-5 flex-wrap gap-3">
        <div>
          <h1 className="text-lg font-bold text-slate-800">Koreksi Absen</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Lupa check-in/out atau aplikasi error? Ajukan jam yang sebenarnya beserta buktinya. Jam baru masuk presensi setelah disetujui atasan/HR.
          </p>
        </div>
        <button onClick={() => setShowForm(v => !v)} className="btn-primary text-sm flex items-center gap-1.5">
          {showForm ? <X size={14} /> : <Plus size={14} />} {showForm ? 'Batal' : 'Ajukan Koreksi'}
        </button>
      </div>

      {showForm && (
        <form
          onSubmit={(e) => { e.preventDefault(); create.mutate({ ...form, proof }) }}
          className="card p-5 mb-6 grid sm:grid-cols-3 gap-4"
        >
          <div>
            <label className="label">Tanggal</label>
            <input type="date" required min={jakartaDate(-MAX_DAYS_BACK)} max={jakartaDate(-1)} className="input" value={form.date} onChange={set('date')} />
          </div>
          <div>
            <label className="label">Jam Masuk Sebenarnya</label>
            <input type="time" required className="input" value={form.checkInTime} onChange={set('checkInTime')} />
          </div>
          <div>
            <label className="label">Jam Pulang Sebenarnya (opsional)</label>
            <input type="time" className="input" value={form.checkOutTime} onChange={set('checkOutTime')} />
            <label className="flex items-center gap-1.5 mt-1.5 text-xs text-slate-500">
              <input type="checkbox" checked={form.checkOutNextDay} onChange={e => setForm(f => ({ ...f, checkOutNextDay: e.target.checked }))} />
              Pulang keesokan harinya (lewat tengah malam)
            </label>
          </div>
          <div className="sm:col-span-3">
            <label className="label">Alasan</label>
            <textarea required className="input" rows={2} placeholder="Mis. lupa check-in karena langsung meeting" value={form.reason} onChange={set('reason')} />
          </div>
          <div className="sm:col-span-3">
            <label className="label">Bukti</label>
            <textarea required className="input" rows={2} placeholder="Mis. chat WA ke tim jam 09.58, commit pertama 10.05, rekan yang melihat: …" value={form.evidence} onChange={set('evidence')} />
          </div>
          <div className="sm:col-span-2">
            <label className="label">Foto/Screenshot Bukti (opsional)</label>
            <input type="file" accept="image/*" className="input" onChange={e => setProof(e.target.files?.[0] ?? null)} />
          </div>
          <div className="flex items-end justify-end">
            <button type="submit" disabled={create.isPending} className="btn-primary text-sm">
              {create.isPending ? 'Mengirim…' : 'Kirim Pengajuan'}
            </button>
          </div>
        </form>
      )}

      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr>
                {canReview && <th className="th">Nama</th>}
                <th className="th">Tanggal</th>
                <th className="th">Tercatat</th>
                <th className="th">Diajukan</th>
                <th className="th">Alasan</th>
                <th className="th">Bukti</th>
                <th className="th text-center">Status</th>
                <th className="th text-center">Aksi</th>
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr><td colSpan={colSpan} className="td py-8 text-center text-slate-400">Memuat…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={colSpan} className="td py-8 text-center text-slate-400">Belum ada pengajuan koreksi absen</td></tr>
              ) : rows.map(r => {
                const isOwn = r.userId === user?.id
                return (
                  <tr key={r.id} className="tr align-top">
                    {canReview && <td className="td">{r.user?.name ?? '—'}</td>}
                    <td className="td whitespace-nowrap">{fmtDate(r.date)}</td>
                    <td className="td whitespace-nowrap text-slate-500">
                      {r.originalCheckInAt || r.originalCheckOutAt
                        ? `${fmtTime(r.originalCheckInAt)} – ${fmtTime(r.originalCheckOutAt)}`
                        : (r.originalStatus ? r.originalStatus : 'Tidak ada data')}
                    </td>
                    <td className="td whitespace-nowrap font-medium">
                      {fmtTime(r.requestedCheckInAt)} – {fmtTime(r.requestedCheckOutAt)}
                      {r.requestedCheckOutAt && jakartaDay(r.requestedCheckOutAt) !== r.date && <span className="text-[11px] text-slate-400"> (+1 hari)</span>}
                    </td>
                    <td className="td max-w-[200px]">{r.reason}</td>
                    <td className="td max-w-[220px]">
                      <div>{r.evidence}</div>
                      {r.proofUrl && <a href={r.proofUrl} target="_blank" rel="noreferrer" className="text-brand text-xs underline">Lihat foto</a>}
                    </td>
                    <td className="td text-center">
                      <span className={STATUS_COLOR[r.status]}>{STATUS_LABEL[r.status]}</span>
                      {r.reviewNote && <div className="text-[11px] text-slate-400 mt-1">{r.reviewNote}</div>}
                    </td>
                    <td className="td text-center">
                      {rejecting?.id === r.id ? (
                        <div className="flex flex-col gap-1.5 min-w-[180px]">
                          <textarea autoFocus className="input text-xs" rows={2} placeholder="Alasan penolakan" value={rejecting.note} onChange={e => setRejecting({ id: r.id, note: e.target.value })} />
                          <div className="flex gap-1.5 justify-end">
                            <button onClick={() => setRejecting(null)} className="text-xs text-slate-500 px-2 py-1">Batal</button>
                            <button
                              disabled={!rejecting.note.trim() || review.isPending}
                              onClick={() => review.mutate({ id: r.id, status: 'REJECTED', reviewNote: rejecting.note })}
                              className="text-xs text-white bg-red-600 rounded px-2 py-1 disabled:opacity-50"
                            >Tolak</button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex gap-1.5 justify-center">
                          {canReview && !isOwn && r.status === 'PENDING' && (
                            <>
                              <button title="Setujui" disabled={review.isPending} onClick={() => review.mutate({ id: r.id, status: 'APPROVED' })} className="w-7 h-7 rounded flex items-center justify-center text-emerald-600 hover:bg-emerald-50">
                                <Check size={14} />
                              </button>
                              <button title="Tolak" onClick={() => setRejecting({ id: r.id, note: '' })} className="w-7 h-7 rounded flex items-center justify-center text-red-600 hover:bg-red-50">
                                <X size={14} />
                              </button>
                            </>
                          )}
                          {isOwn && r.status === 'PENDING' && (
                            <button title="Batalkan" onClick={() => cancel.mutate(r.id)} className="w-7 h-7 rounded flex items-center justify-center text-slate-500 hover:bg-slate-100">
                              <Ban size={14} />
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
