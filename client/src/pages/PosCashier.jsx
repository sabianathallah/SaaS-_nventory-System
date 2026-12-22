import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import {
  ArrowLeft, Minus, Plus, Printer, RefreshCw, Settings, Trash2, Wifi, WifiOff, X, LogOut, History,
  Search, Monitor, ShoppingBag, CheckCircle2, PackageCheck, Banknote, QrCode, CreditCard, Landmark, Wallet, Tag, Store,
  PauseCircle, Boxes, ScanBarcode, Tablet, Laptop, Ticket,
} from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import NoPermission from '../components/NoPermission'
import Modal from '../components/Modal'
import { allItems, delItem, deviceId, getItem, nextSeq, requestPersistence, setItem } from '../pos/store'
import { enqueueOrder, onSyncChange, posHttp, startAutoSync, syncQueue, syncState } from '../pos/sync'
import { DEFAULT_RECEIPT, RECEIPT_STYLES, combinePrint, orderPrintHtml, printReceipt, receiptHtml, shiftRecapHtml, staffSlipHtml } from '../pos/receipt'
import { cacheImages, loadCachedImages } from '../pos/images'
import { onScreensChange, openDisplayWindow, publishDisplay } from '../pos/display'
import { pairRemote, resendQris, resumeRemote, stopRemote } from '../pos/displayRemote'
import { QRIS_CHANGED, decodeQrImage, loadQrisPayload, qrisInfo, toDynamic } from '../pos/qris'
import { QRCode } from 'react-qr-code'
import { isLimited, limitKey, limitedNet } from '../pos/limit'

const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID')
const METHODS = [
  { key: 'CASH', label: 'Tunai', icon: Banknote }, { key: 'QRIS', label: 'QRIS', icon: QrCode },
  { key: 'TRANSFER', label: 'Transfer', icon: Landmark }, { key: 'EDC', label: 'Kartu (EDC)', icon: CreditCard },
  { key: 'OTHER', label: 'Lainnya', icon: Wallet },
  // kupon dari penyelenggara event: nilainya ditagih balik ke penyelenggara, kode kupon dicatat untuk klaim
  { key: 'VOUCHER', label: 'Kupon Event', icon: Ticket },
]
// Metode yang dicentang di pengaturan kasir (kosong/belum diatur = semua tampil)
const activeMethods = (settings) => {
  const on = METHODS.filter(m => settings?.enabledMethods?.includes(m.key))
  return on.length ? on : METHODS
}
// Nominal tunai cepat: dibulatkan ke atas mengikuti pecahan uang yang biasa dibayar pembeli
function quickCash(amount) {
  const out = new Set()
  const base = Math.ceil(amount / 50000) * 50000
  out.add(base); out.add(base + 50000); out.add(base + 100000)
  for (const step of [500000, 1000000]) out.add(Math.ceil(amount / step) * step)
  for (const v of [100000, 200000, 500000, 1000000]) if (v > amount) out.add(v)
  return [...out].filter(v => v > amount).sort((a, b) => a - b).slice(0, 5)
}
const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL']
const SIZE_WORDS = new Set(SIZE_ORDER.map(s => s.toLowerCase()))
// "Black / M" punya size "m": varian dipecah per kata supaya pencarian "hoodie m" ketemu
const hasSize = (variant, w) => String(variant || '').toLowerCase().split(/[\s/]+/).includes(w)

// "10%" -> persen dari base, "25000" / "25.000" -> rupiah. Dibatasi 0..base.
function parseDiscount(text, base) {
  const s = String(text || '').trim()
  if (!s) return 0
  const v = s.endsWith('%') ? Math.round(base * Number(s.slice(0, -1).replace(',', '.')) / 100) : Number(s.replace(/[^\d]/g, ''))
  return Number.isFinite(v) ? Math.min(Math.max(v, 0), base) : 0
}
const num = (s) => Number(String(s || '').replace(/[^\d]/g, '')) || 0
// nama tampilan di kasir: merek tidak perlu diulang di setiap kartu
const shortName = (n) => String(n || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/^\s*(?:MIRACLE\s*[x×]\s*)?PREFACE\s*-\s*/i, '').replace(/^\s*(?:MIRACLE\s*[x×]\s*)?PREFACE\s*$/i, '').replace(/\s+(?:MIRACLE\s*[x×]\s*)?PREFACE\s*$/i, '').trim()
const initials = (n) => shortName(n).split(/[\s·-]+/).filter(Boolean).slice(-2).map(w => w[0]).join('').toUpperCase()
const lineName = (n) => shortName(n).split('·').pop().trim()
const digits = (s) => String(s || '').replace(/\D/g, '')
const MAX_HELD = 5

export default function PosCashier() {
  const { eventId } = useParams()
  const navigate = useNavigate()
  const { user, hasPermission, signOut } = useAuth()
  const allowed = hasPermission('pos.manage') || hasPermission('pos.sell')
  const canSettings = hasPermission('pos.manage') || hasPermission('pos.settings')

  const [catalog, setCatalog] = useState(null)      // { event, generatedAt, items }
  const [catalogError, setCatalogError] = useState(null)
  const [imgs, setImgs] = useState({})              // productId -> blob URL
  const [shift, setShift] = useState(undefined)     // undefined = memuat, null = belum buka
  const [device, setDevice] = useState('')
  const [settings, setSettings] = useState({ ...DEFAULT_RECEIPT, autoPrint: true })
  const [cart, setCart] = useState([])              // { skuId, productId, code, name, variant, listPrice, unitPrice, qty, discountText }
  const [orderDiscountText, setOrderDiscountText] = useState('')
  const [discountNote, setDiscountNote] = useState('')
  const [scan, setScan] = useState('')
  const [category, setCategory] = useState('')
  const [sizeFor, setSizeFor] = useState(null)      // produk yang sedang dipilih size-nya
  const [editLine, setEditLine] = useState(null)    // skuId baris keranjang yang dibuka
  const [modal, setModal] = useState(null)          // 'pay' | 'done' | 'history' | 'settings' | 'close' | 'queue' | 'discount'
  const [lastOrder, setLastOrder] = useState(null)
  const [sync, setSync] = useState({ pending: 0, failed: 0, online: navigator.onLine })
  const [orders, setOrders] = useState({ queue: [], sent: [] })
  const [lastAdd, setLastAdd] = useState(null)      // { skuId, at } untuk sorotan di layar pelanggan
  const [payPreview, setPayPreview] = useState(null) // pilihan di layar bayar, dikirim ke layar pelanggan
  const [qrisPayload, setQrisPayload] = useState(null) // teks QRIS statis laptop ini (untuk QR bernominal)
  useEffect(() => {
    const load = () => loadQrisPayload({ onlyEnabled: true }).then(setQrisPayload).catch(() => setQrisPayload(null))
    load()
    window.addEventListener(QRIS_CHANGED, load)
    return () => window.removeEventListener(QRIS_CHANGED, load)
  }, [])
  const [held, setHeld] = useState([])              // keranjang yang ditahan (maks MAX_HELD)
  const scanRef = useRef(null)
  const [scannerOn, setScannerOn] = useState(false) // scanner USB (HID) terhubung: kolom scan selalu fokus
  const keyGap = useRef({ at: 0, slow: false })      // deteksi ketikan cepat scanner vs ketikan manual

  const refreshOrders = useCallback(async () => {
    const [queue, sent] = await Promise.all([allItems('queue'), allItems('sent')])
    const mine = (o) => String(o.eventId) === String(eventId)
    setOrders({ queue: queue.filter(mine), sent: sent.filter(mine) })
  }, [eventId])

  // ── Katalog: online -> simpan + unduh foto; offline -> pakai simpanan ────────
  const loadCatalog = useCallback(async (silent) => {
    try {
      const { data } = await posHttp.get(`/pos/events/${eventId}/catalog`)
      await setItem('kv', `catalog:${eventId}`, data)
      setCatalog(data); setCatalogError(null)
      setImgs(await loadCachedImages(data.items))
      cacheImages(data.items).then(setImgs)
      if (!silent) toast.success(`Katalog diperbarui (${data.items.length} SKU)`)
    } catch (err) {
      const cached = await getItem('kv', `catalog:${eventId}`)
      if (cached) {
        setCatalog(cached); setImgs(await loadCachedImages(cached.items))
        if (!silent) toast('Offline: memakai katalog tersimpan', { icon: '📦' })
      } else setCatalogError(err.response?.data?.message || 'Katalog belum tersimpan di laptop ini. Sambungkan internet sekali untuk mengunduh katalog.')
    }
  }, [eventId])

  useEffect(() => {
    if (!allowed) return
    deviceId().then(setDevice)
    getItem('kv', 'receiptSettings').then(s => s && setSettings(v => ({ ...v, ...s })))
    getItem('kv', `shift:${eventId}`).then(s => setShift(s || null))
    getItem('kv', `held:${eventId}`).then(h => setHeld(h || []))
    getItem('kv', 'scannerConnected').then(v => setScannerOn(!!v))
    requestPersistence().finally(() => { loadCatalog(true); refreshOrders() })
    const stop = startAutoSync()
    const off = onSyncChange((st) => { setSync(st); refreshOrders() })
    syncState().then(setSync)
    const net = () => setSync(s => ({ ...s, online: navigator.onLine }))
    window.addEventListener('online', net); window.addEventListener('offline', net)
    return () => { stop(); off(); window.removeEventListener('online', net); window.removeEventListener('offline', net) }
  }, [allowed, eventId, loadCatalog, refreshOrders])

  // Peringatan sebelum menutup tab kalau masih ada transaksi belum terkirim
  useEffect(() => {
    const h = (e) => { if (sync.pending) { e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [sync.pending])

  const focusScan = useCallback(() => setTimeout(() => scanRef.current?.focus(), 0), [])
  useEffect(() => { if (!modal && !sizeFor) focusScan() }, [modal, sizeFor, focusScan])
  // Scanner terhubung: kolom scan direbut kembali setiap kali lepas fokus (kecuali ada jendela terbuka)
  useEffect(() => {
    if (!scannerOn || modal || sizeFor) return
    const input = scanRef.current
    if (!input) return
    const onBlur = () => requestAnimationFrame(() => {
      const el = document.activeElement
      if (!el || el === document.body || el.tagName === 'BUTTON') input.focus()
    })
    input.addEventListener('blur', onBlur)
    return () => input.removeEventListener('blur', onBlur)
  }, [scannerOn, modal, sizeFor, catalog, shift])
  const toggleScanner = () => {
    const on = !scannerOn
    setScannerOn(on); setItem('kv', 'scannerConnected', on)
    if (on) { toast.success('Scanner terhubung — langsung scan barcode produk', { icon: '🔌' }); focusScan() }
    else toast('Scanner diputus', { icon: '🔌' })
  }

  // ── Stok tampil = stok katalog - penjualan yang belum ada di server saat katalog dibuat ──
  const soldLocal = useMemo(() => {
    const m = {}
    const gen = catalog?.generatedAt || ''
    for (const o of [...orders.queue, ...orders.sent.filter(o => (o.sentAt || '') > gen)]) {
      for (const i of o.items) m[i.ProductSKUId] = (m[i.ProductSKUId] || 0) + i.qty
    }
    return m
  }, [orders, catalog])
  const skuById = useMemo(() => new Map((catalog?.items ?? []).map(i => [i.skuId, i])), [catalog])
  const byCode = useMemo(() => new Map((catalog?.items ?? []).map(i => [String(i.code).toLowerCase(), i])), [catalog])
  const inCart = (skuId) => cart.find(l => l.skuId === skuId)?.qty || 0
  const stockOf = (skuId) => (skuById.get(skuId)?.stock ?? 0) - (soldLocal[skuId] || 0) - inCart(skuId)
  // Stok gudang cadangan event (sewa / truck). Penjualan di luar stok booth membuat booth minus;
  // minus itu diambil dari cadangan, jadi sisa cadangan = total cadangan + minus booth.
  const backupWh = catalog?.event?.backupWarehouses ?? []
  // Gudang event untuk Cek stok: booth + cadangan, disaring sesuai pengaturan kasir (kosong = semua)
  const eventPlaces = useMemo(() => catalog ? [{ id: 'BOOTH', name: catalog.event.warehouseName ? `${catalog.event.warehouseName} (booth)` : 'Gudang booth' }, ...(catalog.event.backupWarehouses ?? [])] : [], [catalog])
  const peekPlaces = eventPlaces.filter(w => !settings.peekWarehouses?.length || settings.peekWarehouses.includes(w.id))
  const [peekAt, setPeekAt] = useState(null)        // gudang yang dipilih dari menu Cek stok (null = semua)
  const backupOf = (skuId) => {
    const b = skuById.get(skuId)?.backupStock
    if (!b || !backupWh.length) return null
    const total = backupWh.reduce((s, w) => s + (b[w.id] || 0), 0)
    return { where: backupWh.filter(w => b[w.id] > 0).map(w => `${w.name} ${b[w.id]}`).join(' · '), left: total + Math.min(stockOf(skuId), 0) }
  }

  // Produk = kumpulan SKU (size) dengan foto & nama yang sama
  const products = useMemo(() => {
    const map = new Map()
    for (const it of catalog?.items ?? []) {
      if (!map.has(it.productId)) map.set(it.productId, { productId: it.productId, name: it.name, imageUrl: it.imageUrl, category: it.category, price: it.price, skus: [] })
      map.get(it.productId).skus.push(it)
    }
    for (const p of map.values()) {
      p.skus.sort((a, b) => SIZE_ORDER.indexOf(a.variant) - SIZE_ORDER.indexOf(b.variant))
      p.price = Math.min(...p.skus.map(s => s.price))
      // harga normal (dicoret) kalau artikel ini sedang promo di event
      const normals = p.skus.filter(s => s.normalPrice).map(s => s.normalPrice)
      p.normalPrice = normals.length ? Math.min(...normals) : null
    }
    return [...map.values()]
  }, [catalog])
  const categories = useMemo(() => [...new Set(products.map(p => p.category).filter(Boolean))].sort(), [products])

  // Filter grid: kategori + pencarian per kata ("tshirt queen m"); kata size dicocokkan ke size-nya
  const visible = useMemo(() => {
    const words = scan.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return products.filter(p => {
      if (category && p.category !== category) return false
      if (!words.length) return true
      const hay = `${p.name} ${p.skus.map(s => s.code).join(' ')}`.toLowerCase()
      return words.every(w => SIZE_WORDS.has(w)
        ? p.skus.some(s => hasSize(s.variant, w))
        : hay.includes(w))
    })
  }, [products, category, scan])

  // ── Keranjang ───────────────────────────────────────────────────────────
  // batas beli per orang dari pengaturan event
  const limit = catalog?.event?.purchaseLimit
  const blockedByLimit = (it) => {
    if (!isLimited(limit, it.productId) || (limitedNet(limit, cart)[limitKey(limit, it.productId, it.skuId)] || 0) + 1 <= limit.qty) return false
    toast.error(`Batas beli: maks ${limit.qty} pcs ${shortName(it.name)}${limit.per === 'SKU' && it.variant ? ` size ${it.variant}` : ''} per orang`)
    return true
  }
  const addSku = (it) => {
    if (blockedByLimit(it)) return
    if (stockOf(it.skuId) <= 0) {
      const bk = backupOf(it.skuId)
      if (bk?.left > 0) toast(`Habis di booth — ada di ${bk.where}. Pilih "Ambil nanti" saat bayar.`, { icon: '📦', duration: 5000 })
      else toast(`Stok sistem ${it.code} habis — tetap dijual & ditandai untuk dicek.`, { icon: '⚠️' })
    }
    setLastAdd({ skuId: it.skuId, at: Date.now() })
    setCart(c => {
      const ex = c.find(l => l.skuId === it.skuId)
      if (ex) return c.map(l => l.skuId === it.skuId ? { ...l, qty: l.qty + 1 } : l)
      return [...c, { skuId: it.skuId, productId: it.productId, code: it.code, name: it.name, variant: it.variant, listPrice: it.normalPrice ?? it.price, unitPrice: it.price, qty: 1, discountText: '' }]
    })
  }
  const pickProduct = (p) => {
    if (p.skus.length === 1) { addSku(p.skus[0]); focusScan() } else setSizeFor(p)
  }
  // Ketikan scanner: semua karakter masuk < 50 ms. Satu jeda lebih lama = diketik manual.
  const onScanKey = (e) => {
    if (e.key.length !== 1) return
    const now = Date.now(), g = keyGap.current
    if (!scan) g.slow = false
    else if (now - g.at > 50) g.slow = true
    g.at = now
  }
  const onScanEnter = () => {
    const q = scan.trim()
    if (!q) { if (hasItems) setModal('pay'); return }
    const fromScanner = !keyGap.current.slow && q.length > 2
    const hit = byCode.get(q.toLowerCase()) || byCode.get(q.replace(/\s+/g, '').toLowerCase())
    if (hit) { addSku(hit); setScan(''); return }
    if (fromScanner) { toast.error(`Barcode "${q}" tidak ada di katalog event ini. Perbarui katalog kalau SKU-nya baru.`, { duration: 5000 }); setScan(''); return }
    if (visible.length === 1) { pickProduct(visible[0]); setScan(''); return }
    if (!visible.length) { toast.error(`"${q}" tidak ada di katalog`); setScan(''); return }
    toast(`${visible.length} produk cocok dengan "${q}" — pilih di daftar`, { icon: '🔎' })
  }
  const updateLine = (skuId, patch) => setCart(c => c.map(l => l.skuId === skuId ? { ...l, ...patch } : l))
  const removeLine = (skuId) => setCart(c => c.filter(l => l.skuId !== skuId))
  const clearCart = () => { setCart([]); setOrderDiscountText(''); setDiscountNote(''); setEditLine(null) }
  const hasItems = cart.length > 0

  const totals = useMemo(() => {
    const lines = cart.map(l => {
      const gross = l.qty * l.unitPrice
      const discount = parseDiscount(l.discountText, gross)
      return { ...l, gross, discount, lineTotal: gross - discount }
    })
    const subtotal = lines.reduce((s, l) => s + l.gross, 0)
    const itemDiscount = lines.reduce((s, l) => s + l.discount, 0)
    const orderDiscount = parseDiscount(orderDiscountText, subtotal - itemDiscount)
    return {
      lines, subtotal, itemDiscount, orderDiscount,
      total: subtotal - itemDiscount - orderDiscount, pcs: lines.reduce((s, l) => s + l.qty, 0),
    }
  }, [cart, orderDiscountText])

  // ── Tahan keranjang: pembeli masih mencoba / ambil size lain, kasir lanjut melayani yang lain ──
  const saveHeld = useCallback((list) => { setHeld(list); setItem('kv', `held:${eventId}`, list) }, [eventId])
  const snapshot = useCallback(() => ({
    id: Date.now(), at: new Date().toISOString(), cart, orderDiscountText, discountNote, pcs: totals.pcs, total: totals.total,
  }), [cart, orderDiscountText, discountNote, totals])
  const holdCart = useCallback(() => {
    if (!cart.length) return
    if (held.length >= MAX_HELD) { toast.error(`Maksimal ${MAX_HELD} keranjang ditahan — lanjutkan salah satu dulu`); return }
    saveHeld([...held, snapshot()])
    clearCart(); setLastAdd(null); focusScan()
    toast.success('Keranjang ditahan')
  }, [cart.length, held, saveHeld, snapshot, focusScan])
  const resumeHeld = (h) => {
    // keranjang yang sedang aktif ditukar posisinya dengan yang dilanjutkan
    saveHeld([...held.filter(x => x.id !== h.id), ...(hasItems ? [snapshot()] : [])])
    setCart(h.cart)
    setOrderDiscountText(h.orderDiscountText || ''); setDiscountNote(h.discountNote || ''); setEditLine(null)
    focusScan()
  }
  const dropHeld = (h) => saveHeld(held.filter(x => x.id !== h.id))

  // ── Layar pelanggan: kirim keadaan terbaru ke jendela kedua ──────────────
  // QR QRIS dengan nominal bagian QRIS (bayar campur: hanya porsi QRIS-nya)
  const withQris = (p) => {
    const q = p?.qrisAmount > 0 && qrisPayload ? toDynamic(qrisPayload, p.qrisAmount) : null
    return q ? { ...p, qrisPayload: q } : p
  }
  useEffect(() => {
    if (!catalog) return
    if (modal === 'done' && lastOrder) {
      publishDisplay(eventId, { phase: 'done', done: {
        customerName: lastOrder.customerName, total: lastOrder.total, change: lastOrder.change,
        fulfillment: lastOrder.fulfillment, pickupCode: lastOrder.pickupCode,
      } })
      return
    }
    if (!cart.length) { publishDisplay(eventId, { phase: 'idle' }); return }
    publishDisplay(eventId, {
      phase: modal === 'pay' ? 'pay' : 'cart',
      lines: totals.lines.map(l => ({ skuId: l.skuId, productId: l.productId, name: l.name, variant: l.variant, qty: l.qty, listPrice: l.listPrice, unitPrice: l.unitPrice, discount: l.discount, lineTotal: l.lineTotal })),
      subtotal: totals.subtotal, discount: totals.itemDiscount + totals.orderDiscount, total: totals.total, pcs: totals.pcs,
      lastSku: lastAdd?.skuId, lastAt: lastAdd?.at,
      pay: modal === 'pay' ? withQris(payPreview || { methods: ['CASH'], fulfillment: 'NOW' }) : null,
    })
  }, [catalog, eventId, cart.length, totals, modal, lastOrder, lastAdd, payPreview, qrisPayload]) // eslint-disable-line react-hooks/exhaustive-deps

  const openDisplay = async () => {
    if (!(await openDisplayWindow(eventId))) toast.error('Jendela diblokir browser — izinkan pop-up untuk situs ini')
  }
  // iPad / perangkat lain: relay lewat server; kode yang pernah dipakai di laptop ini dilanjutkan otomatis
  const [remote, setRemote] = useState(null) // { code, online, viewers, error }
  useEffect(() => {
    resumeRemote(eventId, setRemote)
    return () => stopRemote(false)
  }, [eventId])
  // layar eksternal / iPad baru dicolok -> tawarkan buka layar pelanggan di sana
  useEffect(() => onScreensChange((extended) => {
    if (extended) toast((t) => (
      <span className="flex items-center gap-3">Layar kedua terdeteksi
        <button className="btn-primary text-xs" onClick={() => { toast.dismiss(t.id); openDisplay() }}>Buka layar pelanggan</button>
      </span>
    ), { duration: 15000, icon: '🖥️' })
  }), []) // eslint-disable-line react-hooks/exhaustive-deps

  const printOrder = (order, copies) => printReceipt(orderPrintHtml(order, { event: catalog?.event, settings, cashierName: user?.name }, copies))

  // ── Bayar ───────────────────────────────────────────────────────────────
  const finishOrder = async ({ payments, cashReceived, customerName, customerPhone, fulfillment }) => {
    const seq = await nextSeq(eventId)
    const order = {
      clientOrderId: `${device}-${eventId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      orderNumber: `E${eventId}-${device}-${String(seq).padStart(4, '0')}`,
      // nomor ambil pendek untuk dipanggil/dicari: 2 huruf laptop + urutan
      pickupCode: fulfillment === 'LATER' ? `${device.slice(-2)}-${String(seq).padStart(3, '0')}` : null,
      eventId: Number(eventId), shiftId: shift?.id ?? null,
      soldAt: new Date().toISOString(),
      items: totals.lines.map(l => ({ ProductSKUId: l.skuId, productId: l.productId, qty: l.qty, listPrice: l.listPrice, unitPrice: l.unitPrice, discount: l.discount, name: l.name, variant: l.variant })),
      subtotal: totals.subtotal, itemDiscount: totals.itemDiscount, orderDiscount: totals.orderDiscount, total: totals.total,
      discountNote: discountNote || null,
      customerName: customerName || null, customerPhone: customerPhone || null, fulfillment,
      payments, cashReceived,
      change: cashReceived != null ? cashReceived - payments.filter(p => p.method === 'CASH').reduce((s, p) => s + p.amount, 0) : 0,
    }
    await enqueueOrder(order)
    // struk pelanggan + slip operasional (diserahkan kasir ke tim gudang booth) di setiap transaksi
    if (settings.autoPrint) printOrder(order)
    clearCart(); setPayPreview(null); setLastOrder(order); setModal('done')
    refreshOrders()
  }

  // Batas beli per No. HP: gabungan transaksi di laptop ini (server ikut menandai transaksi dari laptop lain)
  const checkLimit = (phone) => {
    if (!limit?.qty) return null
    const net = limitedNet(limit, cart)
    const names = Object.fromEntries(cart.map(l => [limitKey(limit, l.productId, l.skuId), limit.per === 'SKU' && l.variant ? `${shortName(l.name)} ${l.variant}` : shortName(l.name)]))
    if (limit.perPhone && Object.keys(net).length) {
      const p = digits(phone)
      if (!p) return 'Isi No. HP — produk ini dibatasi per orang'
      for (const o of [...orders.queue, ...orders.sent.filter(x => !isVoided(x))]) {
        if (digits(o.customerPhone) !== p) continue
        for (const i of o.items) {
          const k = limitKey(limit, i.productId ?? skuById.get(i.ProductSKUId)?.productId, i.ProductSKUId)
          if (net[k] != null) net[k] += i.qty
        }
      }
    }
    const over = Object.entries(net).find(([, q]) => q > limit.qty)
    return over ? `${names[over[0]]}: sudah ${over[1]} pcs untuk No. HP ini (maks ${limit.qty})` : null
  }

  // Shortcut: F2 = bayar, F4 = tahan keranjang, Esc = tutup. Ketikan/scan saat tidak ada kolom aktif diarahkan ke kolom scan.
  useEffect(() => {
    const h = (e) => {
      if (e.key === 'F2' && hasItems && !modal) { e.preventDefault(); setModal('pay') }
      if (e.key === 'F4' && hasItems && !modal) { e.preventDefault(); holdCart() }
      if (e.key === 'F3' && !sizeFor && (!modal || modal === 'stock')) { e.preventDefault(); setPeekAt(null); setModal(modal ? null : 'stock') }
      if (e.key === 'Escape' && (modal || sizeFor)) { if (modal !== 'done') setModal(null); setSizeFor(null) }
      if (e.key === 'Enter' && modal === 'done') { e.preventDefault(); setModal(null) }
      const tag = document.activeElement?.tagName
      if (!modal && !sizeFor && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) scanRef.current?.focus()
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [hasItems, modal, sizeFor, holdCart])

  const back = () => navigate('/pos')
  if (!allowed) return <NoPermission page="Kasir" />
  if (catalogError) return (
    <Screen onBack={back}>
      <div className="max-w-md mx-auto mt-24 bg-white rounded-2xl p-8 text-center space-y-4 shadow-sm">
        <WifiOff className="mx-auto text-slate-400" size={32} />
        <p className="text-slate-700">{catalogError}</p>
        <button className="btn-primary mx-auto" onClick={() => loadCatalog()}><RefreshCw size={14} />Coba lagi</button>
      </div>
    </Screen>
  )
  if (!catalog || shift === undefined) return <Screen onBack={back}><p className="p-10 text-slate-400">Memuat kasir…</p></Screen>
  if (!shift) return (
    <Screen onBack={back} title={catalog.event.name}>
      <OpenShift eventId={eventId} device={device} userName={user?.name} onOpened={async (s) => { await setItem('kv', `shift:${eventId}`, s); setShift(s) }} />
    </Screen>
  )

  const recent = [...orders.queue.map(o => ({ ...o, pending: true })), ...orders.sent].sort((a, b) => b.soldAt.localeCompare(a.soldAt))

  return (
    <Screen onBack={back} title={catalog.event.name}
      right={<>
        <SyncBadge sync={sync} onClick={() => {
          // sesi login habis: transaksi tetap aman di laptop; login ulang lalu kembali ke kasir ini
          if (sync.authError && sync.online) { toast('Login ulang — transaksi yang menunggu tetap tersimpan di laptop ini', { icon: '🔐', duration: 6000 }); signOut(); navigate(`/login?next=${encodeURIComponent(window.location.pathname)}`); return }
          sync.failed ? setModal('queue') : syncQueue()
        }} />
        <IconBtn icon={RefreshCw} label="Perbarui katalog & stok" onClick={() => loadCatalog()} />
        <IconBtn icon={Monitor} label="Buka layar pelanggan (monitor / iPad)" onClick={() => setModal('display')} text="Layar pelanggan" />
        {remote && <span title={remote.viewers ? 'iPad tersambung' : 'Belum ada iPad yang tersambung'} className={`-ml-1 mr-1 w-2 h-2 rounded-full ${remote.viewers && remote.online ? 'bg-green-500' : 'bg-amber-400'}`} />}
        <StockMenu places={peekPlaces} products={products} stockOf={stockOf} skuById={skuById} onOpen={(wh) => { setPeekAt(wh); setModal('stock') }} />
        <IconBtn icon={History} label="Riwayat" onClick={() => setModal('history')} text="Riwayat" />
        {canSettings && <IconBtn icon={Settings} label="Pengaturan kasir" onClick={() => setModal('settings')} />}
        <IconBtn icon={LogOut} label="Tutup shift" onClick={() => setModal('close')} text="Tutup shift" />
      </>}>
      <div className="flex h-[calc(100vh-60px)]">
        {/* ── kiri: cari + grid produk ── */}
        <div className="flex-1 min-w-0 flex flex-col">
          <div className="px-5 pt-4 pb-3 space-y-3">
            <div className="relative">
              <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400" />
              <input ref={scanRef} value={scan} onChange={e => setScan(e.target.value)}
                onKeyDown={e => { onScanKey(e); if (e.key === 'Enter') { e.preventDefault(); onScanEnter() } else if (e.key === 'Escape' && scan) { e.stopPropagation(); setScan('') } }}
                className="w-full h-12 pl-11 pr-44 rounded-xl bg-white border border-slate-200 text-[15px] shadow-sm focus:outline-none focus:ring-2 focus:ring-brand/30 focus:border-brand"
                placeholder="Scan barcode atau cari produk / size…" autoFocus />
              <button type="button" onClick={toggleScanner} title={scannerOn ? 'Klik untuk memutus scanner' : 'Sambungkan scanner barcode USB'}
                className={`absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition-colors ${scannerOn ? 'bg-green-50 border-green-300 text-green-700 hover:bg-green-100' : 'bg-white border-slate-200 text-slate-500 hover:border-slate-400 hover:text-slate-700'}`}>
                {scannerOn ? <><span className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />Scanner terhubung</> : <><ScanBarcode size={14} />Hubungkan scanner</>}
              </button>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {['', ...categories].map(c => (
                <button key={c || 'all'} onClick={() => setCategory(c)}
                  className={`shrink-0 px-3.5 py-1.5 rounded-full text-[13px] font-semibold border transition-colors ${category === c ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-600 border-slate-200 hover:border-slate-400'}`}>
                  {c || 'Semua'}
                </button>
              ))}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-5 pb-5">
            {!visible.length ? <p className="text-center text-slate-400 mt-16">Tidak ada produk yang cocok dengan "{scan}"</p> : (
              <div className="grid gap-3 grid-cols-[repeat(auto-fill,minmax(168px,1fr))]">
                {visible.map(p => {
                  const stock = p.skus.reduce((s, k) => s + Math.max(stockOf(k.skuId), 0), 0)
                  // habis di booth: tampilkan sisa di gudang cadangan (bisa dijual sebagai ambil nanti)
                  const elsewhere = stock > 0 ? 0 : p.skus.reduce((s, k) => s + Math.max(backupOf(k.skuId)?.left || 0, 0), 0)
                  return (
                    <button key={p.productId} onClick={() => pickProduct(p)}
                      className="group text-left bg-white rounded-2xl border border-slate-200 overflow-hidden hover:border-slate-400 hover:shadow-md active:scale-[.98] transition-all">
                      <div className="relative aspect-square bg-slate-100">
                        {imgs[p.productId]
                          ? <img src={imgs[p.productId]} alt="" className="w-full h-full object-cover" />
                          : <div className="w-full h-full flex items-center justify-center p-3 text-center text-lg font-black tracking-wide text-slate-300 uppercase break-words">{lineName(p.name)}</div>}
                        {stock <= 0 && <span className="absolute inset-0 bg-white/70 flex items-center justify-center text-xs font-bold text-slate-600 tracking-widest">{elsewhere ? 'HABIS DI BOOTH' : 'STOK HABIS'}</span>}
                        {p.skus.length > 1 && (
                          <span className="absolute bottom-2 left-2 right-2 flex flex-wrap gap-1">
                            {p.skus.map(k => (
                              <span key={k.skuId} className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${stockOf(k.skuId) > 0 ? 'bg-white/90 text-slate-800' : backupOf(k.skuId)?.left > 0 ? 'bg-amber-100/90 text-amber-800' : 'bg-white/60 text-slate-400 line-through'}`}>{k.variant}</span>
                            ))}
                          </span>
                        )}
                      </div>
                      <div className="p-3">
                        <p className="text-[13px] font-semibold text-slate-800 leading-snug line-clamp-2 min-h-[2.4em]">{shortName(p.name)}</p>
                        <div className="flex items-baseline justify-between mt-1.5">
                          <span className="whitespace-nowrap">
                            <span className={`text-[14px] font-bold ${p.normalPrice ? 'text-rose-600' : 'text-slate-900'}`}>{rp(p.price)}</span>
                            {p.normalPrice && <span className="ml-1 text-[11px] text-slate-400 line-through">{rp(p.normalPrice)}</span>}
                          </span>
                          {elsewhere
                            ? <span className="text-[11px] font-semibold text-amber-700 whitespace-nowrap" title="Stok di gudang cadangan">cadangan {elsewhere}</span>
                            : <span className="text-[11px] text-slate-400">stok {stock}</span>}
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* ── kanan: pesanan ── */}
        <aside className="w-[400px] shrink-0 bg-white border-l border-slate-200 flex flex-col">
          <div className="px-5 py-4 flex items-center justify-between border-b border-slate-100">
            <div>
              <p className="font-bold text-slate-900">Pesanan</p>
              <p className="text-xs text-slate-400">{totals.pcs} item · {cart.length} produk</p>
            </div>
            {hasItems && (
              <div className="flex items-center gap-3">
                <button className="text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center gap-1" onClick={holdCart} title="Tahan keranjang (F4)"><PauseCircle size={13} />Tahan</button>
                <button className="text-xs font-semibold text-slate-400 hover:text-danger" onClick={clearCart}>Kosongkan</button>
              </div>
            )}
          </div>
          {!!held.length && (
            <div className="px-3 py-2 border-b border-slate-100 bg-amber-50/60 flex gap-1.5 overflow-x-auto">
              {held.map((h, i) => (
                <div key={h.id} className="shrink-0 flex items-center rounded-lg border border-amber-200 bg-white text-xs">
                  <button className="pl-2.5 pr-1.5 py-1.5 text-left" onClick={() => resumeHeld(h)}
                    title={h.cart.map(l => `${l.qty}× ${shortName(l.name)} ${l.variant || ''}`).join('\n')}>
                    <span className="font-bold text-slate-800">Ditahan {i + 1}</span>
                    <span className="text-slate-500"> · {h.pcs} pcs · {new Date(h.at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</span>
                  </button>
                  <button className="px-1.5 text-slate-300 hover:text-danger" title="Hapus keranjang ditahan" onClick={() => dropHeld(h)}><X size={12} /></button>
                </div>
              ))}
            </div>
          )}

          <div className="flex-1 overflow-y-auto">
            {!cart.length ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-8 text-slate-400">
                <ShoppingBag size={36} className="mb-3 text-slate-300" />
                <p className="font-semibold text-slate-500">Belum ada barang</p>
                <p className="text-sm">Scan barcode atau klik produk di kiri.</p>
              </div>
            ) : totals.lines.map(l => (
              <div key={l.skuId} className="px-5 py-3 border-b border-slate-100">
                <div className="flex gap-3">
                  <div className="w-12 h-12 rounded-lg bg-slate-100 overflow-hidden shrink-0 flex items-center justify-center text-xs font-black text-slate-300">
                    {imgs[l.productId] ? <img src={imgs[l.productId]} alt="" className="w-full h-full object-cover" /> : initials(l.name)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <button className="block text-left w-full" onClick={() => setEditLine(editLine === l.skuId ? null : l.skuId)}>
                      <p className="text-[13px] font-semibold text-slate-800 truncate">{shortName(l.name)}</p>
                      <p className="text-xs text-slate-500">
                        {l.variant && <span className="inline-block px-1.5 rounded border border-slate-300 font-bold text-slate-700 mr-1.5">{l.variant}</span>}
                        {rp(l.unitPrice)}{l.unitPrice !== l.listPrice && <span className="text-amber-600"> (normal <s>{rp(l.listPrice)}</s>)</span>}
                        {l.discount > 0 && <span className="text-emerald-600"> · diskon {rp(l.discount)}</span>}
                      </p>
                    </button>
                    <div className="flex items-center justify-between mt-2">
                      <div className="flex items-center rounded-lg border border-slate-200">
                        <button className="w-8 h-8 flex items-center justify-center text-slate-500 hover:bg-slate-50" onClick={() => l.qty > 1 ? updateLine(l.skuId, { qty: l.qty - 1 }) : removeLine(l.skuId)}>{l.qty > 1 ? <Minus size={14} /> : <Trash2 size={14} />}</button>
                        <span className="w-8 text-center font-bold text-sm">{l.qty}</span>
                        <button className="w-8 h-8 flex items-center justify-center text-slate-500 hover:bg-slate-50" onClick={() => !blockedByLimit(l) && updateLine(l.skuId, { qty: l.qty + 1 })}><Plus size={14} /></button>
                      </div>
                      <div className="flex items-center gap-2">
                        <button onClick={() => setEditLine(editLine === l.skuId ? null : l.skuId)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors ${
                            editLine === l.skuId || l.discount > 0 ? 'border-emerald-300 bg-emerald-50 text-emerald-700' : 'border-slate-200 text-slate-500 hover:border-slate-400'}`}>
                          <Tag size={11} />{l.discount > 0 ? `-${rp(l.discount)}` : 'Diskon'}
                        </button>
                        <span className="font-bold text-slate-900">{rp(l.lineTotal)}</span>
                      </div>
                    </div>
                    {editLine === l.skuId && (
                      <div className="grid grid-cols-2 gap-2 mt-3 p-2.5 rounded-lg bg-slate-50">
                        <div className="col-span-2 flex gap-1.5">
                          {['10%', '20%', '30%', '50%'].map(v => (
                            <button key={v} onClick={() => updateLine(l.skuId, { discountText: l.discountText === v ? '' : v })}
                              className={`flex-1 py-1 rounded-md text-xs font-semibold border ${l.discountText === v ? 'bg-slate-900 text-white border-slate-900' : 'bg-white border-slate-200 text-slate-600'}`}>{v}</button>
                          ))}
                        </div>
                        <label className="text-[11px] text-slate-500">Harga satuan
                          <input className="input mt-1 py-1.5 text-right" value={l.unitPrice.toLocaleString('id-ID')} onChange={e => updateLine(l.skuId, { unitPrice: num(e.target.value) })} /></label>
                        <label className="text-[11px] text-slate-500">Diskon (Rp / %)
                          <input className="input mt-1 py-1.5 text-right" value={l.discountText} placeholder="0" onChange={e => updateLine(l.skuId, { discountText: e.target.value })} /></label>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="border-t border-slate-200 px-5 py-4 space-y-2 bg-slate-50/60">
            <Line label="Subtotal" value={rp(totals.subtotal)} />
            {totals.itemDiscount > 0 && <Line label="Diskon item" value={`-${rp(totals.itemDiscount)}`} />}
            {totals.orderDiscount > 0
              ? <Line label={<button className="underline decoration-dotted" onClick={() => setModal('discount')}>Diskon transaksi</button>} value={`-${rp(totals.orderDiscount)}`} />
              : <button disabled={!cart.length} onClick={() => setModal('discount')} className="text-xs font-semibold text-brand inline-flex items-center gap-1 disabled:opacity-40"><Tag size={12} />Tambah diskon transaksi</button>}
            {limit?.qty > 0 && <p className="text-[11px] text-slate-400">Batas beli: maks {limit.qty} pcs {limit.per === 'SKU' ? 'per size' : 'per artikel'}{limit.productIds?.length ? ' (produk tertentu)' : ''}{limit.perPhone ? ' · per No. HP' : ''}</p>}
            <div className="flex items-end justify-between pt-2">
              <span className="text-sm font-semibold text-slate-500">Total</span>
              <span className="text-3xl font-black tracking-tight text-slate-900">{rp(totals.total)}</span>
            </div>
            <button className="w-full h-14 rounded-xl bg-brand text-white text-lg font-bold shadow-sm hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed"
              disabled={!hasItems} onClick={() => setModal('pay')}>Bayar <span className="text-sm font-medium opacity-70">(F2)</span></button>
            <p className="text-[11px] text-slate-400 text-center">Laptop {device} · shift #{shift.id} · {user?.name}</p>
          </div>
        </aside>
      </div>

      {sizeFor && <SizePicker product={sizeFor} img={imgs[sizeFor.productId]} stockOf={stockOf} backupOf={backupOf} onClose={() => setSizeFor(null)}
        onPick={(sku) => { addSku(sku); setSizeFor(null) }} />}
      {modal === 'discount' && (
        <Modal open onClose={() => setModal(null)} title="Diskon transaksi" size="sm">
          <div className="space-y-3">
            <div className="flex gap-2">{['5%', '10%', '15%', '20%'].map(v => <button key={v} className="btn-secondary flex-1 justify-center" onClick={() => setOrderDiscountText(v)}>{v}</button>)}</div>
            <label className="label">Nominal (Rp) atau persen</label>
            <input className="input" autoFocus value={orderDiscountText} onChange={e => setOrderDiscountText(e.target.value)} placeholder="mis. 10% atau 50000" />
            <label className="label">Alasan (opsional)</label>
            <input className="input" value={discountNote} onChange={e => setDiscountNote(e.target.value)} placeholder="mis. promo bundling" />
            <div className="flex gap-2 pt-1">
              <button className="btn-secondary flex-1 justify-center" onClick={() => { setOrderDiscountText(''); setDiscountNote(''); setModal(null) }}>Hapus diskon</button>
              <button className="btn-primary flex-1 justify-center" onClick={() => setModal(null)}>Pakai</button>
            </div>
          </div>
        </Modal>
      )}
      {modal === 'pay' && <PayScreen qrisPayload={qrisPayload} totals={totals} methods={activeMethods(settings)} defaultMethod={settings.defaultMethod} notInBooth={totals.lines.filter(l => stockOf(l.skuId) < 0)} checkLimit={checkLimit} onClose={() => { setModal(null); setPayPreview(null) }} onPay={finishOrder} onPreview={setPayPreview} />}
      {modal === 'done' && lastOrder && <DoneScreen order={lastOrder} onPrint={(c) => printOrder(lastOrder, c)} onNew={() => setModal(null)} />}
      {modal === 'stock' && <StockPeek products={products} imgs={imgs} stockOf={stockOf} skuById={skuById} places={peekPlaces} initial={peekAt}
        onClose={() => setModal(null)} onAdd={(sku) => { addSku(sku); setModal(null); focusScan() }} />}
      {modal === 'history' && <HistoryModal orders={recent} shift={shift} onClose={() => setModal(null)} onPrint={printOrder} onVoided={refreshOrders} />}
      {modal === 'display' && (
        <DisplayModal remote={remote} onClose={() => setModal(null)}
          onLocal={() => { setModal(null); openDisplay() }}
          onPair={async () => { try { await pairRemote(eventId, setRemote) } catch (e) { toast.error(e.response?.data?.message || 'Gagal membuat kode — cek internet') } }}
          onNewCode={async () => { try { await pairRemote(eventId, setRemote, { fresh: true }) } catch { toast.error('Gagal membuat kode — cek internet') } }}
          onStop={() => { stopRemote(true); setRemote(null) }} />
      )}
      {modal === 'queue' && (
        <Modal open onClose={() => setModal(null)} title="Transaksi ditolak server" size="lg">
          <p className="text-sm text-slate-500 mb-3">Transaksi ini tetap tersimpan di laptop. Biasanya karena data tidak valid (mis. event belum dibuka). Perbaiki di server lalu klik Kirim ulang.</p>
          <div className="divide-y divide-slate-100 text-sm max-h-[50vh] overflow-auto">
            {orders.queue.filter(o => o.error).map(o => (
              <div key={o.clientOrderId} className="py-2 flex justify-between gap-3">
                <div><p className="font-semibold">{o.orderNumber} · {rp(o.total)}</p><p className="text-xs text-danger">{o.error}</p></div>
                <RemoveQueued order={o} onRemoved={async () => { await delItem('queue', o.clientOrderId); setSync(await syncState()); refreshOrders() }} />
              </div>
            ))}
          </div>
          <button className="btn-primary mt-4" onClick={() => syncQueue()}><RefreshCw size={14} />Kirim ulang</button>
        </Modal>
      )}
      {modal === 'settings' && canSettings && (
        <SettingsModal settings={settings} event={catalog.event} places={eventPlaces} userName={user?.name} onClose={() => setModal(null)}
          onLimitSaved={(purchaseLimit) => setCatalog(c => {
            const next = { ...c, event: { ...c.event, purchaseLimit } }
            setItem('kv', `catalog:${eventId}`, next)
            return next
          })}
          onSave={async (s) => { await setItem('kv', 'receiptSettings', s); setSettings(s); setModal(null) }} />
      )}
      {modal === 'close' && (
        <CloseShift shift={shift} sync={sync} held={held.length} onClose={() => setModal(null)}
          printRecap={(sh, summary, extra) => printReceipt(shiftRecapHtml(sh, summary, { event: catalog.event, settings, cashierName: user?.name, ...extra }))}
          onClosed={async () => { await delItem('kv', `shift:${eventId}`); setShift(null); setModal(null) }} />
      )}
    </Screen>
  )
}

// ── Komponen ────────────────────────────────────────────────────────────────
function Screen({ children, onBack, title, right }) {
  return (
    <div className="min-h-screen bg-[#F4F3F0]">
      <div className="h-[60px] bg-white border-b border-slate-200 flex items-center gap-3 px-5">
        <button className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100" onClick={onBack} title="Kembali ke POS"><ArrowLeft size={18} /></button>
        <div className="w-8 h-8 rounded-lg bg-brand text-white flex items-center justify-center"><Store size={16} /></div>
        <div className="leading-tight min-w-0">
          <p className="font-bold text-slate-900 truncate">{title || 'Kasir'}</p>
          <p className="text-[11px] text-slate-400">Kasir Preface</p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">{right}</div>
      </div>
      {children}
    </div>
  )
}

// Pilih tempat layar pelanggan: jendela di laptop ini (monitor / Sidecar) atau iPad lewat internet (kode 4 digit)
function DisplayModal({ remote, onClose, onLocal, onPair, onNewCode, onStop }) {
  const [busy, setBusy] = useState(false)
  const run = async (fn) => { setBusy(true); try { await fn() } finally { setBusy(false) } }
  const host = window.location.host
  return (
    <Modal open onClose={onClose} title="Layar pelanggan" size="md">
      <div className="space-y-3">
        <button onClick={onLocal} className="w-full text-left rounded-xl border border-slate-200 p-4 hover:border-slate-400 flex gap-3">
          <Laptop size={22} className="text-slate-500 shrink-0 mt-0.5" />
          <span><span className="block font-semibold text-slate-800">Di laptop ini / monitor / Sidecar</span>
            <span className="block text-xs text-slate-500 mt-0.5">Buka jendela layar pelanggan di laptop ini (pindah otomatis ke layar kedua). Tetap jalan tanpa internet.</span></span>
        </button>

        <div className="rounded-xl border border-slate-200 p-4">
          <div className="flex gap-3">
            <Tablet size={22} className="text-slate-500 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-slate-800">iPad / perangkat lain</p>
              <p className="text-xs text-slate-500 mt-0.5">Lewat internet — laptop & iPad harus online. Kasir tetap jalan kalau internet putus, layar iPad menyusul begitu tersambung lagi.</p>
            </div>
          </div>
          {!remote ? (
            <button disabled={busy} className="btn-primary mt-4 w-full justify-center" onClick={() => run(onPair)}><Tablet size={14} />{busy ? 'Membuat kode…' : 'Buat kode untuk iPad'}</button>
          ) : (
            <div className="mt-4">
              <div className="rounded-xl bg-slate-900 text-white text-center py-4">
                <p className="text-[11px] font-semibold tracking-[.3em] text-white/50">KODE LAYAR</p>
                <p className="text-5xl font-black tracking-[.3em] pl-[.3em] tabular-nums">{remote.code}</p>
              </div>
              <ol className="mt-3 text-xs text-slate-600 space-y-1 list-decimal pl-4">
                <li>Di iPad buka <b>{host}/pos/layar</b> (Safari, login akun POS).</li>
                <li>Ketik kode di atas, lalu tap <b>Sambungkan</b>.</li>
              </ol>
              <p className={`mt-3 text-xs font-semibold flex items-center gap-1.5 ${!remote.online ? 'text-danger' : remote.viewers ? 'text-green-600' : 'text-amber-600'}`}>
                <span className={`w-2 h-2 rounded-full ${!remote.online ? 'bg-red-500' : remote.viewers ? 'bg-green-500' : 'bg-amber-400'}`} />
                {!remote.online ? 'Laptop offline — layar iPad belum ter-update' : remote.viewers ? `${remote.viewers} layar tersambung` : 'Menunggu iPad tersambung…'}
              </p>
              {remote.error && <p className="mt-1 text-xs text-danger">{remote.error}</p>}
              <div className="mt-3 flex gap-2">
                <button disabled={busy} className="btn-secondary text-xs" onClick={() => run(onNewCode)}><RefreshCw size={13} />Kode baru</button>
                <button className="btn-secondary text-xs" onClick={onStop}><X size={13} />Putuskan iPad</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function IconBtn({ icon, label, onClick, text }) {
  const Icon = icon
  return (
    <button onClick={onClick} title={label} className="h-9 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[13px] font-semibold text-slate-600 hover:bg-slate-100">
      <Icon size={16} />{text && <span className="hidden xl:inline">{text}</span>}
    </button>
  )
}

const Line = ({ label, value }) => <div className="flex justify-between text-sm"><span className="text-slate-500">{label}</span><span className="font-semibold text-slate-700">{value}</span></div>

function SyncBadge({ sync, onClick }) {
  const off = !sync.online
  const auth = sync.authError && !off
  const cls = sync.failed || auth ? 'bg-red-50 text-danger border-red-200' : off || sync.pending ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'
  const text = auth ? `Sesi habis — login ulang${sync.pending ? ` · ${sync.pending} menunggu` : ''}` : sync.failed ? `${sync.failed} ditolak` : off ? `Offline · ${sync.pending} menunggu` : sync.pending ? `${sync.pending} menunggu` : 'Online'
  return (
    <button onClick={onClick} className={`h-9 text-xs font-semibold px-3 rounded-lg border inline-flex items-center gap-1.5 mr-1 ${cls}`} title="Status kirim transaksi — klik untuk kirim sekarang">
      {off ? <WifiOff size={14} /> : <Wifi size={14} />}{text}
    </button>
  )
}

// ── Cek stok: intip stok booth + gudang cadangan event (data katalog, jalan offline). Hanya baca;
// klik size = masukkan ke keranjang (kalau cuma ada di gudang cadangan, kasir pilih "Ambil nanti" saat bayar).
const peekQty = (stockOf, skuById, k, wh) => wh === 'BOOTH' ? stockOf(k.skuId) : (skuById.get(k.skuId)?.backupStock?.[wh] || 0)
const peekTotal = (products, stockOf, skuById, wh) => products.reduce((s, p) => s + p.skus.reduce((t, k) => t + Math.max(peekQty(stockOf, skuById, k, wh), 0), 0), 0)

// Tombol header "Cek stok": pop up menu berisi gudang-gudang event + total stoknya; pilih gudang -> panel stok
function StockMenu({ places, products, stockOf, skuById, onOpen }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return
    const close = (e) => { if (!ref.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  const pick = (wh) => { setOpen(false); onOpen(wh) }
  return (
    <div className="relative" ref={ref}>
      <IconBtn icon={Boxes} label="Cek stok (F3)" onClick={() => setOpen(o => !o)} text="Cek stok" />
      {open && (
        <div className="absolute right-0 top-11 z-50 w-72 rounded-xl border border-slate-200 bg-white shadow-xl p-1.5">
          <p className="px-2.5 pt-1.5 pb-1 text-[11px] font-semibold text-slate-400 tracking-wide">GUDANG EVENT</p>
          {places.map(w => (
            <button key={w.id} onClick={() => pick(w.id)} className="w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-lg text-left hover:bg-slate-50">
              <span className="text-sm font-semibold text-slate-800 truncate">{w.name}</span>
              <span className="text-xs text-slate-500 tabular-nums whitespace-nowrap">{peekTotal(products, stockOf, skuById, w.id).toLocaleString('id-ID')} pcs</span>
            </button>
          ))}
          <div className="border-t border-slate-100 mt-1 pt-1">
            <button onClick={() => pick(null)} className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-left text-sm font-semibold text-brand hover:bg-slate-50">
              Lihat semua gudang<span className="text-[11px] font-normal text-slate-400">F3</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function StockPeek({ products, imgs, stockOf, skuById, places, initial, onAdd, onClose }) {
  const [q, setQ] = useState('')
  const [only, setOnly] = useState(initial)  // null = semua; 'BOOTH' | id gudang cadangan = hanya yang ada stoknya di sana
  const [hit, setHit] = useState(null)       // skuId hasil scan barcode
  const qtyAt = (k, wh) => peekQty(stockOf, skuById, k, wh)
  const totalAt = (wh) => peekTotal(products, stockOf, skuById, wh)

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const list = products.filter(p => {
    if (only && !p.skus.some(k => qtyAt(k, only) > 0)) return false
    if (!words.length) return true
    const hay = `${p.name} ${p.skus.map(s => s.code).join(' ')}`.toLowerCase()
    return words.every(w => SIZE_WORDS.has(w) ? p.skus.some(s => hasSize(s.variant, w)) : hay.includes(w))
  })
  // scan barcode SKU + Enter -> sorot size-nya
  const onEnter = () => {
    const sku = [...skuById.values()].find(k => String(k.code).toLowerCase() === q.trim().toLowerCase())
    if (sku) { setHit(sku.skuId); setQ(shortName(sku.name)) }
  }
  const cell = (n) => n > 0 ? 'text-slate-900 font-bold' : n < 0 ? 'text-danger font-bold' : 'text-slate-300'

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-6" onClick={onClose}>
      <div className="bg-white rounded-2xl w-full max-w-5xl h-[86vh] flex flex-col overflow-hidden shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-4 px-5 py-4 border-b border-slate-100">
          <div>
            <p className="font-bold text-slate-900">Cek stok</p>
            <p className="text-xs text-slate-400">{places.map(w => w.name).join(' · ')} · klik size untuk masuk keranjang</p>
          </div>
          {/* header kanan: total stok tiap gudang, sekaligus filter */}
          <div className="ml-auto flex items-center gap-2">
            {places.map(w => (
              <button key={w.id} onClick={() => setOnly(only === w.id ? null : w.id)}
                className={`px-3 py-1.5 rounded-xl border text-left transition-colors ${only === w.id ? 'border-slate-900 bg-slate-900 text-white' : w.id === 'BOOTH' ? 'border-slate-200 hover:border-slate-400' : 'border-amber-200 bg-amber-50/60 hover:border-amber-400'}`}>
                <span className={`block text-[11px] ${only === w.id ? 'text-white/70' : 'text-slate-500'}`}>{w.name}</span>
                <span className="block text-sm font-bold tabular-nums">{totalAt(w.id).toLocaleString('id-ID')} pcs</span>
              </button>
            ))}
            <button className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100" onClick={onClose}><X size={18} /></button>
          </div>
        </div>
        <div className="px-5 py-3 border-b border-slate-100">
          <div className="relative">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input className="input pl-9" autoFocus value={q} onChange={e => { setQ(e.target.value); setHit(null) }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); onEnter() } }}
              placeholder="Cari produk / size (mis. hoodie m) atau scan barcode" />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {!list.length && <p className="p-8 text-center text-slate-400">{only ? 'Tidak ada produk dengan stok di gudang ini' : `Tidak ada produk yang cocok dengan "${q}"`}</p>}
          {list.map(p => (
            <div key={p.productId} className="flex gap-4 px-5 py-3">
              <div className="w-20 h-20 rounded-xl bg-slate-100 overflow-hidden shrink-0 flex items-center justify-center text-lg font-black text-slate-300">
                {imgs[p.productId] ? <img src={imgs[p.productId]} alt="" className="w-full h-full object-cover" /> : initials(p.name)}
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-slate-900 truncate">{shortName(p.name)} <span className="text-sm font-normal text-slate-400">{rp(p.price)}{p.normalPrice && <s className="ml-1">{rp(p.normalPrice)}</s>}</span></p>
                <div className="overflow-x-auto mt-1.5">
                  <table className="text-sm tabular-nums">
                    <thead>
                      <tr>
                        <th className="pr-4 text-left text-[11px] font-medium text-slate-400" />
                        {p.skus.map(k => (
                          <th key={k.skuId} className="px-1 pb-1">
                            <button onClick={() => onAdd(k)} title="Masukkan ke keranjang"
                              className={`min-w-[44px] px-2 h-7 rounded-md border text-xs font-bold whitespace-nowrap hover:border-slate-900 hover:bg-slate-900 hover:text-white ${hit === k.skuId ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-300 text-slate-700'}`}>
                              {k.variant || '—'}
                            </button>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {places.map(w => (
                        <tr key={w.id} className={only === w.id ? 'bg-amber-50' : ''}>
                          <td className="pr-4 text-xs text-slate-500 whitespace-nowrap">{w.name}</td>
                          {p.skus.map(k => { const n = qtyAt(k, w.id); return <td key={k.skuId} className={`px-1 text-center ${cell(n)}`}>{n}</td> })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ))}
        </div>
        <p className="px-5 py-2 border-t border-slate-100 text-[11px] text-slate-400">Angka merah (minus) = sudah terjual di booth sebelum ditransfer. Stok gudang cadangan diperbarui saat katalog di-refresh. Esc / F3 untuk tutup.</p>
      </div>
    </div>
  )
}

function SizePicker({ product, img, stockOf, backupOf, onPick, onClose }) {
  const elsewhere = product.skus.map(k => ({ k, st: stockOf(k.skuId), bk: backupOf(k.skuId) })).filter(x => x.st <= 0 && x.bk?.left > 0)
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl w-full max-w-md overflow-hidden shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex gap-4 p-5 border-b border-slate-100">
          <div className="w-20 h-20 rounded-xl bg-slate-100 overflow-hidden shrink-0 flex items-center justify-center text-xl font-black text-slate-300">
            {img ? <img src={img} alt="" className="w-full h-full object-cover" /> : initials(product.name)}
          </div>
          <div className="min-w-0">
            <p className="font-bold text-slate-900 leading-snug">{shortName(product.name)}</p>
            <p className="text-sm text-slate-500 mt-1">{rp(product.price)}{product.normalPrice && <s className="ml-1.5 text-slate-400">{rp(product.normalPrice)}</s>}{product.normalPrice && <span className="ml-1.5 text-[11px] font-bold text-rose-600">PROMO</span>}</p>
            <p className="text-xs text-slate-400 mt-2">Pilih size</p>
          </div>
          <button className="ml-auto self-start text-slate-400" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="grid grid-cols-3 gap-3 p-5">
          {product.skus.map(k => {
            const st = stockOf(k.skuId)
            const bk = st > 0 ? null : backupOf(k.skuId)
            const other = bk?.left > 0
            return (
              <button key={k.skuId} onClick={() => onPick(k)} autoFocus={st > 0}
                className={`h-20 rounded-xl border-2 flex flex-col items-center justify-center transition-colors ${st > 0 ? 'border-slate-200 hover:border-slate-900 hover:bg-slate-50' : other ? 'border-dashed border-amber-300 bg-amber-50/60 text-amber-900 hover:border-amber-500' : 'border-dashed border-slate-200 text-slate-400'}`}>
                <span className="text-2xl font-black">{k.variant || '—'}</span>
                <span className={`text-[11px] ${st > 0 ? 'text-slate-500' : other ? 'text-amber-700 font-semibold' : 'text-danger'}`}>{st > 0 ? `stok ${st}` : other ? `gudang lain ${bk.left}` : 'stok habis'}</span>
              </button>
            )
          })}
        </div>
        {!!elsewhere.length && (
          <div className="mx-5 mb-5 rounded-xl bg-amber-50 px-4 py-3 text-xs text-amber-800 space-y-1">
            <p className="font-semibold">Habis di booth, ada di gudang lain — jual sebagai <b>Ambil nanti</b>:</p>
            {elsewhere.map(({ k, bk }) => <p key={k.skuId}>Size <b>{k.variant || '—'}</b>: {bk.where}</p>)}
          </div>
        )}
      </div>
    </div>
  )
}

function PayScreen({ qrisPayload, totals, methods, defaultMethod, notInBooth = [], checkLimit, onClose, onPay, onPreview }) {
  const total = totals.total
  // total 0 (diskon 100%): tidak ada pembayaran
  const noPay = total <= 0
  const [method, setMethod] = useState(methods.some(m => m.key === defaultMethod) ? defaultMethod : methods[0].key)
  const [split, setSplit] = useState(null)              // null = 1 metode; [{method, amount, reference}] = bayar campur
  const [voucherRef, setVoucherRef] = useState('')      // kode kupon saat seluruh total dibayar 1 kupon
  const hasVoucher = methods.some(m => m.key === 'VOUCHER')
  const [received, setReceived] = useState('')
  const [customer, setCustomer] = useState({ name: '', phone: '' })
  const [fulfillment, setFulfillment] = useState('NOW')
  const [busy, setBusy] = useState(false)

  const rows = noPay ? [{ method: 'CASH', amount: total }] : split || [{ method, amount: total, reference: method === 'VOUCHER' ? voucherRef : '' }]
  const paid = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const cashPart = noPay ? 0 : rows.filter(r => r.method === 'CASH').reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const qrisPart = noPay ? 0 : rows.filter(r => r.method === 'QRIS').reduce((s, r) => s + (Number(r.amount) || 0), 0)
  const qrisCode = qrisPart > 0 && qrisPayload ? toDynamic(qrisPayload, qrisPart) : null
  const recv = received === '' ? cashPart : num(received)
  const change = recv - cashPart
  const limitErr = checkLimit?.(customer.phone)
  const valid = paid === total && (!cashPart || recv >= cashPart) && !limitErr
  const submit = async () => {
    if (!valid || busy) return
    setBusy(true)
    await onPay({
      payments: rows.filter(r => Number(r.amount) > 0).map(r => ({ method: r.method, amount: Number(r.amount), ...(r.method === 'VOUCHER' && String(r.reference || '').trim() ? { reference: String(r.reference).trim() } : {}) })),
      cashReceived: cashPart ? recv : null,
      customerName: customer.name.trim(), customerPhone: customer.phone.trim(), fulfillment,
    })
  }
  useEffect(() => {
    onPreview?.({ methods: noPay ? [] : [...new Set(rows.filter(r => Number(r.amount) > 0).map(r => r.method))], fulfillment, cashReceived: cashPart ? recv : 0, change: cashPart ? change : 0, qrisAmount: qrisPart })
  }, [method, split, received, fulfillment, total]) // eslint-disable-line react-hooks/exhaustive-deps
  // 2 baris: ubah nominal satu baris -> baris lain otomatis sisa total (mis. kupon 100rb -> EDC sisanya)
  const setRow = (i, patch) => setSplit(rs => {
    const next = rs.map((r, j) => j === i ? { ...r, ...patch } : r)
    if ('amount' in patch && next.length === 2) next[1 - i] = { ...next[1 - i], amount: Math.max(total - (Number(patch.amount) || 0), 0) }
    return next
  })
  const otherMethod = (k) => (methods.find(m => m.key !== k && m.key !== 'VOUCHER') || methods.find(m => m.key !== k)).key
  const useVoucher = () => setSplit([{ method: 'VOUCHER', amount: 0, reference: '' }, { method: method === 'VOUCHER' ? otherMethod('VOUCHER') : method, amount: total }])

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-6" onKeyDown={e => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); submit() } }}>
      <div className="bg-white rounded-3xl w-full max-w-4xl h-[min(720px,92vh)] overflow-hidden shadow-2xl flex">
        {/* ringkasan */}
        <div className="w-[300px] shrink-0 bg-slate-50 border-r border-slate-100 p-6 flex flex-col">
          <p className="text-xs font-bold tracking-[.2em] text-slate-400">RINGKASAN</p>
          <div className="flex-1 overflow-y-auto mt-3 space-y-2.5">
            {totals.lines.map(l => (
              <div key={l.skuId} className="flex justify-between gap-2 text-sm">
                <span className="text-slate-600 min-w-0"><b className="text-slate-800">{l.qty}×</b> {shortName(l.name)} {l.variant && <span className="text-slate-400">{l.variant}</span>}</span>
                <span className="font-semibold shrink-0">{(l.lineTotal).toLocaleString('id-ID')}</span>
              </div>
            ))}
          </div>
          <div className="border-t border-slate-200 pt-3 space-y-1 text-sm">
            <Line label="Subtotal" value={rp(totals.subtotal)} />
            {(totals.itemDiscount + totals.orderDiscount) > 0 && <Line label="Diskon" value={`-${rp(totals.itemDiscount + totals.orderDiscount)}`} />}
          </div>
        </div>

        {/* pembayaran */}
        <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex-1 p-7 overflow-y-auto space-y-5">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-sm text-slate-500">Total bayar</p>
              <p className="text-5xl font-black tracking-tight text-slate-900">{rp(total)}</p>
            </div>
            <button className="w-9 h-9 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100" onClick={onClose}><X size={18} /></button>
          </div>

          {noPay ? (
            <div className="rounded-2xl p-4 text-sm bg-slate-50 text-slate-600">Total Rp 0 — tidak ada pembayaran.</div>
          ) : !split ? (
            <div>
              <p className="label">Metode pembayaran</p>
              <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.max(methods.length, 2)}, minmax(0, 1fr))` }}>
                {methods.map(m => (
                  <button key={m.key} onClick={() => setMethod(m.key)}
                    className={`h-[72px] rounded-xl border-2 flex flex-col items-center justify-center gap-1 text-[13px] font-semibold transition-colors ${method === m.key ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 text-slate-600 hover:border-slate-400'}`}>
                    <m.icon size={20} />{m.label}
                  </button>
                ))}
              </div>
              {method === 'VOUCHER' && (
                <input className="input mt-2" value={voucherRef} onChange={e => setVoucherRef(e.target.value)} placeholder="Kode / nomor kupon (opsional, untuk klaim ke penyelenggara)" />
              )}
              <div className="flex gap-4 mt-2">
                {methods.length > 1 && <button className="text-xs font-semibold text-brand" onClick={() => setSplit([{ method, amount: total, reference: method === 'VOUCHER' ? voucherRef : '' }, { method: otherMethod(method), amount: 0, reference: '' }])}>+ Bayar pakai 2 metode</button>}
                {hasVoucher && method !== 'VOUCHER' && <button className="text-xs font-semibold text-brand inline-flex items-center gap-1" onClick={useVoucher}><Ticket size={12} />Pakai kupon event</button>}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="label">Bayar campur</p>
              {split.map((r, i) => (
                <div key={i} className="space-y-1.5">
                  <div className="flex gap-2">
                    <select className="input w-44" value={r.method} onChange={e => setRow(i, { method: e.target.value })}>
                      {methods.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
                    </select>
                    <input className="input flex-1 text-right font-semibold" autoFocus={r.method === 'VOUCHER' && !r.amount} value={Number(r.amount || 0).toLocaleString('id-ID')} onChange={e => setRow(i, { amount: num(e.target.value) })} />
                    <button className="w-10 text-slate-400" onClick={() => split.length > 2 ? setSplit(s => s.filter((_, j) => j !== i)) : setSplit(null)}><X size={16} /></button>
                  </div>
                  {r.method === 'VOUCHER' && (
                    <input className="input py-1.5 text-sm ml-0 w-[calc(100%-3rem)]" value={r.reference || ''} onChange={e => setRow(i, { reference: e.target.value })} placeholder="Kode / nomor kupon (opsional)" />
                  )}
                </div>
              ))}
              <div className="flex gap-4">
                <button className="text-xs font-semibold text-brand" onClick={() => setSplit(s => [...s, { method: otherMethod(''), amount: 0, reference: '' }])}>+ Tambah baris</button>
                {hasVoucher && <button className="text-xs font-semibold text-brand inline-flex items-center gap-1" onClick={() => setSplit(s => [{ method: 'VOUCHER', amount: 0, reference: '' }, ...s])}><Ticket size={12} />Tambah kupon</button>}
              </div>
              {paid !== total && <p className={`text-sm font-semibold ${paid > total ? 'text-danger' : 'text-amber-600'}`}>{paid > total ? `Lebih ${rp(paid - total)}` : `Kurang ${rp(total - paid)}`}</p>}
            </div>
          )}

          {qrisPart > 0 && (
            qrisCode ? (
              <div className="flex items-center gap-4 rounded-2xl border border-slate-200 p-3">
                <div className="bg-white p-1.5 rounded-lg border border-slate-100 shrink-0"><QRCode value={qrisCode} size={112} /></div>
                <div className="text-sm text-slate-600 space-y-1">
                  <p className="font-bold text-slate-800">QRIS {rp(qrisPart)} — nominal sudah terisi</p>
                  <p className="text-xs">Tampil juga di layar pelanggan. Pembeli scan, nominal tidak bisa diubah.</p>
                  <p className="text-xs font-semibold text-amber-700">Selesaikan transaksi hanya setelah notifikasi dana masuk di aplikasi merchant.</p>
                </div>
              </div>
            ) : (
              <p className="text-xs rounded-lg px-3 py-2 bg-amber-50 text-amber-800">QRIS statis: pembeli mengetik nominal {rp(qrisPart)} sendiri. Supaya nominal terisi otomatis, unggah gambar QRIS yang jelas di Pengaturan → QRIS.</p>
            )
          )}

          <div>
            <p className="label">Barang pembeli</p>
            <div className="grid grid-cols-2 gap-2">
              {[['NOW', 'Dibawa sekarang', ShoppingBag, 'Barang langsung diserahkan'], ['LATER', 'Ambil nanti', PackageCheck, 'Disiapkan gudang, diambil nanti']].map(([k, l, icon, d]) => { const Icon = icon; return (
                <button key={k} onClick={() => setFulfillment(k)}
                  className={`p-3 rounded-xl border-2 text-left flex gap-3 items-center transition-colors ${fulfillment === k ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-400'}`}>
                  <Icon size={20} className={fulfillment === k ? 'text-slate-900' : 'text-slate-400'} />
                  <span><span className="block text-sm font-bold text-slate-800">{l}</span><span className="block text-xs text-slate-500">{d}</span></span>
                </button>
              ) })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div><p className="label">Atas nama {fulfillment === 'LATER' ? '' : '(opsional)'}</p>
              <input className="input" value={customer.name} onChange={e => setCustomer(c => ({ ...c, name: e.target.value }))} placeholder="dicetak di struk" /></div>
            <div><p className="label">No. HP {limitErr?.startsWith('Isi') ? '' : '(opsional)'}</p>
              <input className="input" inputMode="tel" value={customer.phone} onChange={e => setCustomer(c => ({ ...c, phone: e.target.value }))} placeholder="untuk konfirmasi, tidak dicetak" /></div>
          </div>
          {fulfillment === 'LATER' && !customer.name.trim() && <p className="text-xs text-amber-600 -mt-3">Isi nama supaya gudang mudah mencocokkan saat pembeli kembali.</p>}
          {!!notInBooth.length && (
            <p className={`text-xs rounded-lg px-3 py-2 -mt-1 ${fulfillment === 'NOW' ? 'bg-red-50 text-danger font-semibold' : 'bg-amber-50 text-amber-800'}`}>
              {notInBooth.map(l => `${shortName(l.name)} ${l.variant || ''}`.trim()).join(', ')} tidak ada di booth
              {fulfillment === 'NOW' ? ' — pilih Ambil nanti kecuali barangnya memang sudah di tangan.' : ' — tim gudang mengambil dari gudang lain, isi No. HP supaya pembeli bisa dihubungi.'}
            </p>
          )}
          {limitErr && <p className="text-sm font-semibold text-danger -mt-2">{limitErr}</p>}
          {cashPart > 0 && (
            <div className="rounded-2xl bg-slate-50 p-4 space-y-3">
              <div className="flex items-end gap-4">
                <div className="flex-1">
                  <p className="label">Uang diterima</p>
                  <input className="input text-2xl font-bold text-right h-14" autoFocus value={received === '' ? '' : num(received).toLocaleString('id-ID')} onChange={e => setReceived(e.target.value)} placeholder={cashPart.toLocaleString('id-ID')} />
                </div>
                <div className="text-right pb-1">
                  <p className="text-xs text-slate-500">Kembalian</p>
                  <p className={`text-3xl font-black ${change < 0 ? 'text-danger' : 'text-emerald-600'}`}>{change < 0 ? 'Kurang' : rp(change)}</p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button className="btn-secondary text-xs" onClick={() => setReceived(String(cashPart))}>Uang pas</button>
                {quickCash(cashPart).map(v => <button key={v} className="btn-secondary text-xs" onClick={() => setReceived(String(v))}>{rp(v)}</button>)}
              </div>
            </div>
          )}


        </div>
        <div className="px-7 py-4 border-t border-slate-100 bg-white">
          <button className="w-full h-14 rounded-xl bg-brand text-white text-lg font-bold hover:brightness-110 disabled:opacity-40" disabled={!valid || busy} onClick={submit} autoFocus={noPay}>
            {busy ? 'Menyimpan…' : noPay ? 'Selesaikan transaksi' : `Selesaikan pembayaran · ${rp(total)}`}
          </button>
          {!valid && !limitErr && <p className="text-xs text-center text-amber-600 mt-1.5">{paid !== total ? 'Jumlah pembayaran belum sama dengan total' : 'Uang diterima kurang dari total tunai'}</p>}
        </div>
        </div>
      </div>
    </div>
  )
}

function DoneScreen({ order, onPrint, onNew }) {
  const later = order.fulfillment === 'LATER'
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-6">
      <div className="bg-white rounded-3xl w-full max-w-lg p-8 text-center shadow-2xl">
        <CheckCircle2 size={56} className="mx-auto text-emerald-500" />
        <p className="mt-3 text-2xl font-black text-slate-900">Pembayaran berhasil</p>
        <p className="text-sm text-slate-500">{order.orderNumber}{order.customerName ? ` · ${order.customerName}` : ''}</p>
        {order.change > 0 && (
          <div className="mt-5 rounded-2xl bg-emerald-50 py-4">
            <p className="text-xs font-semibold text-emerald-700 tracking-wide">KEMBALIAN</p>
            <p className="text-4xl font-black text-emerald-700">{rp(order.change)}</p>
          </div>
        )}
        {later && (
          <div className="mt-4 rounded-2xl bg-slate-900 text-white py-4">
            <p className="text-xs font-semibold tracking-[.25em] opacity-70">AMBIL NANTI · NOMOR AMBIL</p>
            <p className="text-4xl font-black tracking-wider">{order.pickupCode}</p>
            <p className="text-xs opacity-70 mt-1">Slip gudang ikut tercetak — serahkan ke staff gudang</p>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 mt-6">
          <button className="btn-secondary justify-center" onClick={() => onPrint({ customer: true, staff: false })}><Printer size={14} />Struk pelanggan</button>
          <button className="btn-secondary justify-center" onClick={() => onPrint({ customer: false, staff: true })}><Printer size={14} />Copy staff</button>
        </div>
        <button autoFocus className="w-full h-14 mt-3 rounded-xl bg-brand text-white text-lg font-bold hover:brightness-110" onClick={onNew}>Transaksi baru <span className="text-sm font-medium opacity-70">(Enter)</span></button>
      </div>
    </div>
  )
}

// Riwayat transaksi laptop ini (jalan offline): cari / scan struk, detail, cetak ulang, ringkasan shift.
const METHOD_LABEL = Object.fromEntries(METHODS.map(m => [m.key, m.label]))
function HistoryModal({ orders, shift, onClose, onPrint, onVoided }) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(null)
  const [voiding, setVoiding] = useState(null)   // clientOrderId yang sedang dibatalkan
  const status = (o) => o.error ? 'rejected' : o.pending ? 'pending' : 'sent'
  const review = (o) => o.server?.needsReview ? o.server.reviewNote : null

  // ringkasan shift yang sedang buka di laptop ini (transaksi ditolak server & yang dibatalkan tidak dihitung)
  const mine = orders.filter(o => o.shiftId === shift.id && !o.error && !isVoided(o))
  const byMethod = {}
  for (const o of mine) for (const p of o.payments) byMethod[p.method] = (byMethod[p.method] || 0) + p.amount
  const drawer = (shift.openingCash || 0) + (byMethod.CASH || 0)

  const term = q.trim().toLowerCase(), digits = term.replace(/\D/g, '')
  const list = !term ? orders : orders.filter(o =>
    [o.orderNumber, o.pickupCode, o.customerName].some(v => String(v || '').toLowerCase().includes(term))
    || (digits.length >= 3 && String(o.customerPhone || '').replace(/\D/g, '').endsWith(digits)))
  // scan barcode struk = nomor persis + Enter -> langsung buka detailnya
  const onEnter = () => {
    const hit = orders.find(o => o.orderNumber.toLowerCase() === term)
    if (hit) setOpen(hit.clientOrderId)
    else if (list.length === 1) setOpen(list[0].clientOrderId)
  }

  return (
    <Modal open onClose={onClose} title="Riwayat transaksi laptop ini" size="lg">
      <div className="grid grid-cols-4 gap-2 mb-3">
        <Stat label={`Shift #${shift.id} · transaksi`} value={mine.length} />
        <Stat label="Total penjualan" value={rp(mine.reduce((s, o) => s + o.total, 0))} />
        <Stat label="Tunai di laci" value={rp(drawer)} hint={`modal ${rp(shift.openingCash || 0)}`} />
        <Stat label="Non-tunai" value={rp(Object.entries(byMethod).filter(([k]) => k !== 'CASH').reduce((s, [, v]) => s + v, 0))}
          hint={Object.entries(byMethod).filter(([k, v]) => k !== 'CASH' && v).map(([k, v]) => `${METHOD_LABEL[k]} ${v.toLocaleString('id-ID')}`).join(' · ')} />
      </div>
      <div className="relative mb-2">
        <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input className="input pl-9" autoFocus value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); onEnter() } }}
          placeholder="Scan barcode struk, nomor struk / ambil, nama, atau 4 digit No. HP" />
      </div>
      <div className="max-h-[56vh] overflow-auto divide-y divide-slate-100 text-sm">
        {!list.length && <p className="text-slate-400 p-4">{term ? `Tidak ada transaksi yang cocok dengan "${q}"` : 'Belum ada transaksi.'}</p>}
        {list.slice(0, 200).map(o => {
          const st = status(o), isOpen = open === o.clientOrderId, rv = review(o)
          const sold = o.items.filter(i => i.qty > 0), back = o.items.filter(i => i.qty < 0)
          return (
            <div key={o.clientOrderId} className={isOpen ? 'bg-slate-50/80' : ''}>
              <button className="w-full text-left flex items-center justify-between py-2.5 px-2 gap-3 hover:bg-slate-50" onClick={() => setOpen(isOpen ? null : o.clientOrderId)}>
                <div className="min-w-0">
                  <p className="font-semibold flex flex-wrap items-center gap-x-2 gap-y-0.5">{o.orderNumber}
                    <span className="text-xs font-normal text-slate-400">{new Date(o.soldAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}{o.customerName ? ` · ${o.customerName}` : ''}</span>
                    {o.exchangeOfNumber && <span className="text-[11px] font-semibold text-sky-700">tukar dari {o.exchangeOfNumber}</span>}
                    {o.fulfillment === 'LATER' && <span className="badge-amber">ambil nanti {o.pickupCode}</span>}
                    {o.total < 0 && <span className="text-[11px] font-semibold text-amber-700">uang kembali</span>}
                    {rv && <span className="text-[11px] font-semibold text-amber-700">perlu dicek</span>}
                    {isVoided(o) && <span className="badge-red">DIBATALKAN</span>}
                  </p>
                  <p className="text-xs text-slate-500 truncate">{[...back.map(i => `kembali ${-i.qty}× ${shortName(i.name)} ${i.variant || ''}`), ...sold.map(i => `${i.qty}× ${shortName(i.name)} ${i.variant || ''}`)].join(', ')}</p>
                </div>
                <div className="text-right shrink-0">
                  <p className={`font-semibold ${isVoided(o) ? 'line-through text-slate-400' : ''}`}>{o.total < 0 ? `-${rp(-o.total)}` : rp(o.total)}</p>
                  <p className={`text-[11px] ${st === 'rejected' ? 'text-danger' : st === 'pending' ? 'text-amber-600' : 'text-emerald-600'}`}>{st === 'rejected' ? 'ditolak server' : st === 'pending' ? 'belum terkirim' : 'terkirim'}</p>
                </div>
              </button>
              {isOpen && (
                <div className="px-3 pb-3 space-y-2">
                  <div className="rounded-xl bg-white border border-slate-200 p-3 space-y-1">
                    {back.map(i => <Line key={`b${i.ProductSKUId}`} label={<span className="text-sky-700">Kembali {-i.qty}× {shortName(i.name)} {i.variant}</span>} value={`-${rp(-i.qty * i.unitPrice)}`} />)}
                    {sold.map(i => <Line key={i.ProductSKUId} label={<>{i.qty}× {shortName(i.name)} {i.variant && <b>{i.variant}</b>}{i.discount > 0 && <span className="text-emerald-600"> · diskon {rp(i.discount)}</span>}</>} value={rp(i.qty * i.unitPrice - (i.discount || 0))} />)}
                    {o.orderDiscount > 0 && <Line label={`Diskon transaksi${o.discountNote ? ` · ${o.discountNote}` : ''}`} value={`-${rp(o.orderDiscount)}`} />}
                    <div className="border-t border-slate-100 pt-1">
                      {o.payments.map((p, k) => <Line key={k} label={`${METHOD_LABEL[p.method] || p.method}${p.reference ? ` · ${p.reference}` : ''}`} value={p.amount < 0 ? `-${rp(-p.amount)}` : rp(p.amount)} />)}
                      {!o.payments.length && <Line label="Pembayaran" value="tidak ada (nilai sama)" />}
                      {o.cashReceived != null && <Line label="Uang diterima · kembalian" value={`${rp(o.cashReceived)} · ${rp(o.change)}`} />}
                    </div>
                    {o.customerPhone && <p className="text-xs text-slate-500">No. HP {o.customerPhone}</p>}
                  </div>
                  {rv && <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">Perlu dicek: {rv}</p>}
                  {o.error && <p className="text-xs text-danger bg-red-50 rounded-lg px-3 py-2">Ditolak server: {o.error}</p>}
                  {isVoided(o) && <p className="text-xs text-danger bg-red-50 rounded-lg px-3 py-2">Dibatalkan: {o.server.voidReason}</p>}
                  {voiding === o.clientOrderId ? (
                    <VoidApproval order={o} onCancel={() => setVoiding(null)} onDone={() => { setVoiding(null); onVoided() }} />
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      <button className="btn-secondary text-xs" onClick={() => onPrint(o, { customer: true, staff: false })}><Printer size={12} />Struk pelanggan</button>
                      <button className="btn-secondary text-xs" onClick={() => onPrint(o, { customer: false, staff: true })}><Printer size={12} />Copy staff</button>
                      {st === 'sent' && o.server?.id && !isVoided(o) && (
                        <button className="btn-secondary text-xs text-danger ml-auto" onClick={() => setVoiding(o.clientOrderId)}><X size={12} />Batalkan transaksi</button>
                      )}
                      {st === 'pending' && <span className="text-[11px] text-slate-400 ml-auto self-center">Bisa dibatalkan setelah terkirim ke server</span>}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <p className="text-[11px] text-slate-400 mt-2">Pembatalan butuh password SPV. Riwayat semua laptop & antrean pengambilan ada di modul POS → Riwayat Transaksi.</p>
    </Modal>
  )
}
const isVoided = (o) => o.server?.status === 'VOID'
const VOID_REASONS = ['Pembeli batal', 'Salah input', 'Salah size / produk', 'Pembayaran gagal']

// Pembatalan di laptop kasir dengan persetujuan SPV: SPV pilih nama & ketik password, kasir tidak perlu logout.
function VoidApproval({ order, onCancel, onDone }) {
  const [approvers, setApprovers] = useState(null)
  const [approverId, setApproverId] = useState('')
  const [password, setPassword] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => {
    posHttp.get('/pos/approvers').then(r => setApprovers(r.data)).catch(() => setErr('Butuh internet untuk membatalkan transaksi'))
  }, [])
  const cash = order.payments.filter(p => p.method === 'CASH').reduce((s, p) => s + p.amount, 0)
  const other = order.payments.filter(p => p.method !== 'CASH')
  const submit = async (e) => {
    e.preventDefault()
    setBusy(true); setErr('')
    try {
      const { data } = await posHttp.post(`/pos/orders/${order.server.id}/void-approved`, { approverId: Number(approverId), password, reason })
      await setItem('sent', order.clientOrderId, { ...order, server: data })
      toast.success(`${order.orderNumber} dibatalkan — stok kembali`)
      onDone()
    } catch (er) {
      setErr(er.response?.data?.message || 'Gagal membatalkan — cek internet')
      setPassword('')
    } finally { setBusy(false) }
  }
  return (
    <form onSubmit={submit} className="rounded-xl border-2 border-red-200 bg-white p-3 space-y-2.5">
      <p className="text-sm font-bold text-slate-800">Batalkan {order.orderNumber} — persetujuan SPV</p>
      <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 space-y-0.5">
        {cash > 0 && <p>Kembalikan <b>tunai {rp(cash)}</b> dari laci ke pembeli.</p>}
        {other.map((p, i) => <p key={i}>Refund <b>{METHOD_LABEL[p.method] || p.method} {rp(p.amount)}</b> dilakukan di luar sistem (transfer balik / void di EDC).</p>)}
        <p>Tarik struk pelanggan & copy staff, barang kembali ke rak booth.</p>
      </div>
      <div>
        <p className="label">Alasan</p>
        <div className="flex flex-wrap gap-1.5 mb-1.5">{VOID_REASONS.map(r => (
          <button key={r} type="button" onClick={() => setReason(r)} className={`px-2.5 h-7 rounded-full text-xs border ${reason === r ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 text-slate-600'}`}>{r}</button>
        ))}</div>
        <input className="input" value={reason} onChange={e => setReason(e.target.value)} placeholder="atau tulis alasan lain" />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div><p className="label">SPV</p>
          <select className="input" value={approverId} onChange={e => setApproverId(e.target.value)} disabled={!approvers}>
            <option value="">{approvers ? 'Pilih nama SPV' : 'Memuat…'}</option>
            {approvers?.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></div>
        <div><p className="label">Password SPV</p>
          <input className="input" type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} placeholder="diketik oleh SPV" /></div>
      </div>
      {err && <p className="text-xs text-danger">{err}</p>}
      <div className="flex gap-2">
        <button type="button" className="btn-secondary flex-1 justify-center" onClick={onCancel}>Kembali</button>
        <button className="btn-danger flex-1 justify-center" disabled={busy || !approverId || !password || !reason.trim()}>Batalkan transaksi</button>
      </div>
    </form>
  )
}

const Stat = ({ label, value, hint }) => (
  <div className="rounded-xl bg-slate-50 px-3 py-2.5 min-w-0">
    <p className="text-[11px] text-slate-500 truncate">{label}</p>
    <p className="font-bold text-slate-900">{value}</p>
    {hint && <p className="text-[10px] text-slate-400 truncate" title={hint}>{hint}</p>}
  </div>
)

function RemoveQueued({ order, onRemoved }) {
  const [confirm, setConfirm] = useState(false)
  if (!confirm) return <button className="text-xs text-slate-400 hover:text-danger" onClick={() => setConfirm(true)}>Hapus</button>
  return (
    <div className="text-right text-xs space-y-1">
      <p className="text-danger">Transaksi {order.orderNumber} hilang permanen?</p>
      <button className="btn-danger text-xs" onClick={onRemoved}>Ya, hapus</button>
    </div>
  )
}

function OpenShift({ eventId, device, userName, onOpened }) {
  const [cash, setCash] = useState('')
  const [busy, setBusy] = useState(false)
  const open = async (openingCash) => {
    setBusy(true)
    try {
      const { data } = await posHttp.post('/pos/shifts', { eventId: Number(eventId), deviceName: `Laptop ${device}`, openingCash })
      onOpened({ id: data.id, openingCash: data.openingCash, openedAt: data.openedAt })
    } catch (err) {
      toast.error(err.response?.data?.message || 'Gagal membuka kasir. Membuka kasir butuh koneksi internet.')
    } finally { setBusy(false) }
  }
  return (
    <div className="max-w-md mx-auto mt-20 bg-white rounded-3xl p-8 shadow-sm space-y-5">
      <div>
        <p className="text-2xl font-black text-slate-900">Halo, {userName?.split(' ')[0] || 'kasir'} 👋</p>
        <p className="text-sm text-slate-500 mt-1">Buka kasir untuk mulai jualan. Setelah terbuka, kasir tetap jalan walau internet putus.</p>
      </div>
      <form onSubmit={e => { e.preventDefault(); open(num(cash)) }} className="space-y-3">
        <div>
          <p className="label">Modal awal kas <span className="font-normal text-slate-400">(opsional)</span></p>
          <input className="input text-xl h-12" value={cash ? num(cash).toLocaleString('id-ID') : ''} onChange={e => setCash(e.target.value)} placeholder="Rp 0" autoFocus />
        </div>
        <button className="w-full h-12 rounded-xl bg-brand text-white font-bold hover:brightness-110 disabled:opacity-50" disabled={busy}>{busy ? 'Membuka…' : 'Buka kasir'}</button>
      </form>
      <button className="w-full text-sm font-semibold text-slate-500 hover:text-slate-800" disabled={busy} onClick={() => open(0)}>Mulai tanpa modal (cashless)</button>
    </div>
  )
}

function SettingsModal({ settings, event, places, userName, onClose, onSave, onLimitSaved }) {
  const [s, setS] = useState(settings)
  const shown = activeMethods(s)
  const toggleMethod = (key) => {
    const cur = shown.map(m => m.key)
    const next = cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key]
    if (next.length) setS({ ...s, enabledMethods: METHODS.map(m => m.key).filter(k => next.includes(k)) })
  }
  const sample = {
    orderNumber: 'TEST-0001', soldAt: new Date().toISOString(), subtotal: 300000, itemDiscount: 0, orderDiscount: 0, total: 300000,
    items: [{ name: 'Contoh produk', variant: 'M', qty: 1, unitPrice: 300000, discount: 0 }], payments: [{ method: 'CASH', amount: 300000 }],
    cashReceived: 300000, change: 0, customerName: 'Pembeli', fulfillment: 'LATER', pickupCode: 'TS-001',
  }
  const sampleShift = { id: 'TEST', deviceName: 'Laptop tes', openedAt: new Date().toISOString(), openingCash: 500000 }
  const sampleSummary = { orderCount: 1, laterCount: 1, pcs: 1, total: 300000, discount: 0, voidCount: 0, voidTotal: 0, byMethod: { CASH: 300000 }, expectedCash: 800000 }
  return (
    <Modal open onClose={onClose} title="Pengaturan kasir" size="sm">
      <div className="space-y-4">
        <div><label className="label">Gaya struk</label>
          <div className="flex gap-2">{RECEIPT_STYLES.map(([k, l]) => (
            <button key={k} type="button" onClick={() => setS({ ...s, style: k })} className={`flex-1 justify-center ${s.style === k ? 'btn-primary' : 'btn-secondary'}`}>{l}</button>
          ))}</div></div>
        <div className="grid grid-cols-2 gap-3">
          <div><label className="label">Lebar kertas (mm)</label><input className="input" type="number" value={s.widthMm} onChange={e => setS({ ...s, widthMm: Number(e.target.value) })} /></div>
          <div><label className="label">Ukuran huruf (px)</label><input className="input" type="number" value={s.fontPx} onChange={e => setS({ ...s, fontPx: Number(e.target.value) })} /></div>
        </div>
        <p className="text-xs text-slate-400 -mt-2">Standar kasir 80 mm. Setiap bayar tercetak struk pelanggan + copy staff (isi sama, bertanda NOT A RECEIPT) untuk tim gudang booth. Rekap kasir tercetak saat tutup shift.</p>
        <div><label className="label">Metode bayar yang tampil</label>
          <div className="grid grid-cols-3 gap-1.5">{METHODS.map(m => {
            const on = shown.some(x => x.key === m.key)
            return (
              <label key={m.key} className={`flex items-center gap-2 px-2.5 h-9 rounded-lg border text-sm cursor-pointer ${on ? 'border-slate-900 bg-slate-50 font-semibold' : 'border-slate-200 text-slate-500'}`}>
                <input type="checkbox" checked={on} onChange={() => toggleMethod(m.key)} />{m.label}
              </label>
            )
          })}</div>
          <p className="text-[11px] text-slate-400 mt-1">Hanya metode yang dicentang muncul di layar bayar. Minimal satu.</p></div>
        <div><label className="label">Metode bayar default</label>
          <select className="input" value={shown.some(m => m.key === s.defaultMethod) ? s.defaultMethod : shown[0].key} onChange={e => setS({ ...s, defaultMethod: e.target.value })}>
            {shown.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
          </select>
          <p className="text-[11px] text-slate-400 mt-1">Langsung terpilih di layar bayar; tetap bisa diganti per transaksi.</p></div>
        <div><label className="label">Gudang di Cek stok</label>
          <div className="space-y-1">{places.map(w => {
            const on = !s.peekWarehouses?.length || s.peekWarehouses.includes(w.id)
            return (
              <label key={w.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={on} onChange={() => {
                  const cur = places.map(x => x.id).filter(id => !s.peekWarehouses?.length || s.peekWarehouses.includes(id))
                  const next = on ? cur.filter(id => id !== w.id) : [...cur, w.id]
                  if (next.length) setS({ ...s, peekWarehouses: next.length === places.length ? [] : next })
                }} />{w.name}
              </label>
            )
          })}</div>
          <p className="text-[11px] text-slate-400 mt-1">Gudang yang bisa diintip kasir lewat tombol Cek stok. Minimal satu.</p></div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={s.autoPrint} onChange={e => setS({ ...s, autoPrint: e.target.checked })} />Cetak otomatis setelah bayar</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!s.showCashier} onChange={e => setS({ ...s, showCashier: e.target.checked })} />Tampilkan nama kasir di struk pelanggan</label>
        <button className="btn-secondary w-full justify-center" onClick={() => printReceipt(combinePrint([
          receiptHtml(sample, { event, settings: s, cashierName: userName }),
          staffSlipHtml(sample, { event, settings: s, cashierName: userName }),
          shiftRecapHtml(sampleShift, sampleSummary, { event, settings: s, cashierName: userName }),
        ], s))}><Printer size={14} />Cetak tes (3 lembar)</button>
        <p className="text-[11px] text-slate-400 -mt-2">Cek printer saja — tidak membuat transaksi & tidak memotong stok.</p>
        <LimitSetting event={event} onSaved={onLimitSaved} />
        <QrisSetting />
        <button className="btn-primary w-full justify-center" onClick={() => onSave({ ...s, defaultMethod: shown.some(m => m.key === s.defaultMethod) ? s.defaultMethod : shown[0].key })}>Simpan</button>
      </div>
    </Modal>
  )
}

// Batas beli per pembeli: disimpan di event (server), jadi berlaku di semua laptop kasir event ini.
// Laptop lain memakai batas baru setelah katalognya diperbarui; server tetap menandai transaksi yang lewat batas.
function LimitSetting({ event, onSaved }) {
  const [v, setV] = useState(event.purchaseLimit || null)
  const [busy, setBusy] = useState(false)
  const set = (patch) => setV(cur => ({ ...cur, ...patch }))
  const save = async () => {
    setBusy(true)
    try {
      const { data } = await posHttp.put(`/pos/events/${event.id}/purchase-limit`, { purchaseLimit: v })
      onSaved(data.purchaseLimit)
      toast.success('Batas beli disimpan untuk semua kasir event ini')
    } catch (err) {
      toast.error(err.response?.data?.message || 'Gagal menyimpan — butuh internet')
    } finally { setBusy(false) }
  }
  return (
    <div className="rounded-xl border border-slate-200 p-3 space-y-2.5">
      <label className="flex items-center gap-2 text-sm font-semibold text-slate-700">
        <input type="checkbox" checked={!!v?.qty} onChange={e => setV(e.target.checked ? { qty: 1, per: 'SKU', perPhone: true, productIds: event.purchaseLimit?.productIds || [] } : null)} />
        Batas beli per pembeli
      </label>
      {!!v?.qty && (
        <>
          <div className="flex items-center gap-2 text-sm">
            <span className="text-slate-600">Maks</span>
            <input type="number" min={1} className="input w-16" value={v.qty} onChange={e => set({ qty: Math.max(1, Number(e.target.value) || 1) })} />
            <span className="text-slate-600">pcs</span>
            <div className="flex gap-1 ml-auto">
              {[['SKU', 'per size'], ['PRODUCT', 'per artikel']].map(([k, l]) => (
                <button key={k} type="button" onClick={() => set({ per: k })} className={`px-2.5 h-8 rounded-lg text-xs font-semibold border ${(v.per || 'PRODUCT') === k ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 text-slate-600'}`}>{l}</button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!v.perPhone} onChange={e => set({ perPhone: e.target.checked })} />Hitung juga pembelian sebelumnya (wajib isi No. HP)</label>
          <p className="text-[11px] text-slate-400">
            {v.per === 'SKU' ? `Contoh: maks ${v.qty} pcs Hoodie size M dan ${v.qty} pcs size L per pembeli.` : `Contoh: maks ${v.qty} pcs Hoodie (semua size digabung) per pembeli.`}
            {' '}{v.productIds?.length ? `Hanya untuk ${v.productIds.length} produk yang dipilih di form event.` : 'Berlaku untuk semua produk.'}
          </p>
        </>
      )}
      <button type="button" className="btn-secondary w-full justify-center" disabled={busy} onClick={save}>Simpan batas beli</button>
    </div>
  )
}

// Gambar QRIS statis toko, tampil besar di layar pelanggan saat metode QRIS dipilih. Disimpan di laptop ini.
function QrisSetting() {
  const [img, setImg] = useState(null)
  const [info, setInfo] = useState(null)   // hasil baca QR: { merchantName, city } | false (tidak terbaca)
  const [busy, setBusy] = useState(false)
  const [dynamic, setDynamic] = useState(false)
  useEffect(() => {
    getItem('kv', 'displaySettings').then(d => { setImg(d?.qrisImage || null); setDynamic(!!d?.qrisDynamic) })
    loadQrisPayload().then(p => setInfo(p ? qrisInfo(p) : false)).catch(() => setInfo(false))
  }, [])
  const save = async (qrisImage) => {
    setBusy(true)
    const text = qrisImage ? await decodeQrImage(qrisImage) : null
    const qrisPayload = qrisInfo(text) ? text.trim() : null
    const cur = (await getItem('kv', 'displaySettings')) || {}
    await setItem('kv', 'displaySettings', { ...cur, qrisImage, qrisPayload, qrisPayloadChecked: true })
    setImg(qrisImage); setInfo(qrisPayload ? qrisInfo(qrisPayload) : false); setBusy(false)
    resendQris()
    window.dispatchEvent(new Event(QRIS_CHANGED))
    return qrisPayload
  }
  const toggleDynamic = async (on) => {
    const cur = (await getItem('kv', 'displaySettings')) || {}
    await setItem('kv', 'displaySettings', { ...cur, qrisDynamic: on })
    setDynamic(on)
    window.dispatchEvent(new Event(QRIS_CHANGED))
  }
  const pick = (e) => {
    const f = e.target.files?.[0]
    if (!f) return
    const r = new FileReader()
    r.onload = () => save(r.result).then(p => p
      ? toast.success('QRIS terbaca — nominal akan terisi otomatis saat pembeli scan')
      : toast('QRIS tersimpan sebagai gambar, tapi kodenya tidak terbaca. Pembeli tetap mengetik nominal. Coba unggah gambar yang lebih jelas/terpotong rapi.', { icon: '⚠️', duration: 7000 }))
    r.readAsDataURL(f)
    e.target.value = ''
  }
  return (
    <div className="border-t border-slate-100 pt-4">
      <label className="label">QRIS di layar pelanggan</label>
      <div className="flex items-center gap-3">
        {img ? <img src={img} alt="QRIS" className="w-16 h-16 object-contain rounded border border-slate-200" /> : <div className="w-16 h-16 rounded border border-dashed border-slate-300 flex items-center justify-center text-slate-300"><QrCode size={22} /></div>}
        <div className="flex-1 text-xs text-slate-500">
          Unggah gambar QRIS statis toko. Saat bayar QRIS, layar pelanggan menampilkan QR dengan nominal yang sudah terisi.
          {img && busy && <p className="mt-1 text-slate-400">Membaca kode QR…</p>}
          {img && !busy && info && <p className="mt-1 font-semibold text-emerald-700">✓ Terbaca: {info.merchantName}{info.city ? `, ${info.city}` : ''}</p>}
          {img && !busy && info === false && <p className="mt-1 font-semibold text-amber-700">Kode tidak terbaca — tampil sebagai gambar statis (pembeli ketik nominal)</p>}
        </div>
      </div>
      <div className="flex gap-2 mt-2">
        <label className="btn-secondary text-xs cursor-pointer">{img ? 'Ganti gambar' : 'Unggah gambar'}<input type="file" accept="image/*" className="hidden" onChange={pick} /></label>
        {img && <button type="button" className="btn-secondary text-xs text-danger" onClick={() => save(null)}>Hapus</button>}
      </div>
      {img && info && (
        <label className="flex items-start gap-2 mt-3 text-sm text-slate-700">
          <input type="checkbox" className="mt-0.5" checked={dynamic} onChange={e => toggleDynamic(e.target.checked)} />
          <span>
            <b>Isi nominal otomatis</b> (QRIS dinamis dari QRIS statis)
            <span className="block text-xs text-slate-500">QR di layar memuat total belanja, jadi pembeli tidak perlu mengetik nominal. Dana tetap ke merchant yang sama. Konfirmasi bayar tetap lewat notifikasi aplikasi merchant. Tes dulu dengan beberapa aplikasi (GoPay, OVO, m-banking) sebelum dipakai di event.</span>
          </span>
        </label>
      )}
    </div>
  )
}

function CloseShift({ shift, sync, held, onClose, onClosed, printRecap }) {
  const [summary, setSummary] = useState(null)
  const [counted, setCounted] = useState('')
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (sync.pending) return
    posHttp.get(`/pos/shifts/${shift.id}`).then(r => setSummary(r.data.summary)).catch(() => setErr('Butuh koneksi internet untuk tutup shift.'))
  }, [shift.id, sync.pending])
  const close = async () => {
    setBusy(true)
    try {
      const { data } = await posHttp.patch(`/pos/shifts/${shift.id}/close`, { countedCash: num(counted) })
      // rekap kasir tercetak otomatis: lembar serah terima uang laci
      printRecap(data, data.summary, { countedCash: data.countedCash, closedAt: data.closedAt })
      toast.success('Shift ditutup — rekap kasir dicetak')
      onClosed()
    }
    catch (e) { toast.error(e.response?.data?.message || 'Gagal menutup shift') }
    finally { setBusy(false) }
  }
  return (
    <Modal open onClose={onClose} title="Tutup shift">
      {sync.pending ? (
        <p className="text-sm text-amber-700">Masih ada {sync.pending} transaksi belum terkirim. Sambungkan internet dan tunggu sampai semua terkirim sebelum tutup shift.</p>
      ) : err ? <p className="text-sm text-danger">{err}</p> : !summary ? <p className="text-sm text-slate-400">Memuat ringkasan…</p> : (
        <div className="space-y-3 text-sm">
          {held > 0 && <p className="text-amber-700 bg-amber-50 rounded-lg px-3 py-2">Masih ada {held} keranjang ditahan. Keranjang itu tetap tersimpan di laptop ini, tapi belum jadi transaksi.</p>}
          <Line label="Jumlah transaksi" value={summary.orderCount} />
          <Line label="Total penjualan" value={rp(summary.total)} />
          {METHODS.map(m => summary.byMethod[m.key] ? <Line key={m.key} label={m.label} value={rp(summary.byMethod[m.key])} /> : null)}
          <Line label="Modal awal kas" value={rp(shift.openingCash)} />
          <div className="flex justify-between font-bold"><span>Kas tunai seharusnya</span><span>{rp(summary.expectedCash)}</span></div>
          <div><label className="label">Hitungan kas fisik</label><input className="input text-lg text-right" value={counted ? num(counted).toLocaleString('id-ID') : ''} onChange={e => setCounted(e.target.value)} autoFocus placeholder="0" /></div>
          {counted !== '' && <p className={`font-semibold ${num(counted) === summary.expectedCash ? 'text-emerald-600' : 'text-danger'}`}>Selisih: {rp(num(counted) - summary.expectedCash)}</p>}
          <button className="btn-primary w-full justify-center" disabled={counted === '' || busy} onClick={close}>{busy ? 'Menutup…' : 'Tutup shift & cetak rekap'}</button>
          <button className="btn-secondary w-full justify-center" disabled={busy} onClick={() => printRecap(shift, summary)}><Printer size={14} />Cetak rekap sementara (shift tetap buka)</button>
        </div>
      )}
    </Modal>
  )
}
