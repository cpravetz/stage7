import { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { fetchJSON, deleteResource } from '../utils/api';
import type { Assistant } from './AssistantsPage/types';
import { CreateAssistantForm } from './AssistantsPage/CreateAssistantForm';
import { EditAssistantForm } from './AssistantsPage/EditAssistantForm';

const Assistants = () => {
  const [assistants, setAssistants] = useState<Assistant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [showRegisterForm, setShowRegisterForm] = useState(false);
  const [editingAssistant, setEditingAssistant] = useState<Assistant | null>(null);

  const loadAssistants = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const assistantsData = await fetchJSON<{ assistants: Assistant[] }>('/api/workers/assistants');
      setAssistants(assistantsData.assistants || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load assistants');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAssistants();
  }, [loadAssistants, retryCount]);

  const handleDelete = async (assistantId: string) => {
    if (!confirm('Delete this assistant? This action cannot be undone.')) return;
    setError(null);
    try {
      await deleteResource(`/api/workers/assistants/${assistantId}`);
      setAssistants(assistants.filter((a) => a.id !== assistantId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete assistant');
    }
  };

  return (
    <div className="page">
      <div className="page-header">
        <h1>Assistants</h1>
        <div className="header-actions">
          <span className="badge-count">{assistants.length} assistants</span>
          <button onClick={() => setShowRegisterForm(true)} className="secondary">Create a new assistant</button>
          <button onClick={() => setRetryCount((c) => c + 1)} className="secondary" disabled={loading}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && (
        <div className="error-banner">
          <span>{error}</span>
          <button onClick={() => setError(null)} className="close-btn" aria-label="Dismiss error">&times;</button>
        </div>
      )}

      <div className="grid two-col">
        {showRegisterForm && (
          <CreateAssistantForm
            onCreated={(data) => {
              setAssistants([...assistants, data]);
            }}
            onError={setError}
            onClose={() => setShowRegisterForm(false)}
          />
        )}
      </div>

      {editingAssistant && (
        <EditAssistantForm
          key={editingAssistant.id}
          assistant={editingAssistant}
          onUpdated={(data) => {
            setAssistants(assistants.map((a) => (a.id === editingAssistant.id ? data : a)));
            setEditingAssistant(null);
          }}
          onCancel={() => setEditingAssistant(null)}
          onError={setError}
        />
      )}

      <div className="card">
        <h3>Registered Assistants</h3>
        {loading ? (
          <div className="loading-state">
            <p>Loading assistants…</p>
          </div>
        ) : assistants.length === 0 ? (
          <div className="empty-state">
            <p>No assistants registered. Use the form above to create one, or wait for the catalog to seed on first startup.</p>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Tools</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {assistants.map((a) => (
                <tr key={a.id}>
                  <td><Link to={`/entity/${a.id}`}>{a.name}</Link></td>
                  <td className="truncate">{a.description}</td>
                  <td>{a.tools?.length || 0}</td>
                  <td><span className="badge active">Active</span></td>
                  <td className="actions-cell">
                    <Link to={`/entity/${a.id}`} className="link-button">Open</Link>
                    <button onClick={() => setEditingAssistant(a)} className="link-button">Edit</button>
                    <button onClick={() => handleDelete(a.id)} className="link-button danger">Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

export default Assistants;
