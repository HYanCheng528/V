import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

class AppErrorBoundary extends Component<{ children: ReactNode }, { message?: string }> {
  state: { message?: string } = {}

  static getDerivedStateFromError(error: unknown) {
    return { message: error instanceof Error ? error.message : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(error, info.componentStack)
  }

  render() {
    if (this.state.message) {
      return (
        <main style={{ padding: 18 }}>
          <section
            style={{
              background: '#ffffff',
              border: '1px solid #dfe5e1',
              borderRadius: 8,
              color: '#17201d',
              margin: '80px auto',
              maxWidth: 520,
              padding: 18,
            }}
          >
            <h1 style={{ fontSize: 22, margin: '0 0 10px' }}>页面渲染异常</h1>
            <p style={{ margin: '0 0 12px' }}>{this.state.message}</p>
            <button type="button" onClick={() => window.location.reload()}>
              刷新页面
            </button>
          </section>
        </main>
      )
    }

    return this.props.children
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
)
