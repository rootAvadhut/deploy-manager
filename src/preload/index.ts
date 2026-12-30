import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { API_METHODS, type EventMap } from '@shared/types'

const EVENTS: (keyof EventMap)[] = ['run:state', 'run:log', 'logs:update', 'app:update']

contextBridge.exposeInMainWorld('deployManager', {
  api: Object.fromEntries(API_METHODS.map((method) => [method, (...args: unknown[]) => ipcRenderer.invoke(`api:${method}`, ...args)])),
  on(event: keyof EventMap, listener: (payload: unknown) => void): () => void {
    if (!EVENTS.includes(event)) throw new Error('Unknown event')
    const handler = (_event: IpcRendererEvent, payload: unknown): void => listener(payload)
    ipcRenderer.on(event, handler)
    return () => ipcRenderer.removeListener(event, handler)
  }
})
