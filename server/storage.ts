import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { AppState, EventType, SellTask, TaskEvent } from './types'

const initialState = (): AppState => ({
  meta: {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
  },
  tasks: [],
  events: [],
})

export class Storage {
  private state: AppState = initialState()
  private writeQueue = Promise.resolve()
  private readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  async init() {
    await mkdir(path.dirname(this.filePath), { recursive: true })

    try {
      const raw = await readFile(this.filePath, 'utf8')
      this.state = JSON.parse(raw) as AppState
    } catch {
      this.state = initialState()
      await this.persist()
    }
  }

  getState() {
    return structuredClone(this.state)
  }

  listTasks() {
    return structuredClone(this.state.tasks)
  }

  getTask(id: string) {
    const task = this.state.tasks.find((item) => item.id === id)
    return task ? structuredClone(task) : undefined
  }

  async createTask(input: Omit<SellTask, 'id' | 'createdAt' | 'updatedAt'>) {
    const now = new Date().toISOString()
    const task: SellTask = {
      ...input,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
    }

    this.state.tasks.unshift(task)
    await this.addEvent('task_created', `Created task ${task.label}`, task.id, {
      tokenAddress: task.tokenAddress,
      buybackAddress: task.buybackAddress,
      ultraFastPendingSell: task.ultraFastPendingSell,
      pendingSellPercent: task.pendingSellPercent,
      firstBatchPreSign: task.firstBatchPreSign,
      advancedRemainderPreSign: task.advancedRemainderPreSign,
      gasFeeMultiplierBps: task.gasFeeMultiplierBps,
      largeBuyEnabled: task.largeBuyEnabled,
      largeBuyPoolAddresses: task.largeBuyPoolAddresses,
      largeBuyMinVirtualAmount: task.largeBuyMinVirtualAmount,
    })
    await this.persist()
    return structuredClone(task)
  }

  async updateTask(id: string, patch: Partial<SellTask>) {
    const index = this.state.tasks.findIndex((task) => task.id === id)
    if (index === -1) return undefined

    const current = this.state.tasks[index]
    const updated: SellTask = {
      ...current,
      ...patch,
      id,
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    }

    this.state.tasks[index] = updated
    await this.addEvent('task_updated', `Updated task ${updated.label}`, id, {
      status: updated.status,
      enabled: updated.enabled,
      ultraFastPendingSell: updated.ultraFastPendingSell,
      pendingSellPercent: updated.pendingSellPercent,
      firstBatchPreSign: updated.firstBatchPreSign,
      advancedRemainderPreSign: updated.advancedRemainderPreSign,
      gasFeeMultiplierBps: updated.gasFeeMultiplierBps,
      largeBuyEnabled: updated.largeBuyEnabled,
      largeBuyPoolAddresses: updated.largeBuyPoolAddresses,
      largeBuyMinVirtualAmount: updated.largeBuyMinVirtualAmount,
    })
    await this.persist()
    return structuredClone(updated)
  }

  async deleteTask(id: string) {
    const task = this.state.tasks.find((item) => item.id === id)
    if (!task) return false

    this.state.tasks = this.state.tasks.filter((item) => item.id !== id)
    await this.addEvent('task_deleted', `Deleted task ${task.label}`, id)
    await this.persist()
    return true
  }

  async addEvent(
    type: EventType,
    message: string,
    taskId?: string,
    payload?: Record<string, unknown>,
  ) {
    const event: TaskEvent = {
      id: randomUUID(),
      type,
      message,
      taskId,
      payload,
      createdAt: new Date().toISOString(),
    }

    this.state.events.unshift(event)
    this.state.events = this.state.events.slice(0, 1000)
    return structuredClone(event)
  }

  async persistOnly() {
    await this.persist()
  }

  listEvents(taskId?: string) {
    const events = taskId
      ? this.state.events.filter((event) => event.taskId === taskId)
      : this.state.events
    return structuredClone(events)
  }

  private async persist() {
    this.state.meta.updatedAt = new Date().toISOString()
    const nextWrite = async () => {
      const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
      try {
        await retryFileOperation(() => writeFile(tempPath, JSON.stringify(this.state, null, 2), 'utf8'))
        await retryFileOperation(() => rename(tempPath, this.filePath))
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined)
        throw error
      }
    }

    this.writeQueue = this.writeQueue.then(nextWrite, nextWrite)
    await this.writeQueue
  }
}

async function retryFileOperation(action: () => Promise<unknown>) {
  let lastError: unknown

  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await action()
    } catch (error) {
      lastError = error
      if (!isTransientFileError(error)) break
      await sleep(50 * (attempt + 1))
    }
  }

  throw lastError
}

function isTransientFileError(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
