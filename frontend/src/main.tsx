import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import './index.css'
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster, toast } from 'sonner'
import { ApiError, errorMessage } from '@/api/http'
import { useLive } from '@/lib/live'
import { telemetry } from '@/lib/ws'
import { router } from '@/router'
import { llm } from '@/screens/ai/api'

let ollamaStartupCheck: ReturnType<typeof llm.ollamaStatus> | undefined

function OllamaStartupCheck() {
  useEffect(() => {
    let active = true
    toast.loading('Checking local Ollama', {
      id: 'ollama-startup-check',
      description: 'Sending a short local test to qwen3.5:4b.',
    })
    ollamaStartupCheck ??= llm.ollamaStatus()
    void ollamaStartupCheck
      .then((status) => {
        if (!active) return
        if (!status.reachable) {
          toast.error('Ollama is not responding', {
            id: 'ollama-startup-check',
            description: status.error || 'Start Ollama, then restart Alpha Harness to check again.',
          })
        } else if (!status.modelAvailable) {
          toast.warning(`${status.model} is not installed in Ollama`, {
            id: 'ollama-startup-check',
            description: `Run ollama run ${status.model}, then restart Alpha Harness to check again.`,
          })
        } else if (!status.working) {
          toast.error(`${status.model} did not answer the startup test`, {
            id: 'ollama-startup-check',
            description:
              status.error || 'Check the Ollama server and model, then restart Alpha Harness.',
          })
        } else {
          toast.success('Ollama is ready', {
            id: 'ollama-startup-check',
            description: `${status.model} answered the startup test.`,
          })
        }
      })
      .catch((error: unknown) => {
        if (active)
          toast.error('Could not check Ollama', {
            id: 'ollama-startup-check',
            description: errorMessage(error),
          })
      })
    return () => {
      active = false
    }
  }, [])

  return null
}

/** Any call BRAIN answers with a verification demand raises the global banner. */
const noteVerification = (error: unknown) => {
  if (error instanceof ApiError && error.body.verificationUrl)
    useLive.setState({ verificationUrl: error.body.verificationUrl })
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: noteVerification }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _result, mutation) => {
      noteVerification(error)
      // A mutation with its own onError, or one that shows its error inline, says it itself.
      if (!mutation.options.onError && !mutation.meta?.['inline']) toast.error(errorMessage(error))
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: false,
      // The backend says whether a failure is worth repeating: a 429 from BRAIN's throttle
      // is, the daily limit is not.
      retry: (count, error) => {
        if (count >= 2) return false
        if (error instanceof ApiError) return error.status === 0 || error.retryable
        return true
      },
    },
  },
})

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root element')

telemetry.connect()

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <OllamaStartupCheck />
      <Toaster
        theme="dark"
        position="bottom-right"
        toastOptions={{
          style: {
            background: 'var(--color-surface-3)',
            border: '1px solid var(--color-hairline-strong)',
            color: 'var(--color-ink)',
            borderRadius: 8,
            boxShadow: 'var(--shadow-float)',
          },
        }}
      />
    </QueryClientProvider>
  </StrictMode>,
)
