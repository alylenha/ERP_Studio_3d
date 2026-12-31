/**
 * Setas, Home e End nas abas e nos grupos de opção (padrão ARIA), num só lugar:
 * as listas de abas do ERP são botões soltos em várias telas.
 */
export function installTabKeys() {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    const current = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"], [role="radio"]')
    const group = current?.closest('[role="tablist"], [role="radiogroup"]')
    if (!current || !group) return
    const items = [
      ...group.querySelectorAll<HTMLElement>(`[role="${current.getAttribute('role')}"]:not(:disabled)`),
    ]
    const index = items.indexOf(current)
    const last = items.length - 1
    const next =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? items[index === last ? 0 : index + 1]
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? items[index <= 0 ? last : index - 1]
          : event.key === 'Home'
            ? items[0]
            : event.key === 'End'
              ? items[last]
              : null
    if (!next || next === current) return
    event.preventDefault()
    next.focus()
    next.click()
  }
  document.addEventListener('keydown', onKeyDown)
  return () => document.removeEventListener('keydown', onKeyDown)
}
