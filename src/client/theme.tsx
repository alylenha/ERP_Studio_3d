import { useEffect, useState } from 'react'

// Tema visual da interface (claro ou escuro). A escolha fica salva no
// navegador; o index.html aplica o tema salvo antes do primeiro desenho
// para não piscar o tema errado.
export type Theme = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'filamenta-theme'

export function readTheme(): Theme {
  const attr = document.documentElement.dataset.theme
  if (attr === 'light' || attr === 'dark') return attr
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // localStorage indisponível: segue o padrão
  }
  return 'dark'
}

export function applyTheme(theme: Theme) {
  // Sem isto, todas as transições de cor disparam juntas e a troca fica borrada.
  const still = document.createElement('style')
  still.textContent = '*,*::before,*::after{transition:none!important}'
  document.head.append(still)
  document.documentElement.dataset.theme = theme
  void getComputedStyle(document.body).color
  requestAnimationFrame(() => still.remove())
  document.documentElement.style.colorScheme = theme
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // sem persistência; o tema vale só para esta aba
  }
}

const SUN =
  'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Zm-1-5h2v3h-2V2Zm0 17h2v3h-2v-3ZM2 11h3v2H2v-2Zm17 0h3v2h-3v-2ZM4.22 5.64l1.42-1.42 2.12 2.12-1.42 1.42-2.12-2.12Zm12.02 12.02 1.42-1.42 2.12 2.12-1.42 1.42-2.12-2.12ZM4.22 18.36l2.12-2.12 1.42 1.42-2.12 2.12-1.42-1.42ZM16.24 6.34l2.12-2.12 1.42 1.42-2.12 2.12-1.42-1.42Z'
const MOON = 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z'

// Tema atual, sincronizado entre todos os controles (atalho do topo e tela
// de Configurações): qualquer troca no atributo data-theme do <html> é
// refletida em quem usa este hook.
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(readTheme)

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (document.documentElement.dataset.theme !== theme) applyTheme(theme)
  }, [theme])

  return [theme, setTheme]
}

export function ThemeToggle() {
  const [theme, setTheme] = useTheme()

  const next: Theme = theme === 'dark' ? 'light' : 'dark'
  const label = next === 'light' ? 'Usar tema claro' : 'Usar tema escuro'

  return (
    <button
      type="button"
      className="icon-btn theme-toggle"
      title={label}
      aria-label={label}
      onClick={() => setTheme(next)}
    >
      <svg width={15} height={15} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d={theme === 'dark' ? SUN : MOON} />
      </svg>
    </button>
  )
}
