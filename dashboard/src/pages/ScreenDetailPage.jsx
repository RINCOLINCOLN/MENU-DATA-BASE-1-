import { useState, useEffect } from 'react'
import { useParams, Link, useNavigate } from 'react-router-dom'
import MenuItemCard from '../components/MenuItemCard'
import PreviewModal from '../components/PreviewModal'
import SkeletonLoader from '../components/SkeletonLoader'
import { useToast } from '../contexts/ToastContext'
import api from '../lib/api'

export default function ScreenDetailPage() {
  const { screenId } = useParams() // can be UUID or friendly slug
  const navigate = useNavigate()
  const { addToast } = useToast()
  const [screen, setScreen] = useState(null)
  const [screenUuid, setScreenUuid] = useState(null) // store the actual UUID for API calls
  const [menuItems, setMenuItems] = useState([])
  const [health, setHealth] = useState(null)
  const [loading, setLoading] = useState(true)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [templates, setTemplates] = useState([])
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [assigningTemplate, setAssigningTemplate] = useState(false)
  const [syncingIds, setSyncingIds] = useState(new Set())
  // Synchronised playback ("two TVs, one timeline")
  const [siblings, setSiblings] = useState([])
  const [syncInfo, setSyncInfo] = useState(null)
  const [syncBusy, setSyncBusy] = useState(false)

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [sRes, tRes] = await Promise.allSettled([
          api.getScreen(screenId),
          api.getTemplates(),
        ])
        if (sRes.status === 'fulfilled') {
          const data = sRes.value
          setScreen(data.screen)
          setScreenUuid(data.screen?.id)
          setSelectedTemplateId(data.screen?.template_id || '')
          const slug = data.screen?.unique_slug
          if (slug) {
            try {
              const hRes = await api.getScreenHealth(slug)
              setHealth(hRes)
            } catch {}
          }
          if (data.screen?.id) {
            try {
              const iData = await api.getMenuItems(data.screen.id)
              setMenuItems(iData.menu_items || [])
            } catch {}
            // Sync-group state + the other screens this one can pair with.
            try {
              const sInfo = await api.getScreenSync(data.screen.id)
              setSyncInfo(sInfo.sync || null)
            } catch {}
            if (data.screen.restaurant_id) {
              try {
                const sib = await api.getScreens(data.screen.restaurant_id)
                setSiblings((sib.screens || []).filter(s => s.id !== data.screen.id))
              } catch {}
            }
          }
        }
        if (tRes.status === 'fulfilled') {
          setTemplates(tRes.value.templates || [])
        }
      } catch { /* server not ready */ }
      setLoading(false)
    }
    fetchData()
  }, [screenId])

  const handleToggleSoldOut = async (itemId, currentAvailability) => {
    const newAvailability = currentAvailability === 'sold_out' ? 'available' : 'sold_out'
    const prev = menuItems
    // Optimistic UI — flip instantly, then persist. Mid-rush this must feel instant.
    setMenuItems(prevItems => prevItems.map(i =>
      i.id === itemId ? { ...i, availability: newAvailability } : i
    ))
    setSyncingIds(prev => new Set(prev).add(itemId))
    try {
      const updated = await api.toggleSoldOut(itemId, newAvailability)
      setMenuItems(prevItems => prevItems.map(i =>
        i.id === itemId ? (updated.menu_item || i) : i
      ))
      addToast(newAvailability === 'sold_out' ? 'Marked as sold out!' : 'Marked as available!', 'success')
    } catch (err) {
      // Server sync failed — revert to the last known server state.
      setMenuItems(prev)
      addToast(err.message || 'Failed to update item', 'error')
    } finally {
      setSyncingIds(prev => {
        const next = new Set(prev)
        next.delete(itemId)
        return next
      })
    }
  }

  const handleAssignTemplate = async (templateId) => {
    setAssigningTemplate(true)
    try {
      await api.updateScreen(screenUuid || screenId, { template_id: templateId || null })
      addToast(templateId ? 'Template assigned!' : 'Template removed', 'success')
      setSelectedTemplateId(templateId)
    } catch (err) {
      addToast(err.message || 'Failed to assign template', 'error')
    }
    setAssigningTemplate(false)
  }
  const formatDur = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(2)}s` : 'unknown')

  const handleLinkSync = async (partnerId) => {
    if (!partnerId) return
    setSyncBusy(true)
    try {
      const res = await api.linkScreenSync(screenUuid || screenId, partnerId)
      setSyncInfo(res.sync || null)
      addToast('Both screens now play in sync', 'success')
    } catch (err) {
      addToast(err.message || 'Failed to sync screens', 'error')
    }
    setSyncBusy(false)
  }

  const handleUnlinkSync = async () => {
    setSyncBusy(true)
    try {
      await api.unlinkScreenSync(screenUuid || screenId)
      setSyncInfo(null)
      addToast('Screen plays on its own again', 'success')
    } catch (err) {
      addToast(err.message || 'Failed to leave sync group', 'error')
    }
    setSyncBusy(false)
  }

  if (loading) return <SkeletonLoader />
  if (!screen) return <div className="text-center py-12 text-brand-muted">Screen not found</div>
  const isOnline = health?.is_online ?? true
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={() => navigate('/dashboard/screens')}
          className="p-2 hover:bg-brand-surface-alt/70 rounded-lg text-brand-muted">← Back</button>
        <div>
          <h1 className="text-2xl font-bold text-brand-text">{screen.name}</h1>
          <div className="flex items-center gap-2 mt-0.5">
            <span className={`inline-block w-2.5 h-2.5 rounded-full ${isOnline ? 'bg-green-400' : 'bg-red-500'}`} />
            <span className="text-sm text-brand-muted">
              {isOnline ? 'Online' : 'Offline'}
              {health?.last_sync_at && ` · synced ${new Date(health.last_sync_at).toLocaleTimeString()}`}
            </span>
            <span className="text-xs text-brand-muted/60">· {screen.orientation}</span>
            <span className="text-xs text-brand-muted/60">· slug: {screen.unique_slug}</span>
          </div>
        </div>
      </div>
      <div className="flex gap-3 flex-wrap">
        <Link to={`/dashboard/screens/${screenId}/design`}
          className="btn-primary flex items-center gap-2">🎨 Design Screen</Link>
        <Link to={`/dashboard/screens/${screenId}/menu`}
          className="btn-secondary flex items-center gap-2">✏️ Edit Menu</Link>
        {screen.unique_slug && (
          <button onClick={() => setPreviewOpen(true)}
            className="btn-secondary flex items-center gap-2">👁️ Preview TV</button>
        )}
      </div>
      {/* Template Assignment */}
      <div className="bg-brand-surface rounded-xl shadow-sm border border-brand-border/40 p-4">
        <div className="flex items-center gap-4 flex-wrap">
          <label className="text-sm font-medium text-brand-text/80">Background Template:</label>
          <select className="input-field w-auto min-w-[200px]"
            value={selectedTemplateId}
            onChange={e => handleAssignTemplate(e.target.value)}
            disabled={assigningTemplate}>
            <option value="">No template (solid background)</option>
            {templates.map(t => (
              <option key={t.id} value={t.id}>
                {t.name} {t.orientation ? `(${t.orientation})` : ''}
              </option>
            ))}
          </select>
          {assigningTemplate && <span className="text-sm text-brand-muted/60">Updating...</span>}
          {templates.length === 0 && (
            <Link to="/dashboard/templates" className="text-sm text-brand-600 hover:text-brand-700 font-medium">
              + Upload a template
            </Link>
          )}
        </div>
      </div>
      {/* Synchronised playback — two TVs, one timeline */}
      <div className="bg-brand-surface rounded-xl shadow-sm border border-brand-border/40 p-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="font-semibold text-brand-text">Playback sync</h3>
            <p className="text-sm text-brand-muted mt-0.5">
              Pair this screen with another TV so both videos play frame-aligned.
              Each TV keeps its own video — both files must be the same length.
            </p>
          </div>
          {syncInfo?.group && (
            <button onClick={handleUnlinkSync} disabled={syncBusy}
              className="btn-secondary text-sm">Stop syncing</button>
          )}
        </div>

        {syncInfo?.group ? (
          <div className="mt-4 space-y-3">
            <div className="text-sm text-brand-muted">
              Group: <span className="font-mono text-brand-text">{syncInfo.group}</span>
            </div>
            <ul className="space-y-1">
              {(syncInfo.members || []).map(m => (
                <li key={m.id} className="flex items-center justify-between text-sm">
                  <span className="text-brand-text">{m.name}{m.id === screen.id ? ' (this screen)' : ''}</span>
                  <span className="font-mono text-brand-muted">{formatDur(m.duration_ms)}</span>
                </li>
              ))}
            </ul>
            {syncInfo.duration_mismatch && (
              <div className="rounded-lg border border-amber-500/60 bg-amber-500/10 p-3 text-sm text-amber-200">
                ⚠️ {syncInfo.warning}
              </div>
            )}
            {!syncInfo.duration_mismatch && (
              <div className="rounded-lg border border-green-500/40 bg-green-500/10 p-3 text-sm text-green-200">
                Videos are the same length — both TVs loop on the same timeline.
                Press <span className="font-mono">D</span> on a TV to see live drift.
              </div>
            )}
          </div>
        ) : (
          <div className="mt-4 flex items-center gap-3 flex-wrap">
            <label className="text-sm font-medium text-brand-text/80">Play in sync with…</label>
            <select className="input-field w-auto min-w-[220px]" defaultValue=""
              disabled={syncBusy || siblings.length === 0}
              onChange={e => handleLinkSync(e.target.value)}>
              <option value="" disabled>
                {siblings.length === 0 ? 'No other screens yet' : 'Choose a screen'}
              </option>
              {siblings.map(s => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
            {syncBusy && <span className="text-sm text-brand-muted/60">Updating...</span>}
          </div>
        )}
      </div>
      <div className="bg-brand-surface rounded-xl shadow-sm border border-brand-border/40">
        <div className="px-5 py-3 border-b border-brand-border/40 flex items-center justify-between">
          <h3 className="font-semibold text-brand-text">Menu Items</h3>
          <span className="text-sm text-brand-muted/60">{menuItems.length} items</span>
        </div>
        <div className="divide-y divide-brand-border/20">
          {menuItems.length === 0 ? (
            <div className="p-8 text-center text-brand-muted/60 text-sm">
              No menu items yet. Add some in Edit Menu.
            </div>
          ) : (
            menuItems.map(item => (
              <MenuItemCard
                key={item.id}
                item={item}
                syncing={syncingIds.has(item.id)}
                onToggleSoldOut={() => handleToggleSoldOut(item.id, item.availability)}
              />
            ))
          )}
        </div>
      </div>
      {previewOpen && screen.unique_slug && (
        <PreviewModal slug={screen.unique_slug} onClose={() => setPreviewOpen(false)} />
      )}
    </div>
  )
}