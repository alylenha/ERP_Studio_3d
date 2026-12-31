import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * Um erro numa tela mostra este aviso no lugar dela, em vez de apagar o ERP inteiro.
 * Com `onFail` (janelas), quem chamou dá o aviso e nada é desenhado aqui.
 */
export class ErrorBoundary extends Component<
  { children: ReactNode; onFail?: () => void },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Falha ao desenhar a tela:', error, info.componentStack)
    this.props.onFail?.()
  }

  render() {
    if (!this.state.failed) return this.props.children
    if (this.props.onFail) return null
    return (
      <div className="crash" role="alert">
        <h2>Esta tela não abriu</h2>
        <p>O que já foi salvo continua no banco. Recarregue a página para tentar de novo.</p>
        <button type="button" className="primary" onClick={() => window.location.reload()}>
          Recarregar a página
        </button>
      </div>
    )
  }
}
