import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import type { ProductVersion, TechLink } from '../shared/types'
import { decimal, plural } from './number'
import './product-sheet.css'

// Ficha técnica do produto: links, texto livre e anexos.
// Links e texto ficam na versão vigente (a próxima versão herda, as anteriores
// guardam a que tinham). Anexos são do produto e valem para todas as versões.

type ProductFile = {
  id: string
  productId: string
  version: number | null
  name: string
  sizeBytes: number
  url: string
  createdAt: number
}

const MAX_BYTES = 200 * 1024 * 1024
const ACCEPT =
  '.stl,.3mf,.step,.stp,.obj,.amf,.iges,.igs,.ply,.gcode,.bgcode,.f3d,.f3z,.fcstd,.blend,.scad,.skp,' +
  '.dxf,.dwg,.pdf,.jpg,.jpeg,.png,.webp,.gif,.heic,.txt,.md,.csv,.doc,.docx,.xls,.xlsx,.odt,.ods,' +
  '.ppt,.pptx,.zip,.rar,.7z,.mp4,.mov'
const RESTART = 'Feche e abra o ERP para liberar esta parte: o servidor ainda está na versão anterior.'

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch {
    throw new Error('Não foi possível falar com o servidor. Tente novamente.')
  }
  const body = (await response.json().catch(() => ({}))) as T & { error?: string }
  if (!response.ok) throw new Error(body.error || 'A requisição falhou. Tente novamente.')
  return body
}

const messageOf = (reason: unknown) =>
  reason instanceof Error ? reason.message : 'Não foi possível concluir. Tente de novo.'

const sizeLabel = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${decimal(bytes / 1024 / 1024, 1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** Links e texto de uma versão, só leitura (também usado no histórico). */
export function SheetContent({ links, notes }: { links: TechLink[]; notes: string | null }) {
  return (
    <>
      {links.length > 0 && (
        <ul className="sheet-links">
          {links.map((link, index) => (
            <li key={`${index}-${link.url}`}>
              <a href={link.url} target="_blank" rel="noopener noreferrer" title={link.url}>
                {link.label || hostOf(link.url)}
              </a>
              {link.label && <small>{hostOf(link.url)}</small>}
            </li>
          ))}
        </ul>
      )}
      {notes && <p className="sheet-notes">{notes}</p>}
    </>
  )
}

export function ProductSheet({
  productId,
  version,
  onSaved,
}: {
  productId: string
  version: ProductVersion | null
  onSaved: () => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [links, setLinks] = useState<TechLink[]>([])
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const ready = Array.isArray(version?.techLinks)
  const savedLinks = version?.techLinks ?? []
  const savedNotes = version?.techNotes ?? null
  const empty = !savedLinks.length && !savedNotes

  function startEditing() {
    setLinks(savedLinks.length ? savedLinks : [{ label: '', url: '' }])
    setNotes(savedNotes ?? '')
    setError('')
    setEditing(true)
  }

  const setLink = (index: number, patch: Partial<TechLink>) =>
    setLinks((previous) => previous.map((link, i) => (i === index ? { ...link, ...patch } : link)))

  async function save() {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await call(`/api/products/${encodeURIComponent(productId)}/sheet`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ links, notes }),
      })
      await onSaved()
      setEditing(false)
    } catch (reason) {
      setError(messageOf(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="version-block">
      <div className="calc-lines-head">
        <span>Ficha técnica · links e observações</span>
        {ready && !editing ? (
          <button className="tiny-btn" onClick={startEditing}>
            {empty ? 'Preencher' : 'Editar ficha'}
          </button>
        ) : (
          <em>{version ? `v${version.version}` : ''}</em>
        )}
      </div>

      {!ready ? (
        <p className="calc-hint">{RESTART}</p>
      ) : editing ? (
        <div className="sheet-form">
          {links.map((link, index) => (
            <div className="sheet-link-row" key={index}>
              <input
                value={link.label}
                maxLength={120}
                placeholder="Nome (ex.: modelo original)"
                aria-label={`Nome do link ${index + 1}`}
                onChange={(event) => setLink(index, { label: event.target.value })}
              />
              <input
                value={link.url}
                inputMode="url"
                placeholder="https://…"
                aria-label={`Endereço do link ${index + 1}`}
                onChange={(event) => setLink(index, { url: event.target.value })}
              />
              <button
                className="tiny-btn"
                aria-label={`Remover link ${index + 1}`}
                onClick={() => setLinks((previous) => previous.filter((_, i) => i !== index))}
              >
                Remover
              </button>
            </div>
          ))}
          <button
            className="tiny-btn sheet-add"
            disabled={links.length >= 20}
            onClick={() => setLinks((previous) => [...previous, { label: '', url: '' }])}
          >
            Adicionar link
          </button>
          <textarea
            value={notes}
            rows={6}
            maxLength={20000}
            placeholder="Texto livre: perfil de impressão, bico, temperatura, orientação, montagem, cuidados…"
            aria-label="Observações da ficha técnica"
            onChange={(event) => setNotes(event.target.value)}
          />
          {error && (
            <p className="photos-error" role="alert">
              {error}
            </p>
          )}
          <div className="sheet-actions">
            <button className="tiny-btn" disabled={saving} onClick={() => setEditing(false)}>
              Cancelar
            </button>
            <button className="pay-btn" disabled={saving} onClick={() => void save()}>
              {saving ? 'Salvando…' : 'Salvar ficha'}
            </button>
          </div>
        </div>
      ) : empty ? (
        <p className="calc-hint">Nenhum link ou observação ainda.</p>
      ) : (
        <SheetContent links={savedLinks} notes={savedNotes} />
      )}
    </div>
  )
}

export function ProductFiles({ productId, enabled }: { productId: string; enabled: boolean }) {
  const [files, setFiles] = useState<ProductFile[]>([])
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    const data = await call<{ product_files: ProductFile[] }>(
      `/api/product-files?product_id=${encodeURIComponent(productId)}`,
    )
    return data.product_files
  }, [productId])

  useEffect(() => {
    if (!enabled) return
    let alive = true
    load()
      .then((loaded) => alive && setFiles(loaded))
      .catch((reason) => alive && setError(messageOf(reason)))
    return () => {
      alive = false
    }
  }, [enabled, load])

  async function upload(selected: File[]) {
    if (!selected.length || uploading) return
    setError('')
    const problems: string[] = []
    setUploading({ done: 0, total: selected.length })
    for (const [index, file] of selected.entries()) {
      if (file.size > MAX_BYTES) problems.push(`${file.name}: passa de 200 MB.`)
      else
        try {
          await call(
            `/api/products/${encodeURIComponent(productId)}/files?${new URLSearchParams({ name: file.name })}`,
            { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file },
          )
        } catch (reason) {
          problems.push(`${file.name}: ${messageOf(reason)}`)
        }
      setUploading({ done: index + 1, total: selected.length })
    }
    setUploading(null)
    if (problems.length) setError(problems.join(' '))
    await load().then(setFiles, (reason) => setError(messageOf(reason)))
  }

  async function remove(file: ProductFile) {
    if (!window.confirm(`Excluir o anexo "${file.name}"? Ele sai do produto em todas as versões.`)) return
    setError('')
    try {
      await call(`/api/product-files/${file.id}`, { method: 'DELETE' })
      setFiles(await load())
    } catch (reason) {
      setError(messageOf(reason))
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    void upload(Array.from(event.dataTransfer.files))
  }

  if (!enabled) return null
  return (
    <div className="version-block">
      <div className="calc-lines-head">
        <span>Ficha técnica · anexos</span>
        <em>{files.length ? plural(files.length, 'arquivo', 'arquivos') : 'nenhum arquivo'}</em>
      </div>
      {files.length > 0 && (
        <ul className="sheet-files">
          {files.map((file) => (
            <li key={file.id}>
              <span className="version-tag">{file.name.split('.').pop()?.toUpperCase()}</span>
              <span className="version-main">
                <strong title={file.name}>{file.name}</strong>
                <small>
                  {sizeLabel(file.sizeBytes)} · {new Date(file.createdAt).toLocaleDateString('pt-BR')}
                  {file.version ? ` · enviado na v${file.version}` : ''}
                </small>
              </span>
              <span className="version-actions">
                <a className="tiny-btn" href={file.url} download={file.name}>
                  Baixar
                </a>
                <button className="tiny-btn" onClick={() => void remove(file)}>
                  Excluir
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="photos-error" role="alert">
          {error}
        </p>
      )}
      <button
        className={`photo-drop sheet-drop ${dragging ? 'dragging' : ''}`}
        disabled={!!uploading}
        onClick={() => inputRef.current?.click()}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <span>
          {uploading
            ? `Enviando ${uploading.done}/${uploading.total}…`
            : 'Arraste arquivos aqui ou clique para anexar'}
        </span>
        <small>STL, 3MF, STEP, G-code, PDF, imagens, planilhas, ZIP · até 200 MB</small>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        aria-label="Anexar arquivos"
        onChange={(event) => {
          const selected = Array.from(event.target.files ?? [])
          event.target.value = ''
          void upload(selected)
        }}
      />
    </div>
  )
}
