import axios from 'axios'

// Sesi bergeser (sliding): token login berlaku 8 jam sejak terakhir diperpanjang.
// Selama user aktif (klik, ketik, membuka tab), token diperpanjang paling sering
// tiap 15 menit. Jadi logout hanya terjadi kalau 8 jam tidak membuka sistem sama sekali.
const REFRESH_AFTER_MS = 15 * 60_000

const decode = (t) => {
  try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) } catch { return null }
}

let refreshing = null

export async function keepSessionAlive() {
  const t = localStorage.getItem('token')
  const p = t && decode(t)
  if (!p?.exp || !p?.iat) return
  const now = Date.now()
  if (p.exp * 1000 <= now) return                 // sudah habis: request berikutnya kena 401 → login
  if (now - p.iat * 1000 < REFRESH_AFTER_MS) return // baru diperpanjang
  if (!refreshing) {
    refreshing = axios.post(`${import.meta.env.VITE_API_URL || '/api'}/refresh-token`, null, {
      headers: { Authorization: `Bearer ${t}` }, timeout: 15_000,
    })
      .then(({ data }) => {
        if (data?.access_token && localStorage.getItem('token') === t) localStorage.setItem('token', data.access_token)
      })
      .catch(() => { /* offline / gagal: dicoba lagi saat aktivitas berikutnya */ })
      .finally(() => { refreshing = null })
  }
  await refreshing
}
