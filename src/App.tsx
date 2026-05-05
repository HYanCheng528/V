import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  FlaskConical,
  KeyRound,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  SidebarClose,
  SidebarOpen,
  ShieldCheck,
  Trash2,
  Zap,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import './App.css'

type TaskStatus = 'armed' | 'paused' | 'triggered' | 'selling' | 'sold' | 'dry_run_complete' | 'failed'
type AuthState = 'checking' | 'required' | 'authenticated'
type Tone = 'ok' | 'warn' | 'danger' | 'muted'
type SellPhase = 'confirmed' | 'pending' | 'pending_partial' | 'confirmed_remainder'

interface LargeBuySnapshot {
  poolAddress: string
  spendTokenAddress: string
  spendAmount: string
  minSpendAmount: string
  targetAmount?: string
}

interface LatencySnapshot {
  detectedAt?: string
  instructionAt?: string
  okxStartedAt?: string
  okxEndedAt?: string
  transactionPrepareStartedAt?: string
  transactionPreparedAt?: string
  transactionSignStartedAt?: string
  signedAt?: string
  broadcastStartedAt?: string
  broadcastAt?: string
  receiptAt?: string
  onchainSellBlockTimestamp?: string
  latencyMs?: number
  confirmationLatencyMs?: number
  buybackTxHash?: string
  buybackBlockNumber?: string
  buybackTransactionIndex?: number
  buybackBlockTimestamp?: string
  preconfirmedAt?: string
  preconfirmTxHash?: string
  prewarmUsed?: boolean
  sellTxHash?: string
  sellPhase?: SellPhase
  sellPercent?: number
  sellBlockNumber?: string
  sellTransactionIndex?: number
  chainLatencyMs?: number
  chainBlockDelta?: number
  onchainSequence?:
    | 'sell_after_buyback'
    | 'sell_same_block_after_buyback'
    | 'sell_same_block_before_buyback'
    | 'sell_before_buyback'
    | 'same_transaction'
    | 'unknown'
  onchainAnalysisAt?: string
  onchainAnalysisError?: string
  amountIn?: string
  dryRun?: boolean
  ultraFastPendingSell?: boolean
  triggerKind?: 'buyback' | 'large_buy'
  largeBuy?: LargeBuySnapshot
  cache?: {
    balanceSource?: 'cache' | 'live' | 'fixed'
    allowanceSource?: 'cache' | 'live'
    nonceSource?: 'cache'
    feeSource?: 'cache'
    nonce?: number
    gasFeeMultiplierBps?: number
  }
}

interface SellLegSnapshot {
  phase: SellPhase
  sellPercent?: number
  detectedAt?: string
  instructionAt?: string
  okxStartedAt?: string
  okxEndedAt?: string
  transactionPrepareStartedAt?: string
  transactionPreparedAt?: string
  transactionSignStartedAt?: string
  signedAt?: string
  broadcastStartedAt?: string
  broadcastAt?: string
  receiptAt?: string
  buybackTxHash?: string
  buybackBlockNumber?: string
  buybackTransactionIndex?: number
  buybackBlockTimestamp?: string
  preconfirmedAt?: string
  preconfirmTxHash?: string
  prewarmUsed?: boolean
  amountIn?: string
  sellTxHash?: string
  sellBlockNumber?: string
  sellTransactionIndex?: number
  onchainSellBlockTimestamp?: string
  latencyMs?: number
  confirmationLatencyMs?: number
  chainLatencyMs?: number
  chainBlockDelta?: number
  onchainSequence?: LatencySnapshot['onchainSequence']
  createdAt: string
}

interface SellTask {
  id: string
  label: string
  chainIndex: string
  tokenAddress: string
  toTokenAddress: string
  buybackAddress?: string
  sellWalletAddress?: string
  largeBuyEnabled?: boolean
  largeBuySpendTokenAddress?: string
  largeBuyPoolAddresses?: string[]
  largeBuyMinVirtualAmount?: string
  slippagePercent: number
  priceImpactProtectionPercent: number
  gasFeeMultiplierBps?: number
  triggerStartAt?: string
  triggerEndAt?: string
  enabled: boolean
  status: TaskStatus
  executeOnce: boolean
  ultraFastPendingSell?: boolean
  pendingSellPercent?: number
  firstBatchPreSign?: boolean
  advancedRemainderPreSign?: boolean
  notes?: string
  latency?: LatencySnapshot
  sellLegs?: SellLegSnapshot[]
  lastError?: string
  createdAt: string
  updatedAt: string
}

interface TaskEvent {
  id: string
  taskId?: string
  type: string
  message: string
  payload?: Record<string, unknown>
  createdAt: string
}

interface EventView {
  label: string
  summary: string
  details: string[]
  tone: Tone
}

interface Health {
  dryRun: boolean
  autoApproveOnSell: boolean
  okxConfigured: boolean
  rpcConfigured: boolean
  rpcMode: 'websocket' | 'http-polling'
  rpcBroadcastCount?: number
  rpcReadCount?: number
  rpcFallbackReadCount?: number
  flashblocksPendingLogsEnabled?: boolean
  flashblocksPendingLogWatchers?: number
  flashblocksPendingLogMode?: string
  flashblocksPendingRpcGroups?: number
  flashblocksHttpFallbackIntervalMs?: number
  executionCacheEnabled?: boolean
  executionCacheWatchers?: number
  walletExecutionCaches?: number
  signerWarmup?: {
    attempted: boolean
    ready: boolean
    durationMs?: number
    error?: string
  }
  gasFeeMultiplierBps?: number
  defaultChainIndex: string
  defaultToTokenAddress: string
  buybackSpendTokenAddress?: string
  signerAddress?: string
  sellWalletAddress?: string
  adminTokenRequired: boolean
  activeWatchers: number
}

interface TaskForm {
  label: string
  chainIndex: string
  tokenAddress: string
  toTokenAddress: string
  buybackAddress: string
  sellWalletAddress: string
  largeBuyEnabled: boolean
  largeBuySpendTokenAddress: string
  largeBuyPoolAddresses: string
  largeBuyMinVirtualAmount: string
  slippagePercent: string
  priceImpactProtectionPercent: string
  gasFeeMultiplier: string
  triggerStartAt: string
  triggerEndAt: string
  ultraFastPendingSell: boolean
  pendingSellPercent: string
  firstBatchPreSign: boolean
  advancedRemainderPreSign: boolean
  notes: string
}

interface CacheSnapshot {
  balance?: string
  allowance?: string
  spender?: string
  nonce?: string
  createdAt?: string
}

const initialForm: TaskForm = {
  label: '',
  chainIndex: '8453',
  tokenAddress: '',
  toTokenAddress: '0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b',
  buybackAddress: '',
  sellWalletAddress: '',
  largeBuyEnabled: false,
  largeBuySpendTokenAddress: '0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b',
  largeBuyPoolAddresses: '',
  largeBuyMinVirtualAmount: '',
  slippagePercent: '1',
  priceImpactProtectionPercent: '90',
  gasFeeMultiplier: '1',
  triggerStartAt: '',
  triggerEndAt: '',
  ultraFastPendingSell: false,
  pendingSellPercent: '100',
  firstBatchPreSign: false,
  advancedRemainderPreSign: false,
  notes: '',
}

const statusText: Record<TaskStatus, string> = {
  armed: '监听中',
  paused: '已暂停',
  triggered: '已触发',
  selling: '卖出中',
  sold: '已卖出',
  dry_run_complete: '模拟完成',
  failed: '失败',
}

function App() {
  const [health, setHealth] = useState<Health | null>(null)
  const [tasks, setTasks] = useState<SellTask[]>([])
  const [events, setEvents] = useState<TaskEvent[]>([])
  const [form, setForm] = useState<TaskForm>(initialForm)
  const [adminToken, setAdminToken] = useState(() => localStorage.getItem('adminToken') ?? '')
  const [authState, setAuthState] = useState<AuthState>('checking')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [selectedTaskId, setSelectedTaskId] = useState<string>()
  const [pinnedSelectionId, setPinnedSelectionId] = useState<string>()
  const [showCreate, setShowCreate] = useState(false)
  const [tasksCollapsed, setTasksCollapsed] = useState(false)
  const [eventsCollapsed, setEventsCollapsed] = useState(false)

  const runningTasks = useMemo(
    () => tasks.filter((task) => !isCompletedTask(task) && task.status !== 'failed'),
    [tasks],
  )
  const completedTasks = useMemo(() => tasks.filter(isCompletedTask), [tasks])
  const failedTasks = useMemo(
    () => tasks.filter((task) => task.status === 'failed' && !isCompletedTask(task)),
    [tasks],
  )
  const activeTasks = useMemo(
    () => tasks.filter((task) => task.enabled && ['armed', 'triggered', 'selling'].includes(task.status)),
    [tasks],
  )

  const selectedTask = useMemo(() => {
    if (selectedTaskId) return tasks.find((task) => task.id === selectedTaskId)
    return runningTasks[0] ?? tasks[0]
  }, [runningTasks, selectedTaskId, tasks])
  const selectedEvents = useMemo(() => {
    if (!selectedTask) return events.slice(0, 40)
    const scoped = events.filter((event) => event.taskId === selectedTask.id || !event.taskId)
    return scoped.slice(0, 50)
  }, [events, selectedTask])
  const selectedCache = useMemo(
    () => latestCacheForTask(events, selectedTask?.id),
    [events, selectedTask?.id],
  )

  useEffect(() => {
    if (!tasks.length) {
      setSelectedTaskId(undefined)
      setPinnedSelectionId(undefined)
      return
    }
    if (!selectedTaskId) {
      setSelectedTaskId(runningTasks[0]?.id ?? tasks[0]?.id)
      return
    }
    if (tasks.some((task) => task.id === selectedTaskId)) {
      if (pinnedSelectionId === selectedTaskId) setPinnedSelectionId(undefined)
      return
    }
    if (pinnedSelectionId === selectedTaskId) return

    setSelectedTaskId(runningTasks[0]?.id ?? tasks[0]?.id)
  }, [pinnedSelectionId, runningTasks, selectedTaskId, tasks])

  function selectTask(taskId: string) {
    setPinnedSelectionId(undefined)
    setSelectedTaskId(taskId)
  }

  const api = useCallback(
    async <T = unknown,>(path: string, init: RequestInit = {}) => {
      const token = adminToken.trim() || localStorage.getItem('adminToken') || ''
      const headers = new Headers(init.headers)
      if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
      if (token) headers.set('Authorization', `Bearer ${token}`)

      const response = await fetch(path, { ...init, headers })
      if (!response.ok) {
        const data = await response.json().catch(() => null)
        throw new Error(data?.error ?? `HTTP ${response.status}`)
      }
      if (response.status === 204) return undefined as T
      return (await response.json()) as T
    },
    [adminToken],
  )

  const load = useCallback(async (showError = true) => {
    try {
      const nextHealth = await api<Health>('/api/health')
      setHealth(nextHealth)

      if (nextHealth.adminTokenRequired) {
        const token = adminToken.trim() || localStorage.getItem('adminToken')?.trim()
        if (!token) {
          setAuthState('required')
          setTasks([])
          setEvents([])
          return
        }

        try {
          await api('/api/auth/check')
        } catch {
          setAuthState('required')
          setTasks([])
          setEvents([])
          if (showError) setMessage('访问密码不正确或已失效')
          return
        }
      }

      const [nextTasks, nextEvents] = await Promise.all([
        api<SellTask[]>('/api/tasks'),
        api<TaskEvent[]>('/api/events'),
      ])
      setTasks(nextTasks)
      setEvents(nextEvents)
      setAuthState('authenticated')
    } catch (error) {
      if (showError) setMessage(errorMessage(error))
    }
  }, [adminToken, api])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(false), 3000)
    return () => window.clearInterval(timer)
  }, [load])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setMessage('')

    try {
      const task = await api<SellTask>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          gasFeeMultiplierBps: gasMultiplierToBps(form.gasFeeMultiplier, health?.gasFeeMultiplierBps),
          triggerStartAt: toIso(form.triggerStartAt),
          triggerEndAt: toIso(form.triggerEndAt),
          notes: form.notes || undefined,
        }),
      })
      setTasks((currentTasks) => [task, ...currentTasks.filter((currentTask) => currentTask.id !== task.id)])
      setPinnedSelectionId(task.id)
      setSelectedTaskId(task.id)
      setForm({
        ...initialForm,
        chainIndex: health?.defaultChainIndex ?? initialForm.chainIndex,
        toTokenAddress: health?.defaultToTokenAddress ?? initialForm.toTokenAddress,
        sellWalletAddress: health?.sellWalletAddress ?? health?.signerAddress ?? '',
        largeBuySpendTokenAddress: health?.buybackSpendTokenAddress ?? initialForm.largeBuySpendTokenAddress,
        gasFeeMultiplier: formatGasMultiplier(health?.gasFeeMultiplierBps),
      })
      setShowCreate(false)
      await load(false)
      setMessage('任务已创建')
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function taskAction(taskId: string, action: 'arm' | 'pause' | 'reset' | 'simulate-trigger') {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${taskId}/${action}`, { method: 'POST' })
      await load(false)
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function prepareApproval(taskId: string, approveUnlimited: boolean) {
    const confirmed = window.confirm(approvalPromptText(approveUnlimited))
    if (!confirmed) return

    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${taskId}/prepare-approval`, {
        method: 'POST',
        body: JSON.stringify({ approveUnlimited }),
      })
      await load(false)
      setMessage(approveUnlimited ? '无限授权请求已处理，确认上链后再启动任务。' : '预授权请求已处理，确认上链后再启动任务。')
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function toggleUltraFast(task: SellTask) {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ultraFastPendingSell: !task.ultraFastPendingSell,
          firstBatchPreSign: task.ultraFastPendingSell ? false : task.firstBatchPreSign,
          advancedRemainderPreSign: task.ultraFastPendingSell ? false : task.advancedRemainderPreSign,
        }),
      })
      await load(false)
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function toggleAdvancedPreSign(task: SellTask) {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ advancedRemainderPreSign: !task.advancedRemainderPreSign }),
      })
      await load(false)
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function toggleFirstBatchPreSign(task: SellTask) {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ firstBatchPreSign: !task.firstBatchPreSign }),
      })
      await load(false)
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function updatePendingSellPercent(taskId: string, pendingSellPercent: string) {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        body: JSON.stringify({ pendingSellPercent }),
      })
      await load(false)
      setMessage('Pending 分段比例已更新')
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function updateGasFeeMultiplier(taskId: string, gasFeeMultiplier: string) {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          gasFeeMultiplierBps: gasMultiplierToBps(gasFeeMultiplier, health?.gasFeeMultiplierBps),
        }),
      })
      await load(false)
      setMessage('Gas 倍率已更新')
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  function reuseTask(task: SellTask) {
    setForm({
      label: task.label,
      chainIndex: task.chainIndex,
      tokenAddress: task.tokenAddress,
      toTokenAddress: task.toTokenAddress,
      buybackAddress: task.buybackAddress ?? '',
      sellWalletAddress: task.sellWalletAddress ?? health?.sellWalletAddress ?? health?.signerAddress ?? '',
      largeBuyEnabled: Boolean(task.largeBuyEnabled),
      largeBuySpendTokenAddress: task.largeBuySpendTokenAddress ?? health?.buybackSpendTokenAddress ?? initialForm.largeBuySpendTokenAddress,
      largeBuyPoolAddresses: (task.largeBuyPoolAddresses ?? []).join('\n'),
      largeBuyMinVirtualAmount: task.largeBuyMinVirtualAmount ?? '',
      slippagePercent: String(task.slippagePercent),
      priceImpactProtectionPercent: String(task.priceImpactProtectionPercent),
      gasFeeMultiplier: formatGasMultiplier(task.gasFeeMultiplierBps ?? health?.gasFeeMultiplierBps),
      triggerStartAt: '',
      triggerEndAt: '',
      ultraFastPendingSell: Boolean(task.ultraFastPendingSell),
      pendingSellPercent: String(task.pendingSellPercent ?? 100),
      firstBatchPreSign: Boolean(task.firstBatchPreSign),
      advancedRemainderPreSign: Boolean(task.advancedRemainderPreSign),
      notes: task.notes ?? '',
    })
    setShowCreate(true)
    setMessage('参数已填入新建任务表单')
  }

  function openTx(txHash?: string) {
    if (!txHash) return
    window.open(`https://basescan.org/tx/${txHash}`, '_blank', 'noopener,noreferrer')
  }

  async function copyTx(txHash?: string) {
    if (!txHash) return
    await navigator.clipboard.writeText(txHash)
    setMessage('TX 已复制')
  }

  async function deleteTask(taskId: string) {
    setBusy(true)
    setMessage('')
    try {
      await api(`/api/tasks/${taskId}`, { method: 'DELETE' })
      if (selectedTaskId === taskId) {
        const fallbackTask =
          tasks.find((task) => task.id !== taskId && !isCompletedTask(task) && task.status !== 'failed') ??
          tasks.find((task) => task.id !== taskId)
        setSelectedTaskId(fallbackTask?.id)
      }
      if (pinnedSelectionId === taskId) setPinnedSelectionId(undefined)
      await load(false)
    } catch (error) {
      setMessage(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setMessage('')

    try {
      await api('/api/auth/check')
      localStorage.setItem('adminToken', adminToken.trim())
      setAuthState('authenticated')
      await load(false)
    } catch {
      localStorage.removeItem('adminToken')
      setAuthState('required')
      setMessage('访问密码不正确')
    } finally {
      setBusy(false)
    }
  }

  function logout() {
    localStorage.removeItem('adminToken')
    setAdminToken('')
    setAuthState('required')
    setTasks([])
    setEvents([])
    setMessage('已退出登录')
  }

  if (health?.adminTokenRequired && authState !== 'authenticated') {
    return (
      <AuthScreen
        busy={busy}
        message={message}
        token={adminToken}
        onSubmit={handleLogin}
        onTokenChange={setAdminToken}
      />
    )
  }

  return (
    <main className="app">
      <TopBar
        activeTasks={activeTasks.length}
        completedTasks={completedTasks.length}
        failedTasks={failedTasks.length}
        health={health}
        onLogout={health?.adminTokenRequired ? logout : undefined}
        onRefresh={() => void load()}
        busy={busy}
      />

      {message && <div className="message">{translateMessage(message)}</div>}

      <section className="statusStrip">
        <StatusTile
          icon={health?.rpcConfigured ? Wifi : WifiOff}
          label="后端/RPC"
          value={health?.rpcConfigured ? `${health.rpcMode} / ${health.rpcReadCount ?? 0}读 + ${health.rpcFallbackReadCount ?? 0}备 / ${health.rpcBroadcastCount ?? 0}广播` : '未连接'}
          tone={health?.rpcConfigured ? 'ok' : 'danger'}
        />
        <StatusTile
          icon={Radio}
          label="Pending"
          value={`${health?.flashblocksPendingLogWatchers ?? 0} 路 ${health?.flashblocksPendingLogMode ?? 'idle'} / ${health?.flashblocksPendingRpcGroups ?? 0} 组`}
          tone={(health?.flashblocksPendingLogWatchers ?? 0) > 0 ? 'ok' : 'warn'}
        />
        <StatusTile
          icon={Activity}
          label="执行缓存"
          value={`${health?.executionCacheWatchers ?? 0} 任务 / ${health?.walletExecutionCaches ?? 0} 钱包`}
          tone={(health?.executionCacheWatchers ?? 0) > 0 ? 'ok' : 'muted'}
        />
        <StatusTile
          icon={ShieldCheck}
          label="签名预热"
          value={health?.signerWarmup?.ready ? `${health.signerWarmup.durationMs ?? 0} ms` : '未就绪'}
          tone={health?.signerWarmup?.ready ? 'ok' : 'warn'}
        />
        <StatusTile
          icon={KeyRound}
          label="卖出钱包"
          value={compact(health?.sellWalletAddress ?? health?.signerAddress)}
          tone={health?.signerAddress ? 'ok' : 'warn'}
        />
      </section>

      <section className={`consoleGrid ${tasksCollapsed ? 'tasksCollapsed' : ''} ${eventsCollapsed ? 'eventsCollapsed' : ''}`}>
        <TaskSidebar
          busy={busy}
          collapsed={tasksCollapsed}
          onRefresh={() => void load()}
          onSelect={(taskId) => {
            selectTask(taskId)
            setShowCreate(false)
          }}
          onToggleCollapse={() => setTasksCollapsed((value) => !value)}
          selectedTaskId={selectedTaskId}
          setShowCreate={setShowCreate}
          showCreate={showCreate}
          tasks={tasks}
        />

        {showCreate ? (
          <CreateTaskPanel
            busy={busy}
            form={form}
            health={health}
            onCancel={() => setShowCreate(false)}
            onCreate={handleCreate}
            onFormChange={setForm}
          />
        ) : (
          <TaskConsole
            busy={busy}
            cache={selectedCache}
            health={health}
            onCopyTx={(txHash) => void copyTx(txHash)}
            onDelete={(taskId) => void deleteTask(taskId)}
            onOpenTx={openTx}
            onPrepareApproval={(taskId, approveUnlimited) => void prepareApproval(taskId, approveUnlimited)}
            onReuse={reuseTask}
            onTaskAction={(taskId, action) => void taskAction(taskId, action)}
            onToggleAdvancedPreSign={(task) => void toggleAdvancedPreSign(task)}
            onToggleFirstBatchPreSign={(task) => void toggleFirstBatchPreSign(task)}
            onToggleUltraFast={(task) => void toggleUltraFast(task)}
            onUpdateGasFeeMultiplier={(taskId, value) => void updateGasFeeMultiplier(taskId, value)}
            onUpdatePendingSellPercent={(taskId, value) => void updatePendingSellPercent(taskId, value)}
            task={selectedTask}
          />
        )}

        <EventTimeline
          collapsed={eventsCollapsed}
          events={selectedEvents}
          onToggleCollapse={() => setEventsCollapsed((value) => !value)}
        />
      </section>

      <HistoryTable
        busy={busy}
        tasks={completedTasks}
        onCopyTx={(txHash) => void copyTx(txHash)}
        onDelete={(taskId) => void deleteTask(taskId)}
        onOpenTx={openTx}
        onReuse={reuseTask}
      />

      {failedTasks.length > 0 && (
        <section className="panel failurePanel">
          <div className="panelHeader compactHeader">
            <h2>异常任务</h2>
            <span>{failedTasks.length}</span>
          </div>
          <div className="failureList">
            {failedTasks.map((task) => (
              <button
                className="failureRow"
                key={task.id}
                type="button"
                onClick={() => selectTask(task.id)}
              >
                <AlertTriangle size={15} />
                <span>{task.label}</span>
                <strong>{translateMessage(task.lastError ?? '任务失败')}</strong>
              </button>
            ))}
          </div>
        </section>
      )}
    </main>
  )
}

function TopBar({
  activeTasks,
  busy,
  completedTasks,
  failedTasks,
  health,
  onLogout,
  onRefresh,
}: {
  activeTasks: number
  busy: boolean
  completedTasks: number
  failedTasks: number
  health: Health | null
  onLogout?: () => void
  onRefresh: () => void
}) {
  return (
    <header className="topbar">
      <div>
        <p className="eyebrow">Virtuals Degen Claw</p>
        <h1>回购卖出监控台</h1>
      </div>
      <div className="topActions">
        <Metric label="运行" value={String(activeTasks)} tone={activeTasks > 0 ? 'ok' : 'muted'} />
        <Metric label="完成" value={String(completedTasks)} />
        <Metric label="异常" value={String(failedTasks)} tone={failedTasks > 0 ? 'warn' : 'muted'} />
        <Metric label="模式" value={health?.dryRun ? 'DRY' : 'LIVE'} tone={health?.dryRun ? 'warn' : 'ok'} />
        <button type="button" onClick={onRefresh} disabled={busy} title="刷新">
          <RefreshCw size={16} />
          刷新
        </button>
        {onLogout && (
          <button type="button" onClick={onLogout}>
            <KeyRound size={16} />
            退出
          </button>
        )}
      </div>
    </header>
  )
}

function StatusTile({
  icon: Icon,
  label,
  tone,
  value,
}: {
  icon: typeof Wifi
  label: string
  tone: Tone
  value: string
}) {
  return (
    <div className={`statusTile ${tone}`}>
      <Icon size={18} />
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function TaskSidebar({
  busy,
  collapsed,
  onRefresh,
  onSelect,
  onToggleCollapse,
  selectedTaskId,
  setShowCreate,
  showCreate,
  tasks,
}: {
  busy: boolean
  collapsed: boolean
  onRefresh: () => void
  onSelect: (taskId: string) => void
  onToggleCollapse: () => void
  selectedTaskId?: string
  setShowCreate: (value: boolean) => void
  showCreate: boolean
  tasks: SellTask[]
}) {
  if (collapsed) {
    return (
      <aside className="panel taskSidebar collapsedPanel">
        <button type="button" onClick={onToggleCollapse} title="展开任务">
          <SidebarOpen size={16} />
          任务
        </button>
        <strong>{tasks.length}</strong>
      </aside>
    )
  }

  return (
    <aside className="panel taskSidebar">
      <div className="panelHeader compactHeader">
        <div>
          <h2>任务</h2>
          <p>{tasks.length} 个记录</p>
        </div>
        <div className="headerButtons">
          <button type="button" onClick={onToggleCollapse} title="收起任务">
            <SidebarClose size={15} />
          </button>
          <button type="button" onClick={onRefresh} disabled={busy} title="刷新任务">
            <RefreshCw size={15} />
          </button>
          <button className="primaryButton" type="button" onClick={() => setShowCreate(!showCreate)} disabled={busy}>
            <Plus size={15} />
            新建
          </button>
        </div>
      </div>

      <div className="taskRows">
        {tasks.length === 0 ? (
          <div className="emptyState compact">暂无任务</div>
        ) : (
          tasks.map((task) => (
            <button
              className={`taskRow ${selectedTaskId === task.id ? 'selected' : ''}`}
              key={task.id}
              type="button"
              onClick={() => onSelect(task.id)}
            >
              <span className={`statusDot ${statusTone(task.status)}`} />
              <span>
                <strong>{task.label}</strong>
                <small>{compact(task.tokenAddress)}</small>
              </span>
              <em>{sellModeText(task)}</em>
              <StatusBadge status={task.status} />
            </button>
          ))
        )}
      </div>
    </aside>
  )
}

function CreateTaskPanel({
  busy,
  form,
  health,
  onCancel,
  onCreate,
  onFormChange,
}: {
  busy: boolean
  form: TaskForm
  health: Health | null
  onCancel: () => void
  onCreate: (event: FormEvent<HTMLFormElement>) => void
  onFormChange: (form: TaskForm) => void
}) {
  const defaultSellWallet = health?.sellWalletAddress ?? health?.signerAddress ?? ''
  const defaultToToken = health?.defaultToTokenAddress ?? initialForm.toTokenAddress
  const defaultSpendToken = health?.buybackSpendTokenAddress ?? initialForm.largeBuySpendTokenAddress

  function applyDefaults() {
    onFormChange({
      ...form,
      chainIndex: health?.defaultChainIndex ?? initialForm.chainIndex,
      toTokenAddress: defaultToToken,
      sellWalletAddress: form.sellWalletAddress || defaultSellWallet,
      largeBuySpendTokenAddress: form.largeBuySpendTokenAddress || defaultSpendToken,
      slippagePercent: form.slippagePercent || initialForm.slippagePercent,
      priceImpactProtectionPercent: form.priceImpactProtectionPercent || initialForm.priceImpactProtectionPercent,
      gasFeeMultiplier: form.gasFeeMultiplier || formatGasMultiplier(health?.gasFeeMultiplierBps),
    })
  }

  return (
    <section className="panel createPanel">
      <form className="createTaskForm" onSubmit={onCreate}>
        <div className="createHero">
          <div>
            <h2>新建监听任务</h2>
            <p>只需要先填代币、回购钱包和卖出参数；窗口、备注可以留空。</p>
          </div>
          <div className="headerButtons">
            <button type="button" onClick={applyDefaults} disabled={busy}>
              <RotateCcw size={15} />
              默认参数
            </button>
            <button type="button" onClick={onCancel} disabled={busy}>
              取消
            </button>
          </div>
        </div>

        <div className="createSection">
          <div className="createSectionHeader">
            <span>1</span>
            <div>
              <h3>监听对象</h3>
              <p>这部分决定程序监听谁买入哪个代币。</p>
            </div>
          </div>
          <div className="createGrid">
            <Field label="名称" hint="显示用，建议填代币简称。">
              <input
                value={form.label}
                onChange={(event) => onFormChange({ ...form, label: event.target.value })}
                placeholder="BL"
                required
              />
            </Field>
            <Field label="代币 CA" hint="你要卖出的目标代币合约。">
              <input
                className="addressInput"
                value={form.tokenAddress}
                onChange={(event) => onFormChange({ ...form, tokenAddress: event.target.value.trim() })}
                placeholder="0x..."
                pattern="^0x[a-fA-F0-9]{40}$"
                required
              />
            </Field>
            <Field label="回购钱包" hint="只监听这个地址买入后的代币流入。">
              <input
                className="addressInput"
                value={form.buybackAddress}
                onChange={(event) => onFormChange({ ...form, buybackAddress: event.target.value.trim() })}
                placeholder="0x..."
                pattern="^0x[a-fA-F0-9]{40}$"
              />
            </Field>
          </div>
          <label className="toggleCard">
            <input
              checked={form.largeBuyEnabled}
              onChange={(event) =>
                onFormChange({
                  ...form,
                  largeBuyEnabled: event.target.checked,
                  largeBuySpendTokenAddress: form.largeBuySpendTokenAddress || defaultSpendToken,
                })
              }
              type="checkbox"
            />
            <span>
              <strong>大额 VIRTUAL 买入信号</strong>
              <small>监听 VIRTUAL 转入指定池子，且同一笔交易里目标 token 从池子流出；达到阈值就触发卖出。</small>
            </span>
          </label>
          {form.largeBuyEnabled && (
            <div className="createGrid twoColumn">
              <Field label="VIRTUAL 阈值" hint="单笔买入消耗的 VIRTUAL 数量，例如 1000。">
                <input
                  value={form.largeBuyMinVirtualAmount}
                  onChange={(event) => onFormChange({ ...form, largeBuyMinVirtualAmount: event.target.value })}
                  inputMode="decimal"
                  placeholder="1000"
                  required={form.largeBuyEnabled}
                />
              </Field>
              <Field label="买入花费 Token" hint="默认 VIRTUAL；一般不用改。">
                <div className="inputWithAction">
                  <input
                    className="addressInput"
                    value={form.largeBuySpendTokenAddress}
                    onChange={(event) => onFormChange({ ...form, largeBuySpendTokenAddress: event.target.value.trim() })}
                    pattern="^0x[a-fA-F0-9]{40}$"
                    required={form.largeBuyEnabled}
                  />
                  <button
                    type="button"
                    onClick={() => onFormChange({ ...form, largeBuySpendTokenAddress: defaultSpendToken })}
                    disabled={busy}
                  >
                    VIRTUAL
                  </button>
                </div>
              </Field>
              <Field label="池地址" hint="填写 token/VIRTUAL 池地址；多个池可换行或逗号分隔。">
                <textarea
                  className="addressInput"
                  value={form.largeBuyPoolAddresses}
                  onChange={(event) => onFormChange({ ...form, largeBuyPoolAddresses: event.target.value })}
                  placeholder="0x..."
                  required={form.largeBuyEnabled}
                />
              </Field>
            </div>
          )}
        </div>

        <div className="createSection">
          <div className="createSectionHeader">
            <span>2</span>
            <div>
              <h3>卖出设置</h3>
              <p>这里影响成交速度和成交保护。</p>
            </div>
          </div>
          <div className="createGrid twoColumn">
            <Field label="卖出钱包" hint="留空会使用后端配置的钱包。">
              <div className="inputWithAction">
                <input
                  className="addressInput"
                  value={form.sellWalletAddress}
                  onChange={(event) => onFormChange({ ...form, sellWalletAddress: event.target.value.trim() })}
                  placeholder={defaultSellWallet ? compact(defaultSellWallet) : '默认使用后端钱包'}
                  pattern="^0x[a-fA-F0-9]{40}$"
                />
                <button
                  type="button"
                  onClick={() => onFormChange({ ...form, sellWalletAddress: defaultSellWallet })}
                  disabled={busy || !defaultSellWallet}
                >
                  默认
                </button>
              </div>
            </Field>
            <Field label="换出 Token" hint="V 本位默认换成 VIRTUAL。">
              <div className="inputWithAction">
                <input
                  className="addressInput"
                  value={form.toTokenAddress}
                  onChange={(event) => onFormChange({ ...form, toTokenAddress: event.target.value.trim() })}
                  pattern="^0x[a-fA-F0-9]{40}$"
                  required
                />
                <button
                  type="button"
                  onClick={() => onFormChange({ ...form, toTokenAddress: defaultToToken })}
                  disabled={busy}
                >
                  VIRTUAL
                </button>
              </div>
            </Field>
            <Field label="滑点 %" hint="越高越容易成交，但可能被更差价格吃掉。">
              <input
                value={form.slippagePercent}
                onChange={(event) => onFormChange({ ...form, slippagePercent: event.target.value })}
                inputMode="decimal"
                required
              />
            </Field>
            <Field label="价格保护 %" hint="OKX 价格影响保护，默认 90。">
              <input
                value={form.priceImpactProtectionPercent}
                onChange={(event) => onFormChange({ ...form, priceImpactProtectionPercent: event.target.value })}
                inputMode="decimal"
                required
              />
            </Field>
            <Field label="Gas 倍率" hint="1 = 当前 fast gas；1.2 = 额外加 20%。">
              <input
                value={form.gasFeeMultiplier}
                onChange={(event) => onFormChange({ ...form, gasFeeMultiplier: event.target.value })}
                inputMode="decimal"
                min="1"
                max="5"
                step="0.05"
                type="number"
                required
              />
            </Field>
          </div>
          <label className="toggleCard">
            <input
              checked={form.ultraFastPendingSell}
              onChange={(event) =>
                onFormChange({
                  ...form,
                  ultraFastPendingSell: event.target.checked,
                  firstBatchPreSign: event.target.checked ? form.firstBatchPreSign : false,
                  advancedRemainderPreSign: event.target.checked ? form.advancedRemainderPreSign : false,
                })
              }
              type="checkbox"
            />
            <span>
              <strong>极速 pending 卖出</strong>
              <small>实验模式：看到 pending 信号就卖，速度更快，但链上顺序风险更高。</small>
            </span>
          </label>
          {form.ultraFastPendingSell && (
            <div className="splitSetting">
              <div>
                <strong>Pending 先卖 {form.pendingSellPercent || 100}%</strong>
                <small>剩余部分会等回购交易正式确认后再卖。默认 100% 保持原来的极速全卖。</small>
              </div>
              <div className="rangeRow">
                <input
                  max="100"
                  min="1"
                  onChange={(event) => onFormChange({ ...form, pendingSellPercent: event.target.value })}
                  step="1"
                  type="range"
                  value={form.pendingSellPercent}
                />
                <input
                  max="100"
                  min="1"
                  onChange={(event) => onFormChange({ ...form, pendingSellPercent: event.target.value })}
                  step="1"
                  type="number"
                  value={form.pendingSellPercent}
                />
              </div>
            </div>
          )}
          {form.ultraFastPendingSell && (
            <label className="toggleCard">
              <input
                checked={form.firstBatchPreSign}
                onChange={(event) => onFormChange({ ...form, firstBatchPreSign: event.target.checked })}
                type="checkbox"
              />
              <span>
                <strong>实验：第一批预签</strong>
                <small>提前签好第一批，pending 信号出现后直接广播；失效会回退实时卖。</small>
              </span>
            </label>
          )}
          {form.ultraFastPendingSell && Number(form.pendingSellPercent || 100) < 100 && (
            <label className="toggleCard">
              <input
                checked={form.advancedRemainderPreSign}
                onChange={(event) => onFormChange({ ...form, advancedRemainderPreSign: event.target.checked })}
                type="checkbox"
              />
              <span>
                <strong>高级极速：第二批预签</strong>
                <small>提前签好剩余部分，回购确认后直接广播；预签失败会自动回退实时卖。</small>
              </span>
            </label>
          )}
        </div>

        <div className="createSection">
          <div className="createSectionHeader">
            <span>3</span>
            <div>
              <h3>可选限制</h3>
              <p>不填时间窗口就是持续监听，适合手动启动/暂停。</p>
            </div>
          </div>
          <div className="createGrid twoColumn">
            <Field label="开始时间" hint="早于这个时间的事件会跳过。">
              <input
                value={form.triggerStartAt}
                onChange={(event) => onFormChange({ ...form, triggerStartAt: event.target.value })}
                type="datetime-local"
              />
            </Field>
            <Field label="结束时间" hint="超过这个时间后不会触发卖出。">
              <input
                value={form.triggerEndAt}
                onChange={(event) => onFormChange({ ...form, triggerEndAt: event.target.value })}
                type="datetime-local"
              />
            </Field>
          </div>
          <Field label="备注" hint="只做记录，不影响卖出。">
            <textarea value={form.notes} onChange={(event) => onFormChange({ ...form, notes: event.target.value })} />
          </Field>
        </div>

        <div className="createFooter">
          <div>
            <strong>{form.ultraFastPendingSell ? `极速 ${form.pendingSellPercent || 100}%` : '确认模式'}</strong>
            <span>{compact(form.tokenAddress)} {'->'} {compact(form.toTokenAddress)}</span>
          </div>
          <button className="primaryButton" type="submit" disabled={busy}>
            <Play size={15} />
            创建并监听
          </button>
        </div>
      </form>
    </section>
  )
}

function Field({
  children,
  hint,
  label,
}: {
  children: ReactNode
  hint?: string
  label: string
}) {
  return (
    <label className="formField">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}

function TaskConsole({
  busy,
  cache,
  health,
  onCopyTx,
  onDelete,
  onOpenTx,
  onPrepareApproval,
  onReuse,
  onTaskAction,
  onToggleAdvancedPreSign,
  onToggleFirstBatchPreSign,
  onToggleUltraFast,
  onUpdateGasFeeMultiplier,
  onUpdatePendingSellPercent,
  task,
}: {
  busy: boolean
  cache?: CacheSnapshot
  health: Health | null
  onCopyTx: (txHash?: string) => void
  onDelete: (taskId: string) => void
  onOpenTx: (txHash?: string) => void
  onPrepareApproval: (taskId: string, approveUnlimited: boolean) => void
  onReuse: (task: SellTask) => void
  onTaskAction: (taskId: string, action: 'arm' | 'pause' | 'reset' | 'simulate-trigger') => void
  onToggleAdvancedPreSign: (task: SellTask) => void
  onToggleFirstBatchPreSign: (task: SellTask) => void
  onToggleUltraFast: (task: SellTask) => void
  onUpdateGasFeeMultiplier: (taskId: string, value: string) => void
  onUpdatePendingSellPercent: (taskId: string, value: string) => void
  task?: SellTask
}) {
  const [pendingPercentInput, setPendingPercentInput] = useState('100')
  const [gasMultiplierInput, setGasMultiplierInput] = useState('1')

  useEffect(() => {
    setPendingPercentInput(String(task?.pendingSellPercent ?? 100))
  }, [task?.id, task?.pendingSellPercent])

  useEffect(() => {
    setGasMultiplierInput(formatGasMultiplier(task?.gasFeeMultiplierBps ?? health?.gasFeeMultiplierBps))
  }, [health?.gasFeeMultiplierBps, task?.gasFeeMultiplierBps, task?.id])

  if (!task) {
    return (
      <section className="panel taskConsole">
        <div className="emptyState">选择或创建一个任务</div>
      </section>
    )
  }

  const latency = task.latency
  const allowance = allowanceStatus(cache)
  const isPaused = task.status === 'paused'
  const pendingPercentNumber = Number(pendingPercentInput || task.pendingSellPercent || 100)
  const gasFeeMultiplierBps = task.gasFeeMultiplierBps ?? health?.gasFeeMultiplierBps

  return (
    <section className="panel taskConsole">
      <div className="consoleHeader">
        <div>
          <div className="titleLine">
            <h2>{task.label}</h2>
            <StatusBadge status={task.status} />
            {task.ultraFastPendingSell && <span className="modePill">{sellModeText(task, latency)}</span>}
          </div>
          <p>{compact(task.tokenAddress)} {'->'} {compact(task.toTokenAddress)}</p>
        </div>
        <div className="consolePrimaryActions">
          {isPaused ? (
            <button className="primaryButton" type="button" onClick={() => onTaskAction(task.id, 'arm')} disabled={busy}>
              <Play size={16} />
              启动
            </button>
          ) : (
            <button type="button" onClick={() => onTaskAction(task.id, 'pause')} disabled={busy}>
              <Pause size={16} />
              暂停
            </button>
          )}
          <button type="button" onClick={() => onPrepareApproval(task.id, false)} disabled={busy}>
            <KeyRound size={16} />
            预授权
          </button>
          <button className="warningButton" type="button" onClick={() => onPrepareApproval(task.id, true)} disabled={busy}>
            <ShieldCheck size={16} />
            无限授权
          </button>
        </div>
      </div>

      <div className="readinessGrid">
        <ReadinessCard label="Pending监听" value={`${health?.flashblocksPendingLogWatchers ?? 0} 路 / ${health?.flashblocksPendingRpcGroups ?? 0} 组`} tone={(health?.flashblocksPendingLogWatchers ?? 0) > 0 && task.enabled ? 'ok' : 'warn'} />
        <ReadinessCard label="余额" value={formatTokenUnits(cache?.balance)} tone={cache?.balance && cache.balance !== '0' ? 'ok' : 'warn'} />
        <ReadinessCard label="授权" value={allowance.label} tone={allowance.tone} />
        <ReadinessCard label="Nonce" value={cache?.nonce ?? text(task.latency?.cache?.nonce) ?? '-'} tone="muted" />
      </div>

      {task.lastError && <div className="errorText">{translateMessage(task.lastError)}</div>}
      {hasAllowanceError(task) && <ApprovalNotice urgent />}

      <div className="factGrid">
        <Fact label="回购钱包" value={compact(task.buybackAddress)} />
        <Fact label="大额买入" value={largeBuyConfigText(task)} />
        <Fact label="买入池" value={largeBuyPoolsText(task)} />
        <Fact label="卖出钱包" value={compact(task.sellWalletAddress ?? health?.sellWalletAddress ?? health?.signerAddress)} />
        <Fact label="滑点" value={`${task.slippagePercent}%`} />
        <Fact label="价格保护" value={`${task.priceImpactProtectionPercent}%`} />
        <Fact label="Gas倍率" value={gasMultiplierText(gasFeeMultiplierBps)} />
        <Fact label="Pending比例" value={pendingSplitText(task)} />
        <Fact label="第一批预签" value={firstBatchPreSignText(task)} />
        <Fact label="高级极速" value={advancedPreSignText(task)} />
        <Fact label="窗口开始" value={formatTime(task.triggerStartAt)} />
        <Fact label="窗口结束" value={formatTime(task.triggerEndAt)} />
        <Fact label="缓存时间" value={formatTime(cache?.createdAt)} />
        <Fact label="Spender" value={compact(cache?.spender)} />
      </div>

      <div className="splitControl gasControl">
        <div>
          <strong>Gas 倍率</strong>
          <small>只影响本程序缓存 fee 的放大倍率。1 = 默认；1.2 = 加 20%；最高 5。</small>
        </div>
        <input
          max="5"
          min="1"
          onChange={(event) => setGasMultiplierInput(event.target.value)}
          step="0.05"
          type="number"
          value={gasMultiplierInput}
        />
        <button
          type="button"
          onClick={() => onUpdateGasFeeMultiplier(task.id, gasMultiplierInput)}
          disabled={busy}
        >
          保存
        </button>
      </div>

      {task.ultraFastPendingSell && (
        <div className="splitControl">
          <div>
            <strong>Pending 先卖比例</strong>
            <small>100% = 全部 pending 卖；50% = pending 先卖一半，回购确认后卖剩余。</small>
          </div>
          <input
            max="100"
            min="1"
            onChange={(event) => setPendingPercentInput(event.target.value)}
            step="1"
            type="number"
            value={pendingPercentInput}
          />
          <button
            type="button"
            onClick={() => onUpdatePendingSellPercent(task.id, pendingPercentInput)}
            disabled={busy}
          >
            保存
          </button>
          <button
            className={task.firstBatchPreSign ? 'warningButton' : undefined}
            type="button"
            onClick={() => onToggleFirstBatchPreSign(task)}
            disabled={busy}
            title="实验功能：pending 信号出现后直接广播提前签好的第一批"
          >
            <Zap size={15} />
            {task.firstBatchPreSign ? '一批预签开' : '一批预签关'}
          </button>
          <button
            className={task.advancedRemainderPreSign ? 'warningButton' : undefined}
            type="button"
            onClick={() => onToggleAdvancedPreSign(task)}
            disabled={busy || pendingPercentNumber >= 100}
            title="只在 pending 分批卖时生效"
          >
            <Zap size={15} />
            {task.advancedRemainderPreSign ? '预签开' : '预签关'}
          </button>
        </div>
      )}

      <OnchainBoard latency={latency} />
      <LatencyBoard latency={latency} />
      <SellLegBoard legs={task.sellLegs} onOpenTx={onOpenTx} />

      <div className="secondaryActions">
        <button
          className={task.ultraFastPendingSell ? 'warningButton' : undefined}
          type="button"
          onClick={() => onToggleUltraFast(task)}
          disabled={busy}
        >
          <Zap size={15} />
          {task.ultraFastPendingSell ? '极速开' : '极速关'}
        </button>
        <button type="button" onClick={() => onTaskAction(task.id, 'simulate-trigger')} disabled={busy || !health?.dryRun}>
          <FlaskConical size={15} />
          模拟
        </button>
        <button type="button" onClick={() => onTaskAction(task.id, 'reset')} disabled={busy}>
          <RotateCcw size={15} />
          重置
        </button>
        <button type="button" onClick={() => onReuse(task)} disabled={busy}>
          <Copy size={15} />
          复用
        </button>
        <button type="button" onClick={() => onOpenTx(latency?.buybackTxHash)} disabled={!latency?.buybackTxHash}>
          <ExternalLink size={15} />
          回购TX
        </button>
        <button type="button" onClick={() => onOpenTx(latency?.sellTxHash)} disabled={!latency?.sellTxHash}>
          <ExternalLink size={15} />
          卖出TX
        </button>
        <button type="button" onClick={() => onCopyTx(latency?.sellTxHash)} disabled={!latency?.sellTxHash}>
          <Copy size={15} />
          复制TX
        </button>
        <button className="dangerButton" type="button" onClick={() => onDelete(task.id)} disabled={busy}>
          <Trash2 size={15} />
          删除
        </button>
      </div>
    </section>
  )
}

function EventTimeline({
  collapsed,
  events,
  onToggleCollapse,
}: {
  collapsed: boolean
  events: TaskEvent[]
  onToggleCollapse: () => void
}) {
  if (collapsed) {
    return (
      <aside className="panel eventTimeline collapsedPanel">
        <button type="button" onClick={onToggleCollapse} title="展开事件">
          <SidebarOpen size={16} />
          事件
        </button>
        <strong>{events.length}</strong>
      </aside>
    )
  }

  return (
    <aside className="panel eventTimeline">
      <div className="panelHeader compactHeader">
        <div>
          <h2>事件线</h2>
          <p>{events.length} 条</p>
        </div>
        <button type="button" onClick={onToggleCollapse} title="收起事件">
          <SidebarClose size={15} />
        </button>
      </div>
      <div className="timelineList">
        {events.length === 0 ? (
          <div className="emptyState compact">暂无事件</div>
        ) : (
          events.map((event) => {
            const view = describeEvent(event)
            return (
              <div className={`timelineItem ${view.tone}`} key={event.id}>
                <div className="timelineDot" />
                <time>{formatTime(event.createdAt)}</time>
                <div>
                  <strong>{view.label}</strong>
                  <p>{view.summary}</p>
                  {view.details.length > 0 && <small>{view.details.join(' | ')}</small>}
                </div>
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}

function HistoryTable({
  busy,
  onCopyTx,
  onDelete,
  onOpenTx,
  onReuse,
  tasks,
}: {
  busy: boolean
  onCopyTx: (txHash?: string) => void
  onDelete: (taskId: string) => void
  onOpenTx: (txHash?: string) => void
  onReuse: (task: SellTask) => void
  tasks: SellTask[]
}) {
  return (
    <section className="panel historyPanel">
      <div className="panelHeader compactHeader">
        <div>
          <h2>成交历史</h2>
          <p>{tasks.length} 笔</p>
        </div>
      </div>
      <div className="historyTableWrap">
        <table className="historyTable">
          <thead>
            <tr>
              <th>时间</th>
              <th>Token</th>
              <th>模式</th>
              <th>链上结果</th>
              <th>数量</th>
              <th>指令到广播</th>
              <th>OKX</th>
              <th>签名</th>
              <th>RPC</th>
              <th>TX</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {tasks.length === 0 ? (
              <tr>
                <td colSpan={11}>暂无成交记录</td>
              </tr>
            ) : (
              tasks.slice(0, 20).map((task) => {
                const latency = task.latency
                return (
                  <tr key={task.id}>
                    <td>{formatTime(latency?.onchainSellBlockTimestamp ?? task.updatedAt)}</td>
                    <td>
                      <strong>{task.label}</strong>
                      <small>{compact(task.tokenAddress)}</small>
                    </td>
                    <td>{sellModeText(task, latency)}</td>
                    <td>{onchainSequenceText(latency)}</td>
                    <td>{formatTokenUnits(latency?.amountIn)}</td>
                    <td>{sendLatencyText(latency) ?? '-'}</td>
                    <td>{durationText(latency?.okxStartedAt, latency?.okxEndedAt) ?? '-'}</td>
                    <td>{durationText(latency?.transactionSignStartedAt, latency?.signedAt) ?? '-'}</td>
                    <td>{durationText(latency?.broadcastStartedAt, latency?.broadcastAt) ?? '-'}</td>
                    <td>
                      <button type="button" onClick={() => onOpenTx(latency?.sellTxHash)} disabled={!latency?.sellTxHash}>
                        <ExternalLink size={14} />
                        卖出
                      </button>
                    </td>
                    <td>
                      <div className="tableActions">
                        <button type="button" onClick={() => onCopyTx(latency?.sellTxHash)} disabled={!latency?.sellTxHash}>
                          <Copy size={14} />
                        </button>
                        <button type="button" onClick={() => onReuse(task)} disabled={busy}>
                          <Plus size={14} />
                        </button>
                        <button className="dangerButton" type="button" onClick={() => onDelete(task.id)} disabled={busy}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function AuthScreen({
  busy,
  message,
  token,
  onSubmit,
  onTokenChange,
}: {
  busy: boolean
  message: string
  token: string
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onTokenChange: (value: string) => void
}) {
  return (
    <main className="authShell">
      <form className="authCard" onSubmit={onSubmit}>
        <div className="authIcon">
          <ShieldCheck size={28} />
        </div>
        <p className="eyebrow">Virtuals Degen Claw</p>
        <h1>访问验证</h1>
        <label>
          安全访问密码
          <input
            autoFocus
            value={token}
            onChange={(event) => onTokenChange(event.target.value)}
            placeholder="输入 ADMIN_TOKEN"
            type="password"
          />
        </label>
        <button className="primaryButton" type="submit" disabled={busy || token.trim().length === 0}>
          <KeyRound size={16} />
          进入面板
        </button>
        {message && <p className="authMessage">{message}</p>}
      </form>
    </main>
  )
}

function Metric({ label, value, tone = 'muted' }: { label: string; value: string; tone?: Tone }) {
  return (
    <div className={`metric ${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function StatusBadge({ status }: { status: TaskStatus }) {
  const Icon = status === 'sold' ? CheckCircle2 : status === 'failed' ? AlertTriangle : Radio
  return (
    <span className={`statusBadge ${status}`}>
      <Icon size={14} />
      {statusText[status]}
    </span>
  )
}

function ReadinessCard({ label, tone, value }: { label: string; tone: Tone; value: string }) {
  return (
    <div className={`readinessCard ${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="fact">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function LatencyBoard({ latency }: { latency?: LatencySnapshot }) {
  const pendingAt = pendingSignalAt(latency)
  const items: Array<[string, string | undefined]> = [
    ['卖出阶段', sellPhaseText(latency?.sellPhase)],
    ['卖出比例', sellPercentText(latency)],
    ['Pending时间', pendingAt],
    ['检测/确认', latency?.detectedAt],
    ['指令', latency?.instructionAt],
    ['Pending到指令', durationText(pendingAt, latency?.instructionAt)],
    ['Pending到广播', durationText(pendingAt, latency?.broadcastAt)],
    ['发现到广播', durationText(latency?.detectedAt, latency?.broadcastAt)],
    ['指令到广播', sendLatencyText(latency)],
    ['OKX', durationText(latency?.okxStartedAt, latency?.okxEndedAt)],
    ['准备TX', durationText(latency?.transactionPrepareStartedAt, latency?.transactionPreparedAt)],
    ['签名', durationText(latency?.transactionSignStartedAt, latency?.signedAt)],
    ['RPC广播', durationText(latency?.broadcastStartedAt, latency?.broadcastAt)],
    ['确认耗时', confirmationLatencyText(latency)],
  ]

  return (
    <MetricBoard title="程序耗时" items={items} />
  )
}

function OnchainBoard({ latency }: { latency?: LatencySnapshot }) {
  const items: Array<[string, string | undefined]> = [
    ['结论', onchainSequenceText(latency)],
    ['链上延迟', chainLatencyText(latency)],
    ['区块差', blockDeltaText(latency)],
    ['回购位置', txPositionText(latency?.buybackBlockNumber, latency?.buybackTransactionIndex)],
    ['卖出位置', txPositionText(latency?.sellBlockNumber, latency?.sellTransactionIndex)],
    ['回购块时', latency?.buybackBlockTimestamp],
    ['卖出块时', latency?.onchainSellBlockTimestamp],
    ['分析时间', latency?.onchainAnalysisAt],
  ]

  return <MetricBoard title="链上结果" items={items} warning={latency?.onchainAnalysisError} />
}

function SellLegBoard({
  legs,
  onOpenTx,
}: {
  legs?: SellLegSnapshot[]
  onOpenTx: (txHash?: string) => void
}) {
  if (!legs?.length) return null
  const showSeparateTimelines = legs.length > 1

  return (
    <section className="metricBlock">
      <div className="metricBlockHeader">
        <h3>分段卖出</h3>
        <span>{legs.length} 笔</span>
      </div>
      <div className="sellLegTable">
        {legs.map((leg, index) => (
          <div key={`${leg.sellTxHash ?? leg.createdAt}-${index}`}>
            <span>{sellPhaseText(leg.phase)}</span>
            <strong>{leg.phase === 'confirmed_remainder' ? '剩余' : percentText(leg.sellPercent)}</strong>
            <em>{formatTokenUnits(leg.amountIn)}</em>
            <small>{sendLatencyText(legToLatency(leg))} / {onchainSequenceLabel(leg.onchainSequence)}</small>
            <button type="button" onClick={() => onOpenTx(leg.sellTxHash)} disabled={!leg.sellTxHash}>
              <ExternalLink size={13} />
              TX
            </button>
          </div>
        ))}
      </div>
      {showSeparateTimelines && (
        <div className="legTimelineGrid">
          {legs.map((leg, index) => (
            <SellLegTimeline key={`${leg.sellTxHash ?? leg.createdAt}-timeline-${index}`} index={index} leg={leg} />
          ))}
        </div>
      )}
    </section>
  )
}

function SellLegTimeline({ index, leg }: { index: number; leg: SellLegSnapshot }) {
  const latency = legToLatency(leg)
  const pendingAt = pendingSignalAt(latency)
  const items: Array<[string, string | undefined]> = [
    ['阶段', sellPhaseText(leg.phase)],
    ['比例', leg.phase === 'confirmed_remainder' ? '剩余全部' : percentText(leg.sellPercent)],
    ['数量', formatTokenUnits(leg.amountIn)],
    ['Pending时间', pendingAt],
    ['检测/确认', latency.detectedAt],
    ['指令', latency.instructionAt],
    ['广播', latency.broadcastAt],
    ['上链', latency.receiptAt],
    ['Pending到广播', durationText(pendingAt, latency.broadcastAt)],
    ['指令到广播', sendLatencyText(latency)],
    ['OKX', durationText(latency.okxStartedAt, latency.okxEndedAt)],
    ['签名', durationText(latency.transactionSignStartedAt, latency.signedAt)],
    ['RPC广播', durationText(latency.broadcastStartedAt, latency.broadcastAt)],
    ['确认耗时', confirmationLatencyText(latency)],
    ['链上结论', onchainSequenceText(latency)],
    ['区块差', blockDeltaText(latency)],
  ]

  return <InlineMetricBoard title={`第 ${index + 1} 批`} items={items} />
}

function legToLatency(leg: SellLegSnapshot): LatencySnapshot {
  return {
    detectedAt: leg.detectedAt,
    instructionAt: leg.instructionAt,
    okxStartedAt: leg.okxStartedAt,
    okxEndedAt: leg.okxEndedAt,
    transactionPrepareStartedAt: leg.transactionPrepareStartedAt,
    transactionPreparedAt: leg.transactionPreparedAt,
    transactionSignStartedAt: leg.transactionSignStartedAt,
    signedAt: leg.signedAt,
    broadcastStartedAt: leg.broadcastStartedAt,
    broadcastAt: leg.broadcastAt,
    receiptAt: leg.receiptAt,
    buybackTxHash: leg.buybackTxHash,
    buybackBlockNumber: leg.buybackBlockNumber,
    buybackTransactionIndex: leg.buybackTransactionIndex,
    buybackBlockTimestamp: leg.buybackBlockTimestamp,
    preconfirmedAt: leg.preconfirmedAt,
    preconfirmTxHash: leg.preconfirmTxHash,
    prewarmUsed: leg.prewarmUsed,
    sellPhase: leg.phase,
    sellPercent: leg.sellPercent,
    sellTxHash: leg.sellTxHash,
    sellBlockNumber: leg.sellBlockNumber,
    sellTransactionIndex: leg.sellTransactionIndex,
    onchainSellBlockTimestamp: leg.onchainSellBlockTimestamp,
    latencyMs: leg.latencyMs,
    confirmationLatencyMs: leg.confirmationLatencyMs,
    chainLatencyMs: leg.chainLatencyMs,
    chainBlockDelta: leg.chainBlockDelta,
    onchainSequence: leg.onchainSequence,
    amountIn: leg.amountIn,
  }
}

function InlineMetricBoard({ items, title }: { items: Array<[string, unknown]>; title: string }) {
  return (
    <div className="legTimelineCard">
      <div className="metricBlockHeader">
        <h3>{title}</h3>
      </div>
      <div className="latencyBoard">
        {items.map(([label, value]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>{metricValue(value)}</strong>
          </div>
        ))}
      </div>
    </div>
  )
}

function MetricBoard({
  items,
  title,
  warning,
}: {
  items: Array<[string, unknown]>
  title: string
  warning?: string
}) {
  return (
    <section className="metricBlock">
      <div className="metricBlockHeader">
        <h3>{title}</h3>
        {warning && <span>{translateMessage(warning)}</span>}
      </div>
      <div className="latencyBoard">
        {items.map(([label, value]) => (
          <div key={label}>
            <span>{label}</span>
            <strong>{metricValue(value)}</strong>
          </div>
        ))}
      </div>
    </section>
  )
}

function ApprovalNotice({ urgent = false }: { urgent?: boolean }) {
  const Icon = urgent ? AlertTriangle : KeyRound
  return (
    <div className={`approvalNotice ${urgent ? 'urgent' : ''}`}>
      <Icon size={16} />
      <div>
        <strong>{urgent ? '授权不足：这次不会继续卖出' : '授权提示'}</strong>
        <p>
          {urgent
            ? '先做预授权，等授权交易上链后再重置/启动任务。普通预授权只覆盖当前余额；后续加仓需要再授权。'
            : '预授权要提前完成；触发后才授权会多等一笔上链确认。普通预授权只覆盖当前余额，无限授权更快但只建议专用卖出钱包使用。'}
        </p>
      </div>
    </div>
  )
}

function isCompletedTask(task: SellTask) {
  return ['sold', 'dry_run_complete'].includes(task.status)
}

function hasAllowanceError(task: SellTask) {
  return Boolean(task.lastError?.includes('Allowance is too low'))
}

function sellModeText(task?: SellTask, latency?: LatencySnapshot) {
  const percent = task?.pendingSellPercent ?? latency?.sellPercent ?? 100
  if (task?.ultraFastPendingSell || latency?.ultraFastPendingSell) {
    if (percent < 100) return `极速${percentText(percent)}`
    if (latency?.sellPhase === 'confirmed_remainder') return '极速补卖'
    return '极速'
  }
  if (latency?.sellPhase === 'confirmed_remainder') return '补卖'
  return '确认'
}

function pendingSplitText(task: SellTask) {
  if (!task.ultraFastPendingSell) return '-'
  const percent = task.pendingSellPercent ?? 100
  return percent < 100 ? `${percentText(percent)} + 确认补卖` : '100%'
}

function advancedPreSignText(task: SellTask) {
  if (!task.ultraFastPendingSell || (task.pendingSellPercent ?? 100) >= 100) return '-'
  return task.advancedRemainderPreSign ? '第二批预签' : '关闭'
}

function firstBatchPreSignText(task: SellTask) {
  if (!task.ultraFastPendingSell) return '-'
  return task.firstBatchPreSign ? '实验开启' : '关闭'
}

function largeBuyConfigText(task: SellTask) {
  if (!task.largeBuyEnabled) return '-'
  return task.largeBuyMinVirtualAmount ? `>= ${task.largeBuyMinVirtualAmount} VIRTUAL` : '已开启'
}

function largeBuyPoolsText(task: SellTask) {
  const pools = task.largeBuyPoolAddresses ?? []
  if (!task.largeBuyEnabled || pools.length === 0) return '-'
  return pools.length === 1 ? compact(pools[0]) : `${pools.length} 个池`
}

function sellPhaseText(phase?: SellPhase) {
  switch (phase) {
    case 'pending':
      return 'Pending全卖'
    case 'pending_partial':
      return 'Pending先卖'
    case 'confirmed_remainder':
      return '确认补卖'
    case 'confirmed':
      return '确认卖出'
    default:
      return undefined
  }
}

function sellPercentText(latency?: LatencySnapshot) {
  if (!latency?.sellPhase) return undefined
  if (latency.sellPhase === 'confirmed_remainder') return '剩余全部'
  return percentText(latency.sellPercent)
}

function percentText(value?: number) {
  if (value === undefined) return '-'
  return `${Number.isInteger(value) ? value : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}%`
}

function statusTone(status: TaskStatus): Tone {
  if (status === 'failed') return 'danger'
  if (status === 'paused' || status === 'dry_run_complete') return 'warn'
  if (status === 'sold') return 'muted'
  return 'ok'
}

function latestCacheForTask(events: TaskEvent[], taskId?: string): CacheSnapshot | undefined {
  if (!taskId) return undefined
  const event = events.find((item) => item.taskId === taskId && item.type === 'execution_cache_ready')
  if (!event?.payload) return undefined
  return {
    balance: text(event.payload.balance),
    allowance: text(event.payload.allowance),
    spender: text(event.payload.spender),
    nonce: text(event.payload.nonce),
    createdAt: event.createdAt,
  }
}

function allowanceStatus(cache?: CacheSnapshot): { label: string; tone: Tone } {
  if (!cache?.allowance) return { label: '未知', tone: 'warn' }
  if (cache.allowance.length > 60) return { label: '无限', tone: 'ok' }
  const allowance = toBigInt(cache.allowance)
  const balance = toBigInt(cache.balance)
  if (allowance === undefined) return { label: '未知', tone: 'warn' }
  if (balance !== undefined && balance > 0n && allowance >= balance) return { label: '充足', tone: 'ok' }
  if (allowance > 0n) return { label: formatTokenUnits(cache.allowance), tone: 'warn' }
  return { label: '不足', tone: 'danger' }
}

function approvalPromptText(approveUnlimited: boolean) {
  if (approveUnlimited) {
    return [
      '无限授权提示',
      '这会给 OKX spender 最大 token 授权额度。',
      '优点：后续这个 token 新增余额通常不用再授权，触发卖出时少一次检查/授权阻塞，更适合抢速度。',
      '风险：授权会长期存在，只建议用于专用卖出钱包。',
      '确定继续吗？',
    ].join('\n\n')
  }

  return [
    '预授权提示',
    '这会按当前卖出钱包里的该 token 余额做授权。',
    '优点：授权范围更小。',
    '注意：如果之后又转入或买入更多该 token，需要再点一次预授权，否则触发卖出时可能因为授权不足失败。',
    '确定继续吗？',
  ].join('\n\n')
}

function describeEvent(event: TaskEvent): EventView {
  const payload = event.payload ?? {}
  const source = text(payload.source)
  const txHash = text(payload.txHash ?? payload.pendingTxHash)
  const latencyMs = nonNegativeText(payload.latencyMs)
  const sellPhase = text(payload.sellPhase) as SellPhase | undefined
  const sellPercent = Number(payload.sellPercent)
  const details = compactDetails([
    txHash && `TX ${compact(txHash)}`,
    text(payload.blockNumber) && `区块 ${text(payload.blockNumber)}`,
    sellPhase && `阶段 ${sellPhaseText(sellPhase)}`,
    Number.isFinite(sellPercent) && `比例 ${sellPhase === 'confirmed_remainder' ? '剩余全部' : percentText(sellPercent)}`,
    text(payload.signedTxHash) && `预签TX ${compact(text(payload.signedTxHash))}`,
    text(payload.nonce) && `Nonce ${text(payload.nonce)}`,
    text(payload.amount ?? payload.required ?? payload.approveAmount) &&
      `数量 ${formatTokenUnits(text(payload.amount ?? payload.required ?? payload.approveAmount))}`,
    text(payload.estimatedOutput) && `预计换出 ${formatTokenUnits(text(payload.estimatedOutput))}`,
    text(payload.priceImpactPercent) && `价格影响 ${text(payload.priceImpactPercent)}%`,
    text(payload.allowance) && `授权 ${formatTokenUnits(text(payload.allowance))}`,
    text(payload.spender) && `Spender ${compact(text(payload.spender))}`,
    text(payload.poolAddress) && `池 ${compact(text(payload.poolAddress))}`,
    text(payload.spendAmount) && `花费 ${formatTokenUnits(text(payload.spendAmount))}`,
    text(payload.minSpendAmount) && `阈值 ${formatTokenUnits(text(payload.minSpendAmount))}`,
    text(payload.targetAmount) && `买入 ${formatTokenUnits(text(payload.targetAmount))}`,
    text(payload.startsAt) && `启动 ${formatTime(text(payload.startsAt))}`,
    text(payload.endedAt) && `结束 ${formatTime(text(payload.endedAt))}`,
    text(payload.pendingRpcGroup) &&
      `Pending RPC ${text(payload.pendingRpcGroup)}/${text(payload.pendingRpcGroups) || '?'}`,
    text(payload.detectedAt) && `时间 ${formatTime(text(payload.detectedAt))}`,
    text(payload.ageMs) && `缓存 ${text(payload.ageMs)}ms`,
    text(payload.delayMs) && `等待 ${text(payload.delayMs)}ms`,
    latencyMs && `延迟 ${latencyMs}ms`,
    text(payload.confirmationLatencyMs) && `确认 ${text(payload.confirmationLatencyMs)}ms`,
    text(payload.okxMs) && `OKX ${text(payload.okxMs)}ms`,
    text(payload.prepareMs) && `准备 ${text(payload.prepareMs)}ms`,
    text(payload.signMs) && `签名 ${text(payload.signMs)}ms`,
    text(payload.broadcastRpcMs) && `RPC ${text(payload.broadcastRpcMs)}ms`,
    text(payload.sendMs) && `发送 ${text(payload.sendMs)}ms`,
    text(payload.chainLatencyMs) && `链上 ${text(payload.chainLatencyMs)}ms`,
    text(payload.chainBlockDelta) && `区块差 ${text(payload.chainBlockDelta)}`,
    text(payload.onchainSequence) && `结果 ${onchainSequenceLabel(text(payload.onchainSequence))}`,
    source && `来源 ${source}`,
  ])

  switch (event.type) {
    case 'pending_buyback_detected':
      return { label: '发现 pending', summary: 'Flashblocks 已看到回购信号。', details, tone: 'ok' }
    case 'pending_large_buy_detected':
      return { label: 'Pending大买', summary: 'Flashblocks 已看到大额 VIRTUAL 买入信号。', details, tone: 'ok' }
    case 'ultra_fast_pending_sell':
      return { label: '极速触发', summary: '极速模式直接用 pending 信号开始卖出。', details, tone: 'warn' }
    case 'large_buy_detected':
      return { label: '大额买入确认', summary: '已验证 VIRTUAL 进池且目标 token 出池。', details, tone: 'ok' }
    case 'buyback_detected':
      return {
        label: source === 'pending_ultra_fast' ? 'Pending触发' : '回购确认',
        summary: source === 'pending_ultra_fast' ? '未等正式确认，已进入卖出路径。' : '回购交易已经上链确认。',
        details,
        tone: source === 'pending_ultra_fast' ? 'warn' : 'ok',
      }
    case 'sell_started':
      return event.message.includes('broadcast')
        ? { label: '卖出广播', summary: '卖出交易已发送到 RPC。', details, tone: 'ok' }
        : { label: '开始卖出', summary: '开始读余额、检查授权并准备交易。', details, tone: 'ok' }
    case 'sell_finished':
      return {
        label: '卖出完成',
        summary:
          sellPhase === 'pending_partial'
            ? 'pending 部分卖出已确认，继续等回购确认后补卖。'
            : '卖出交易已经上链确认。',
        details,
        tone: 'ok',
      }
    case 'sell_failed':
      return { label: '卖出失败', summary: translateMessage(event.message), details, tone: 'danger' }
    case 'approval_started':
      return { label: '授权开始', summary: '正在发送 token 授权交易。', details, tone: 'warn' }
    case 'approval_finished':
      return { label: '授权完成', summary: 'token 授权交易已上链确认。', details, tone: 'ok' }
    case 'approval_skipped':
      return { label: '授权跳过', summary: translateMessage(event.message), details, tone: 'muted' }
    case 'pending_prewarm_ready':
      return { label: 'OKX预热', summary: '已提前拿到 OKX swap 报价。', details, tone: 'ok' }
    case 'pending_prewarm_used':
      return { label: '复用预热', summary: '卖出时复用了 pending 阶段的报价。', details, tone: 'ok' }
    case 'pending_prewarm_skipped':
    case 'pending_prewarm_failed':
      return { label: '预热异常', summary: translateMessage(event.message), details, tone: 'warn' }
    case 'pending_presign_ready':
      return { label: '二段预签', summary: '第二批交易已签好，等待回购确认后广播。', details, tone: 'ok' }
    case 'pending_presign_used':
      return { label: '预签广播', summary: '回购确认后直接广播了预签第二批。', details, tone: 'ok' }
    case 'pending_presign_skipped':
      return { label: '预签跳过', summary: translateMessage(event.message), details, tone: 'warn' }
    case 'pending_presign_failed':
      return { label: '预签异常', summary: translateMessage(event.message), details, tone: 'warn' }
    case 'execution_cache_ready':
      return { label: '缓存就绪', summary: '余额、授权、nonce、gas 已刷新。', details, tone: 'ok' }
    case 'execution_cache_error':
    case 'execution_cache_miss':
      return { label: '缓存异常', summary: translateMessage(event.message), details, tone: 'warn' }
    case 'watch_started':
      return { label: '链上监听', summary: '正式链上监听已启动。', details, tone: 'muted' }
    case 'watch_scheduled':
      return { label: '定时等待', summary: '任务还没到开始时间，到点后才会启动监听。', details, tone: 'muted' }
    case 'pending_watch_started':
      return { label: 'Pending监听', summary: 'Flashblocks pending 监听已启动。', details, tone: 'muted' }
    case 'watch_stopped':
    case 'pending_watch_stopped':
      return { label: '监听停止', summary: '监听已停止。', details, tone: 'muted' }
    case 'watch_skipped':
    case 'buyback_rejected':
      return { label: '监听跳过', summary: translateMessage(event.message), details, tone: 'warn' }
    case 'signer_warmup_ready':
      return { label: '签名预热', summary: '本地签名预热已完成。', details, tone: 'ok' }
    case 'signer_warmup_failed':
      return { label: '预热失败', summary: translateMessage(event.message), details, tone: 'warn' }
    case 'task_created':
      return { label: '任务创建', summary: '新任务已创建。', details, tone: 'muted' }
    case 'task_updated':
      return { label: '任务更新', summary: translateTaskUpdate(payload), details, tone: 'muted' }
    case 'task_deleted':
      return { label: '任务删除', summary: '任务已删除。', details, tone: 'muted' }
    case 'dry_run':
      return { label: '模拟模式', summary: 'DRY_RUN=true，本次没有广播真实交易。', details, tone: 'warn' }
    default:
      return { label: event.type, summary: translateMessage(event.message), details, tone: 'muted' }
  }
}

function translateMessage(message: string) {
  if (message.includes('Allowance is too low')) return '授权额度不足，请先点预授权。'
  if (message.includes('Token balance is 0')) return '卖出钱包余额为 0，无法卖出或授权。'
  if (message.includes('DRY_RUN=true')) return '当前是模拟模式，不会广播真实交易。'
  if (message.includes('outside trigger window')) return '事件不在任务设置的触发时间窗口内。'
  if (message.includes('tx.from is not')) return '交易发起人不是配置的回购地址，已拒绝。'
  if (message.includes('could not be found')) return 'RPC 暂时查不到区块或交易，通常是节点同步延迟。'
  if (message.includes('Too many request') || message.includes('Status: 429')) return 'RPC 被限流了，交易没有广播出去。'
  if (message.includes('socket has been closed')) return 'RPC WebSocket 已断开，pending HTTP 兜底仍会继续。'
  if (message.includes('unknown RPC error')) return 'RPC 返回未知错误，程序会尝试 HTTP 多节点兜底。'
  if (message.includes('cached nonce is not ready')) return '缓存 nonce 还没准备好，第二批预签已跳过。'
  if (message.includes('OKX prewarm quote is not ready')) return 'OKX 预热报价还没准备好，第二批预签已跳过。'
  if (message.includes('Pre-signed second batch broadcast failed')) return '第二批预签广播失败，已回退实时卖出。'
  if (message.includes('buyback receipt')) return '回购交易链上信息暂时未取到，不影响卖出交易本身。'
  if (message.includes('block timestamp')) return '区块时间暂时未取到，不影响卖出交易本身。'
  return message
}

function translateTaskUpdate(payload: Record<string, unknown>) {
  const status = text(payload.status)
  const enabled = payload.enabled
  if (!status) return '任务配置已更新。'
  const statusLabel = statusText[status as TaskStatus] ?? status
  if (enabled === false) return `任务状态变为 ${statusLabel}，监听已关闭。`
  return `任务状态变为 ${statusLabel}。`
}

function compactDetails(values: Array<string | undefined | false>) {
  return values.filter((value): value is string => Boolean(value))
}

function text(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
}

function toBigInt(value?: string) {
  if (!value || !/^\d+$/.test(value)) return undefined
  return BigInt(value)
}

function compact(address?: string) {
  if (!address) return '-'
  if (address.length <= 14) return address
  return `${address.slice(0, 6)}...${address.slice(-4)}`
}

function formatTokenUnits(value?: string) {
  if (!value) return '-'
  if (!/^\d+$/.test(value)) return value
  if (value.length > 60) return '无限'
  if (value.length <= 18) return value
  const integer = value.slice(0, -18) || '0'
  const fraction = value.slice(-18).replace(/0+$/, '').slice(0, 4)
  return fraction ? `${integer}.${fraction}` : integer
}

function formatTime(value?: string) {
  if (!value) return '-'
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return '-'
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(timestamp))
}

function metricValue(value: unknown) {
  const valueText = text(value)
  if (!valueText) return '-'
  return isDateText(valueText) ? formatTime(valueText) : valueText
}

function isDateText(value: string) {
  return /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value))
}

function durationText(start?: string, end?: string) {
  if (!start || !end) return undefined
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return undefined
  return `${Math.max(0, endMs - startMs)} ms`
}

function pendingSignalAt(latency?: LatencySnapshot) {
  if (!latency) return undefined
  return latency.preconfirmedAt ?? (latency.ultraFastPendingSell ? latency.detectedAt : undefined)
}

function sendLatencyText(latency?: LatencySnapshot) {
  if (!latency) return undefined
  if (latency.latencyMs !== undefined && latency.latencyMs >= 0) return `${latency.latencyMs} ms`
  return durationText(latency.instructionAt, latency.broadcastAt)
}

function confirmationLatencyText(latency?: LatencySnapshot) {
  if (!latency) return undefined
  if (latency.confirmationLatencyMs !== undefined && latency.confirmationLatencyMs >= 0) {
    return `${latency.confirmationLatencyMs} ms`
  }
  return durationText(latency.instructionAt, latency.receiptAt)
}

function chainLatencyText(latency?: LatencySnapshot) {
  if (!latency) return undefined
  if (latency.chainLatencyMs !== undefined) return `${latency.chainLatencyMs} ms`
  return signedDurationText(latency.buybackBlockTimestamp, latency.onchainSellBlockTimestamp)
}

function signedDurationText(start?: string, end?: string) {
  if (!start || !end) return undefined
  const startMs = Date.parse(start)
  const endMs = Date.parse(end)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return undefined
  return `${endMs - startMs} ms`
}

function blockDeltaText(latency?: LatencySnapshot) {
  if (latency?.chainBlockDelta !== undefined) return `${latency.chainBlockDelta} 块`
  const buybackBlock = toBigInt(latency?.buybackBlockNumber)
  const sellBlock = toBigInt(latency?.sellBlockNumber)
  if (buybackBlock === undefined || sellBlock === undefined) return undefined
  return `${sellBlock - buybackBlock} 块`
}

function txPositionText(blockNumber?: string, transactionIndex?: number) {
  if (!blockNumber) return undefined
  return transactionIndex === undefined ? `#${blockNumber}` : `#${blockNumber} / ${transactionIndex}`
}

function onchainSequenceText(latency?: LatencySnapshot) {
  return onchainSequenceLabel(latency?.onchainSequence)
}

function onchainSequenceLabel(sequence?: string) {
  switch (sequence) {
    case 'sell_after_buyback':
      return '卖在回购后'
    case 'sell_same_block_after_buyback':
      return '同区块回购后'
    case 'sell_same_block_before_buyback':
      return '同区块回购前'
    case 'sell_before_buyback':
      return '卖在回购前'
    case 'same_transaction':
      return '同一交易'
    case 'unknown':
      return '顺序未知'
    default:
      return '-'
  }
}

function nonNegativeText(value: unknown) {
  const valueText = text(value)
  if (!valueText) return undefined
  const valueNumber = Number(valueText)
  if (Number.isFinite(valueNumber) && valueNumber < 0) return undefined
  return valueText
}

function formatGasMultiplier(bps = 10_000) {
  return trimDecimal(String(bps / 10_000))
}

function gasMultiplierText(bps = 10_000) {
  return `${formatGasMultiplier(bps)}x`
}

function gasMultiplierToBps(value: string, fallbackBps = 10_000) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallbackBps
  return Math.min(50_000, Math.max(10_000, Math.round(parsed * 10_000)))
}

function trimDecimal(value: string) {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value
}

function toIso(value: string) {
  if (!value) return undefined
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return undefined
  return new Date(timestamp).toISOString()
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export default App
