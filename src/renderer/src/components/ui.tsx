import { useEffect, useId, useRef, useSyncExternalStore, type ButtonHTMLAttributes, type ReactElement, type ReactNode, cloneElement } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import type { Environment, RunStatus } from '@shared/types'

export function Button({ look = 'plain', busy, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { look?: 'plain' | 'primary' | 'danger' | 'quiet'; busy?: boolean }): ReactNode {
  return <button type="button" {...rest} className={`button ${look} ${rest.className ?? ''}`} disabled={rest.disabled || busy} aria-busy={busy}>{children}</button>
}

export function Field({ label, help, children, wide }: { label: string; help?: ReactNode; children: ReactElement<{ id?: string; 'aria-describedby'?: string }>; wide?: boolean }): ReactNode {
  const id = useId()
  return (
    <div className={`field ${wide ? 'wide' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {cloneElement(children, { id, ...(help ? { 'aria-describedby': `${id}-help` } : {}) })}
      {help && <small id={`${id}-help`}>{help}</small>}
    </div>
  )
}

export function Check({ label, help, checked, onChange }: { label: string; help?: string; checked: boolean; onChange(value: boolean): void }): ReactNode {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}{help && <small>{help}</small>}</span>
    </label>
  )
}

// An open dialog covers the whole page, so messages must be drawn inside the topmost one to be seen.
let openDialogs: HTMLDialogElement[] = []
const dialogListeners = new Set<() => void>()
const setOpenDialogs = (next: HTMLDialogElement[]): void => { openDialogs = next; dialogListeners.forEach((listener) => listener()) }
const watchDialogs = (listener: () => void): (() => void) => { dialogListeners.add(listener); return () => dialogListeners.delete(listener) }
export function OnTop({ children }: { children: ReactNode }): ReactNode {
  return createPortal(children, useSyncExternalStore(watchDialogs, () => openDialogs.at(-1)) ?? document.body)
}

export function Dialog({ title, children, actions, onClose, wide }: { title: string; children: ReactNode; actions?: ReactNode; onClose(): void; wide?: boolean }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLElement>('.dialog-body :is(input:not([type=checkbox]), select)')?.focus()
    setOpenDialogs([...openDialogs, dialog])
    return () => { setOpenDialogs(openDialogs.filter((item) => item !== dialog)); dialog.close() }
  }, [])
  return (
    <dialog ref={ref} className={wide ? 'dialog wide' : 'dialog'} aria-labelledby={id} onCancel={(event) => { event.preventDefault(); onClose() }}>
      <header><h2 id={id}>{title}</h2><button type="button" className="icon" aria-label="Close" onClick={onClose}><X size={18} /></button></header>
      <div className="dialog-body">{children}</div>
      {actions && <footer>{actions}</footer>}
    </dialog>
  )
}

const ENVIRONMENTS: Record<Environment, string> = { DEVELOPMENT: 'Development', UAT: 'UAT', PRODUCTION: 'Production' }
export const EnvironmentTag = ({ value }: { value: Environment }): ReactNode => <span className={`env ${value.toLowerCase()}`}>{ENVIRONMENTS[value]}</span>
export const environmentOptions = Object.entries(ENVIRONMENTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)

const STATUSES: Record<RunStatus, string> = { RUNNING: 'Running', SUCCESS: 'Succeeded', FAILED: 'Failed', CANCELLED: 'Cancelled', INTERRUPTED: 'Interrupted' }
export const StatusTag = ({ value }: { value: RunStatus }): ReactNode => <span className={`status ${value.toLowerCase()}`}>{STATUSES[value]}</span>

export const Empty = ({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }): ReactNode => (
  <div className="empty"><h2>{title}</h2><p>{children}</p>{action}</div>
)
export const Problem = ({ text }: { text: string | null }): ReactNode => (text ? <p className="problem" role="alert">{text}</p> : null)

/** Shown until the first answer arrives. */
export const Waiting = ({ error }: { error: string | null }): ReactNode => (error ? <Problem text={error} /> : <p className="muted" role="status">Loading…</p>)

export function PageHeader({ title, children }: { title: string; children?: ReactNode }): ReactNode {
  return <header className="page-header"><h1>{title}</h1><div className="actions">{children}</div></header>
}
