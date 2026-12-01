import { useEffect, useRef, useState } from 'react';
import type { RepeaterTab } from '../../shared/model';
import { PasteIcon, PlusIcon } from '../components/Icons';
import { useI18n } from '../i18n';
import { onTablistKeyDown } from './tablist';

export interface TabsBarProps {
  tabs: readonly RepeaterTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onPaste: () => void;
  onRename: (id: string, title: string) => void;
  onClose: (id: string) => void;
  onMove: (id: string, toIndex: number) => void;
}

export function TabsBar(props: TabsBarProps) {
  const { tabs, activeId, onSelect, onNew, onPaste, onRename, onClose, onMove } = props;
  const { t } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [closingId, setClosingId] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingId) inputRef.current?.select();
  }, [editingId]);

  // Renaming and close confirmation apply to a tab; drop them if it disappears or loses focus.
  useEffect(() => {
    if (editingId && !tabs.some(t => t.id === editingId)) setEditingId(null);
    if (closingId && !tabs.some(t => t.id === closingId)) setClosingId(null);
  }, [tabs, editingId, closingId]);

  const startRename = (tab: RepeaterTab) => {
    setClosingId(null);
    setDraftTitle(tab.title);
    setEditingId(tab.id);
  };
  const commitRename = () => {
    if (editingId) {
      const title = draftTitle.trim();
      if (title) onRename(editingId, title);
    }
    setEditingId(null);
  };

  const active = tabs.find(t => t.id === activeId);
  const activeIndex = active ? tabs.indexOf(active) : -1;
  const closing = tabs.find(t => t.id === closingId);

  return (
    <div className="repeater-tabs-wrap">
      <div className="repeater-tabs-row">
        <div className="repeater-tabs" role="tablist" aria-label={t('repeater.tabs.aria')} onKeyDown={onTablistKeyDown}>
          {tabs.map((tab, index) => {
            const isActive = tab.id === activeId;
            return (
              <div
                key={tab.id}
                role="presentation"
                className={[
                  'repeater-tab',
                  isActive ? 'is-active' : '',
                  dragId === tab.id ? 'is-dragging' : '',
                  dropIndex === index && dragId !== null && dragId !== tab.id ? 'is-drop' : '',
                ].join(' ')}
                draggable={editingId !== tab.id}
                onDragStart={e => {
                  setDragId(tab.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', tab.id);
                }}
                onDragOver={e => {
                  if (dragId === null) return;
                  e.preventDefault();
                  setDropIndex(index);
                }}
                onDrop={e => {
                  e.preventDefault();
                  if (dragId !== null && dragId !== tab.id) onMove(dragId, index);
                  setDragId(null);
                  setDropIndex(null);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDropIndex(null);
                }}
              >
                {editingId === tab.id ? (
                  <input
                    ref={inputRef}
                    className="input repeater-tab-input"
                    value={draftTitle}
                    aria-label={t('repeater.tabs.nameAria')}
                    maxLength={80}
                    onChange={e => setDraftTitle(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={e => {
                      if (e.key === 'Enter') commitRename();
                      if (e.key === 'Escape') setEditingId(null);
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive || (!active && index === 0) ? 0 : -1}
                    className="repeater-tab-label truncate"
                    title={t('repeater.tabs.renameTitle', { title: tab.title })}
                    onClick={() => onSelect(tab.id)}
                    onDoubleClick={() => startRename(tab)}
                  >
                    {tab.title}
                  </button>
                )}
                <button
                  type="button"
                  className="repeater-tab-close"
                  aria-label={t('repeater.tabs.closeAria', { title: tab.title })}
                  title={t('repeater.tabs.closeTitle')}
                  onClick={() => setClosingId(tab.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        <div className="repeater-tabs-actions">
          <button type="button" className="btn btn-sm" onClick={onNew}>
            <PlusIcon />
            <span>{t('repeater.newTab')}</span>
          </button>
          <button type="button" className="btn btn-sm" onClick={onPaste}>
            <PasteIcon />
            <span>{t('repeater.pasteRaw')}</span>
          </button>
          {active && (
            <>
              <button type="button" className="btn btn-sm" onClick={() => startRename(active)}>{t('repeater.tabs.rename')}</button>
              <button
                type="button"
                className="btn btn-sm"
                aria-label={t('repeater.tabs.moveLeft')}
                title={t('repeater.tabs.moveLeft')}
                disabled={activeIndex <= 0}
                onClick={() => onMove(active.id, activeIndex - 1)}
              >
                {t('repeater.tabs.moveLeft')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                aria-label={t('repeater.tabs.moveRight')}
                title={t('repeater.tabs.moveRight')}
                disabled={activeIndex < 0 || activeIndex >= tabs.length - 1}
                onClick={() => onMove(active.id, activeIndex + 1)}
              >
                {t('repeater.tabs.moveRight')}
              </button>
            </>
          )}
        </div>
      </div>
      {closing && (
        <div className="repeater-confirm" role="alertdialog" aria-label={t('repeater.tabs.closeDialogAria')}>
          <span>
            {t('repeater.tabs.closeConfirm', { title: closing.title })}
          </span>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={() => {
              onClose(closing.id);
              setClosingId(null);
            }}
          >
            {t('repeater.tabs.closeBtn')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setClosingId(null)}>{t('repeater.tabs.keepBtn')}</button>
        </div>
      )}
    </div>
  );
}
