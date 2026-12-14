import type { UseDocumentsReturn } from '../hooks/useDocuments';
import { truncateJSON } from '../utils/artifactHelpers';

export interface DocumentsTabProps {
  documentsData: UseDocumentsReturn;
}

export function DocumentsTab({ documentsData }: DocumentsTabProps) {
  const {
    documents,
    collection,
    setCollection,
    data,
    setData,
    loading,
    saving,
    handleSave,
    handleDelete,
  } = documentsData;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <div className="card">
        <h3>Save Document</h3>
        <form onSubmit={handleSave} className="form">
          <input
            type="text"
            value={collection}
            onChange={(e) => setCollection(e.target.value)}
            placeholder="Collection"
            required
          />
          <textarea
            placeholder='{"key": "value"}'
            value={data}
            onChange={(e) => setData(e.target.value)}
            required
            rows={4}
          />
          <button type="submit" disabled={saving}>{saving ? 'Saving...' : 'Save'}</button>
        </form>
      </div>
      <div className="card">
        <h3>Documents ({documents.length})</h3>
        {loading ? (
          <p>Loading...</p>
        ) : (
          <div className="mission-table-wrapper">
            <div className="mission-table-scroll" style={{ maxHeight: 400 }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Collection</th>
                    <th>Data</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {documents.map((d) => (
                    <tr key={d.id}>
                      <td className="truncate">{d.id}</td>
                      <td>{d.collection}</td>
                       <td>
                         <pre className="inline-code">
                           {truncateJSON(d.data)}
                         </pre>
                       </td>
                       <td>
                         <button className="danger small" onClick={() => handleDelete(d.id)} aria-label={`Delete document ${d.id}`}>
                           Delete
                         </button>
                      </td>
                    </tr>
                  ))}
                  {documents.length === 0 && (
                    <tr>
                      <td colSpan={4}>
                        <div className="empty-state">No documents in this collection.</div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
