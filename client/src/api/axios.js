import axios from 'axios'
import toast from 'react-hot-toast'

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  timeout: 30_000,
})

// Module-level company scope — set by SelectedCompanyContext
let _scopedCompanyId = null
export function setAxiosCompanyScope(id) { _scopedCompanyId = id }

function getCompanyId() {
  if (_scopedCompanyId) return _scopedCompanyId
  try {
    const c = JSON.parse(localStorage.getItem('selectedCompany'))
    return c?.id ?? null
  } catch { return null }
}

// Routes that belong to Administration and should NEVER be company-scoped
const ADMIN_PATHS = ['/users', '/companies', '/roles', '/permissions', '/system', '/me']

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token')
  if (token) config.headers.Authorization = `Bearer ${token}`

  const companyId = getCompanyId()
  if (companyId) {
    const url = config.url || ''
    const isAdminPath = ADMIN_PATHS.some(p => url.startsWith(p))
    if (!isAdminPath) {
      config.params = { ...(config.params || {}), companyId }
    }
  }

  return config
})

let _redirectingToLogin = false

api.interceptors.response.use(
  (res) => res,
  async (err) => {
    const status = err.response?.status
    const retryable = [502, 503, 504].includes(status)
    const method = String(err.config?.method || 'get').toLowerCase()
    const retryCount = err.config?.__retryCount || 0
    if (retryable && ['get', 'head', 'options'].includes(method) && retryCount < 2) {
      err.config.__retryCount = retryCount + 1
      await new Promise(r => setTimeout(r, 400 * (retryCount + 1)))
      return api(err.config)
    }
    if (err.code === 'ECONNABORTED' || err.message?.includes('timeout')) {
      toast.error('Request timeout — server tidak merespons. Coba lagi.')
      return Promise.reject(err)
    }
    if (err.response?.status === 401 && !_redirectingToLogin) {
      _redirectingToLogin = true
      const msg = err.response?.data?.message ?? ''
      const isExpired = msg.toLowerCase().includes('expired')
      const isInactive = err.response?.data?.code === 'USER_INACTIVE'
      localStorage.removeItem('token')
      localStorage.removeItem('user')
      toast.error(isInactive ? msg : isExpired ? 'Sesi berakhir, silakan login kembali.' : 'Tidak terautentikasi.',
        isInactive ? { duration: 6000 } : undefined)
      setTimeout(() => { _redirectingToLogin = false; window.location.href = '/login' }, isInactive ? 3000 : 1500)
    }
    return Promise.reject(err)
  }
)

export default api
