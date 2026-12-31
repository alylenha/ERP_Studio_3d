import { useEffect, useRef, type ReactNode } from 'react'

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

// Janelas abertas, da mais antiga para a mais nova: só a do topo responde ao teclado.
const stack: HTMLElement[] = []

const focusables = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((item) => item.getClientRects().length > 0)

let titleSeq = 0

/**
 * Fundo das janelas do ERP. O filho direto é a janela (`.modal`). Cuida do que toda
 * janela precisa: nome para o leitor de tela, foco dentro ao abrir, Tab preso nela,
 * Esc para fechar e foco de volta em quem abriu.
 *
 * Clicar fora só fecha quando o clique começou fora (selecionar o texto de um campo
 * e soltar o mouse no fundo não fecha). Se algo foi digitado, pergunta antes de
 * descartar. `closeOnBackdrop={false}` é para janelas que só saem pelos botões ou Esc.
 * Com `busy` (gravação em andamento) a janela não fecha: se o servidor recusar, o erro
 * precisa ter onde aparecer.
 */
export function Overlay({
  onClose,
  closeOnBackdrop = true,
  busy = false,
  children,
}: {
  onClose: () => void
  closeOnBackdrop?: boolean
  busy?: boolean
  children: ReactNode
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const pressedOutside = useRef(false)
  const dirty = useRef(false)
  const closeRef = useRef(onClose)
  const busyRef = useRef(busy)
  useEffect(() => {
    closeRef.current = onClose
    busyRef.current = busy
  })

  const dismiss = () => {
    if (busyRef.current) return
    if (dirty.current && !window.confirm('Fechar sem salvar? O que você preencheu será descartado.'))
      return
    closeRef.current()
  }

  useEffect(() => {
    const root = rootRef.current
    const dialog = root?.firstElementChild as HTMLElement | null
    if (!root || !dialog) return
    const opener = document.activeElement as HTMLElement | null

    if (!dialog.hasAttribute('role')) dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    const heading = dialog.querySelector('h2')
    if (heading && !dialog.hasAttribute('aria-label') && !dialog.hasAttribute('aria-labelledby')) {
      heading.id ||= `janela-${++titleSeq}`
      dialog.setAttribute('aria-labelledby', heading.id)
    }

    stack.push(root)
    // autoFocus já pode ter posto o foco no campo certo.
    if (!root.contains(document.activeElement)) {
      // No toque, focar um campo abriria o teclado por cima da janela.
      const field = window.matchMedia('(pointer: fine)').matches
        ? focusables(dialog).find((item) => item.matches('input, select, textarea'))
        : undefined
      if (!field) dialog.tabIndex = -1
      ;(field ?? dialog).focus()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (stack[stack.length - 1] !== root || event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault()
        dismiss()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusables(dialog)
      if (!items.length) return event.preventDefault()
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      const outside = !dialog.contains(active) || active === dialog
      if (event.shiftKey ? outside || active === first : outside || active === last) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      stack.splice(stack.indexOf(root), 1)
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  return (
    <div
      ref={rootRef}
      className="overlay"
      onInput={() => {
        dirty.current = true
      }}
      onPointerDown={(event) => {
        pressedOutside.current = event.target === event.currentTarget
      }}
      onClick={(event) => {
        if (closeOnBackdrop && pressedOutside.current && event.target === event.currentTarget) dismiss()
      }}
    >
      {children}
    </div>
  )
}
