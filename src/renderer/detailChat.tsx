import { createRoot } from 'react-dom/client'
import { AppErrorBoundary } from './components/ErrorBoundary'
import { DetailChatPopover } from './components/DetailChatPopover'

void window.uniagent.getDetailWindow().then(initial => {
  createRoot(document.getElementById('root')!).render(
    <AppErrorBoundary>
      <DetailChatPopover {...initial} detached
        onClose={() => window.close()} onPromoted={() => {}} onSessionCreated={() => {}} />
    </AppErrorBoundary>
  )
}).catch(() => window.close())
