import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from 'react'
import { decimal, plural } from './number'
import './product-photos.css'

// Galeria de fotos do produto, separada por finalidade:
//   comercial → vender e divulgar (catálogo, redes, orçamento)
//   produção  → referência para imprimir e montar (orientação, suportes, encaixes)
// Os arquivos ficam no disco do servidor (data/product-photos), fora do Git, e
// entram no backup diário. A versão Cloudflare (Worker) não tem estas rotas.

export type PhotoPurpose = 'commercial' | 'production'

export type ProductPhoto = {
  id: string
  productId: string
  purpose: PhotoPurpose
  originalName: string | null
  mime: string
  sizeBytes: number
  caption: string | null
  isCover: boolean
  position: number
  url: string
  createdAt: number
  updatedAt: number
}

const PURPOSES: { key: PhotoPurpose; label: string; hint: string }[] = [
  {
    key: 'commercial',
    label: 'Comercial',
    hint: 'Fotos para vender e divulgar: catálogo, redes sociais, orçamentos.',
  },
  {
    key: 'production',
    label: 'Produção',
    hint: 'Referência para imprimir e montar: orientação na mesa, suportes, encaixes, acabamento.',
  },
]

const ACCEPT = 'image/jpeg,image/png,image/webp,image/gif'
const MAX_SIDE = 2400
const MAX_BYTES = 15 * 1024 * 1024

class Unavailable extends Error {}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (response.status === 404 && !init?.method)
    throw new Unavailable('As fotos não estão disponíveis nesta versão do servidor.')
  let body: T & { error?: string }
  try {
    body = (await response.json()) as T & { error?: string }
  } catch {
    body = { error: 'Não foi possível falar com o servidor. Tente novamente.' } as T & { error?: string }
  }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

// ---------- capas (miniatura na lista de produtos) ----------

let covers = new Map<string, string>()
let coversLoaded = false
const listeners = new Set<() => void>()

export function refreshProductCovers() {
  coversLoaded = true
  call<{ product_photos: ProductPhoto[] }>('/api/product-photos?covers=1')
    .then((data) => {
      covers = new Map(data.product_photos.map((photo) => [photo.productId, photo.url]))
      listeners.forEach((listener) => listener())
    })
    .catch(() => {
      // Sem capas (ex.: versão Worker): a lista mostra as iniciais.
    })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!coversLoaded) refreshProductCovers()
  return () => {
    listeners.delete(listener)
  }
}

/** Avatar da lista: foto de capa quando houver, senão as iniciais. */
export function ProductAvatar({ productId, label }: { productId: string; label: string }) {
  const url = useSyncExternalStore(subscribe, () => covers.get(productId))
  if (!url) return <span className="ava">{label}</span>
  return <img className="ava ava-photo" src={url} alt="" loading="lazy" />
}

// ---------- preparo do arquivo ----------

function isHeic(file: File) {
  return /image\/hei[cf]/i.test(file.type) || /\.(heic|heif)$/i.test(file.name)
}

/** Reduz fotos muito grandes (celular) para no máximo 2400 px no maior lado. */
async function prepare(file: File): Promise<Blob> {
  if (file.type !== 'image/jpeg' && file.type !== 'image/webp') return file
  try {
    const bitmap = await createImageBitmap(file)
    const scale = MAX_SIDE / Math.max(bitmap.width, bitmap.height)
    if (scale >= 1) {
      bitmap.close()
      return file
    }
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9))
    return blob ?? file
  } catch {
    return file
  }
}

const sizeLabel = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${decimal(bytes / 1024 / 1024, 1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`

// ---------- ícones ----------

const PATHS: Record<string, string> = {
  star: 'M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z',
  left: 'M15.4 5.4L14 4l-8 8 8 8 1.4-1.4L8.8 12z',
  right: 'M8.6 18.6L10 20l8-8-8-8-1.4 1.4 6.6 6.6z',
  swap: 'M7 7h11l-3.5-3.5L16 2l6 6-6 6-1.5-1.5L18 9H7zm10 10H6l3.5 3.5L8 22l-6-6 6-6 1.5 1.5L6 15h11z',
  trash: 'M9 3h6l1 2h4v2H4V5h4zm-3 6h12l-1 12H7zm4 2v8h2v-8zm4 0v8h2v-8z',
  close:
    'M18.3 5.7L16.9 4.3 12 9.2 7.1 4.3 5.7 5.7 10.6 12l-4.9 4.9 1.4 1.4 4.9-4.9 4.9 4.9 1.4-1.4-4.9-4.9z',
  upload: 'M11 16V7.8L8.4 10.4 7 9l5-5 5 5-1.4 1.4L13 7.8V16zm-6 2h14v2H5z',
}

function Glyph({ name, size = 14 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  )
}

// ---------- galeria ----------

export function ProductPhotos({ productId, productName }: { productId: string; productName: string }) {
  const [photos, setPhotos] = useState<ProductPhoto[]>([])
  const [purpose, setPurpose] = useState<PhotoPurpose>('commercial')
  const [loading, setLoading] = useState(true)
  const [unavailable, setUnavailable] = useState('')
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    try {
      const data = await call<{ product_photos: ProductPhoto[] }>(
        `/api/product-photos?product_id=${encodeURIComponent(productId)}`,
      )
      setPhotos(data.product_photos)
      setUnavailable('')
    } catch (err) {
      if (err instanceof Unavailable) setUnavailable(err.message)
      else setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }, [productId])

  useEffect(() => {
    setLoading(true)
    setPhotos([])
    setError('')
    setOpenId(null)
    void load()
  }, [load])

  const visible = photos
    .filter((photo) => photo.purpose === purpose)
    .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt)
  const countOf = (key: PhotoPurpose) => photos.filter((photo) => photo.purpose === key).length
  const openIndex = visible.findIndex((photo) => photo.id === openId)
  const open = openIndex >= 0 ? visible[openIndex] : null

  async function afterChange() {
    await load()
    refreshProductCovers()
  }

  async function upload(files: FileList | File[]) {
    const list = Array.from(files)
    if (!list.length) return
    setError('')
    const problems: string[] = []
    setUploading({ done: 0, total: list.length })
    for (const [index, file] of list.entries()) {
      if (isHeic(file)) {
        problems.push(`${file.name}: HEIC não é aceito, envie em JPG ou PNG.`)
      } else if (!ACCEPT.split(',').includes(file.type)) {
        problems.push(`${file.name}: use JPG, PNG, WebP ou GIF.`)
      } else {
        const body = await prepare(file)
        if (body.size > MAX_BYTES) {
          problems.push(`${file.name}: passa de 15 MB.`)
        } else {
          const params = new URLSearchParams({ purpose, name: file.name })
          try {
            const response = await fetch(
              `/api/products/${encodeURIComponent(productId)}/photos?${params}`,
              { method: 'POST', headers: { 'Content-Type': body.type || file.type }, body },
            )
            if (!response.ok) {
              const data = (await response.json().catch(() => ({}))) as { error?: string }
              problems.push(`${file.name}: ${data.error || 'falha no envio.'}`)
            }
          } catch {
            problems.push(`${file.name}: não foi possível falar com o servidor.`)
          }
        }
      }
      setUploading({ done: index + 1, total: list.length })
    }
    setUploading(null)
    if (problems.length) setError(problems.join(' '))
    await afterChange()
  }

  async function act(run: () => Promise<unknown>) {
    setError('')
    try {
      await run()
    } catch (err) {
      setError((err as Error).message)
    }
    await afterChange()
  }

  const patch = (photo: ProductPhoto, body: Record<string, unknown>) =>
    act(() => call(`/api/product-photos/${photo.id}`, { method: 'PATCH', body: JSON.stringify(body) }))
  const setCover = (photo: ProductPhoto) => patch(photo, { is_cover: true })
  const saveCaption = (photo: ProductPhoto, caption: string) => patch(photo, { caption })
  const move = (photo: ProductPhoto, direction: -1 | 1) =>
    act(() =>
      call(`/api/product-photos/${photo.id}/move`, {
        method: 'POST',
        body: JSON.stringify({ direction }),
      }),
    )
  const switchPurpose = (photo: ProductPhoto) => {
    if (openId === photo.id) setOpenId(null)
    return patch(photo, { purpose: photo.purpose === 'commercial' ? 'production' : 'commercial' })
  }
  const remove = (photo: ProductPhoto) => {
    if (!window.confirm('Excluir esta foto? Ela sai do produto (o backup diário guarda uma cópia).'))
      return
    if (openId === photo.id) setOpenId(null)
    void act(() => call(`/api/product-photos/${photo.id}`, { method: 'DELETE' }))
  }

  // Teclado no visualizador: Esc fecha, setas navegam.
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.tagName === 'INPUT') return
      if (event.key === 'Escape') setOpenId(null)
      if (event.key === 'ArrowLeft' && openIndex > 0) setOpenId(visible[openIndex - 1].id)
      if (event.key === 'ArrowRight' && openIndex < visible.length - 1)
        setOpenId(visible[openIndex + 1].id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, openIndex, visible])

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    if (event.dataTransfer.files.length) void upload(event.dataTransfer.files)
  }

  const current = PURPOSES.find((item) => item.key === purpose) ?? PURPOSES[0]

  return (
    <div className="version-block photos-block">
      <div className="calc-lines-head">
        <span>Fotos do produto</span>
        <em>{photos.length ? plural(photos.length, 'foto', 'fotos') : 'nenhuma foto'}</em>
      </div>

      {unavailable ? (
        <p className="calc-hint">{unavailable}</p>
      ) : (
        <>
          <div className="photos-toolbar">
            <div className="segmented" role="tablist" aria-label="Finalidade das fotos">
              {PURPOSES.map((item) => (
                <button
                  key={item.key}
                  role="tab"
                  aria-selected={purpose === item.key}
                  className={purpose === item.key ? 'active' : ''}
                  onClick={() => setPurpose(item.key)}
                >
                  {item.label}
                  <em>{countOf(item.key)}</em>
                </button>
              ))}
            </div>
            <button
              className="tiny-btn photos-add"
              disabled={!!uploading}
              onClick={() => inputRef.current?.click()}
            >
              <Glyph name="upload" size={13} />
              {uploading ? `Enviando ${uploading.done}/${uploading.total}…` : 'Adicionar fotos'}
            </button>
            <input
              ref={inputRef}
              type="file"
              accept={ACCEPT}
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) void upload(event.target.files)
                event.target.value = ''
              }}
            />
          </div>
          <p className="calc-hint">{current.hint}</p>
          {error && (
            <p className="photos-error" role="alert">
              {error}
            </p>
          )}

          <div
            className={`photos-grid ${dragging ? 'dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {visible.map((photo, index) => (
              <figure key={photo.id} className={`photo-card ${photo.isCover ? 'cover' : ''}`}>
                <button
                  className="photo-thumb"
                  onClick={() => setOpenId(photo.id)}
                  aria-label={`Ampliar foto ${index + 1}${photo.caption ? `: ${photo.caption}` : ''}`}
                >
                  <img src={photo.url} alt={photo.caption ?? ''} loading="lazy" />
                  {photo.isCover && <span className="photo-badge">Capa</span>}
                </button>
                <figcaption>
                  <span className="photo-caption" title={photo.caption ?? photo.originalName ?? ''}>
                    {photo.caption || photo.originalName || 'Sem legenda'}
                  </span>
                  <span className="photo-actions">
                    {!photo.isCover && (
                      <button title="Usar como capa" onClick={() => void setCover(photo)}>
                        <Glyph name="star" />
                      </button>
                    )}
                    <button
                      title="Mover para a esquerda"
                      disabled={index === 0}
                      onClick={() => void move(photo, -1)}
                    >
                      <Glyph name="left" />
                    </button>
                    <button
                      title="Mover para a direita"
                      disabled={index === visible.length - 1}
                      onClick={() => void move(photo, 1)}
                    >
                      <Glyph name="right" />
                    </button>
                    <button
                      title={
                        photo.purpose === 'commercial' ? 'Passar para Produção' : 'Passar para Comercial'
                      }
                      onClick={() => void switchPurpose(photo)}
                    >
                      <Glyph name="swap" />
                    </button>
                    <button title="Excluir foto" className="danger" onClick={() => remove(photo)}>
                      <Glyph name="trash" />
                    </button>
                  </span>
                </figcaption>
              </figure>
            ))}
            <button
              className="photo-drop"
              disabled={!!uploading}
              onClick={() => inputRef.current?.click()}
            >
              <Glyph name="upload" size={18} />
              <span>
                {loading
                  ? 'Carregando…'
                  : visible.length
                    ? 'Adicionar mais'
                    : `Arraste fotos aqui ou clique para enviar (${current.label.toLowerCase()})`}
              </span>
              <small>JPG, PNG, WebP ou GIF · até 15 MB</small>
            </button>
          </div>
        </>
      )}

      {open && (
        <div
          className="overlay photo-viewer"
          role="dialog"
          aria-modal="true"
          aria-label="Foto ampliada"
          onClick={() => setOpenId(null)}
        >
          <div className="photo-viewer-body" onClick={(event) => event.stopPropagation()}>
            <div className="photo-viewer-head">
              <strong>
                {productName} · {current.label} {openIndex + 1}/{visible.length}
              </strong>
              <button className="icon-btn" title="Fechar (Esc)" onClick={() => setOpenId(null)}>
                <Glyph name="close" />
              </button>
            </div>
            <div className="photo-viewer-stage">
              <button
                className="photo-nav"
                title="Anterior"
                disabled={openIndex === 0}
                onClick={() => setOpenId(visible[openIndex - 1].id)}
              >
                <Glyph name="left" size={20} />
              </button>
              <img src={open.url} alt={open.caption ?? ''} />
              <button
                className="photo-nav"
                title="Próxima"
                disabled={openIndex === visible.length - 1}
                onClick={() => setOpenId(visible[openIndex + 1].id)}
              >
                <Glyph name="right" size={20} />
              </button>
            </div>
            <div className="photo-viewer-foot">
              <input
                key={open.id}
                defaultValue={open.caption ?? ''}
                placeholder="Legenda (ex.: vista frontal, orientação na mesa)…"
                aria-label="Legenda da foto"
                maxLength={200}
                onBlur={(event) => {
                  const caption = event.target.value.trim()
                  if (caption !== (open.caption ?? '')) void saveCaption(open, caption)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur()
                }}
              />
              <small>
                {open.originalName ?? 'foto'} · {sizeLabel(open.sizeBytes)}
              </small>
              <span className="photo-viewer-actions">
                {open.isCover ? (
                  <span className="pill paid">Capa</span>
                ) : (
                  <button className="tiny-btn" onClick={() => void setCover(open)}>
                    Usar como capa
                  </button>
                )}
                <a className="tiny-btn" href={open.url} download={open.originalName ?? ''}>
                  Baixar
                </a>
                <button className="tiny-btn" onClick={() => void switchPurpose(open)}>
                  {open.purpose === 'commercial' ? 'Passar para Produção' : 'Passar para Comercial'}
                </button>
                <button className="tiny-btn" onClick={() => remove(open)}>
                  Excluir
                </button>
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
