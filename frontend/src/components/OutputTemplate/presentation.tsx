import React, { type ReactNode, useState } from 'react';
import type { PresentationBlock, PresentationLink, PresentationAction } from '@stage7/shared';
import { deleteResource } from '../../utils/api';

export const outputRenderPresentationBlocks = (blocks: PresentationBlock[]): ReactNode => (
  <>
    {blocks.map((block, i) => (
      <div key={block.id || i} className="result-field" style={{ marginBottom: i < blocks.length - 1 ? 16 : 0 }}>
        {block.title ? <strong style={{ display: 'block' }}>{block.title}</strong> : null}
        <div style={{ whiteSpace: 'pre-wrap' }}>{block.body.trim()}</div>
        {outputRenderPresentationLinks(block.links)}
        {outputRenderPresentationActions(block.actions)}
      </div>
    ))}
  </>
);

export const outputRenderPresentationLinks = (links?: PresentationLink[]): ReactNode => {
  if (!Array.isArray(links) || links.length === 0) return null;
  const usable = links.filter(
    (link): link is PresentationLink =>
      Boolean(link) && typeof link.url === 'string' && /^https?:\/\//i.test(link.url.trim()) && typeof link.label === 'string' && link.label.trim() !== '',
  );
  if (usable.length === 0) return null;
  return (
    <ul className="result-links">
      {usable.map((link, i) => (
        <li key={`${link.url}-${i}`}>
          <a href={link.url} target="_blank" rel="noopener noreferrer">
            {link.label}
          </a>
          {link.detail ? <span className="muted"> — {link.detail}</span> : null}
        </li>
      ))}
    </ul>
  );
};

export const outputRenderPresentationActions = (actions?: PresentationAction[]): ReactNode => {
  if (!Array.isArray(actions) || actions.length === 0) return null;
  const deletes = actions.filter((a): a is PresentationAction => a.type === 'delete');
  if (deletes.length === 0) return null;
  return (
    <div className="result-actions" style={{ marginTop: '6px' }}>
      {deletes.map((action, i) => (
        <PresentationDeleteButton
          key={`${action.collection}:${action.key}:${action.itemId}-${i}`}
          action={action}
        />
      ))}
    </div>
  );
};

export const PresentationDeleteButton: React.FC<{ action: PresentationAction }> = ({ action }) => {
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = action.label || 'Delete';
  const path = `/api/skill-store/${action.collection}/${action.key}/${action.itemId}`;

  const handleClick = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (window.confirm(`Delete "${action.itemId}"?`)) {
      setPending(true);
      setError(null);
      try {
        await deleteResource(path);
        setDone(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Delete failed');
      } finally {
        setPending(false);
      }
    }
  };

  if (done) {
    return <span className="muted">Deleted</span>;
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
      <button
        className="danger small"
        onClick={handleClick}
        disabled={pending}
        title={`Delete ${action.itemId} from ${action.collection}/${action.key}`}
      >
        {pending ? 'Deleting…' : label}
      </button>
      {error ? <span className="muted" style={{ color: '#ef4444' }}>{error}</span> : null}
    </span>
  );
};
