import { useState } from 'react';
import { postJSON, deleteResource } from '../../../utils/api';
import { getAuthTenantId } from '../../../stores/authStore';
import type { DocumentRow } from '../utils/artifactHelpers';

export function useDocuments() {
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  const [collection, setCollection] = useState('default');
  const [data, setData] = useState('{}');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadDocuments = async () => {
    setLoading(true);
    try {
      const res = await postJSON<{ documents: DocumentRow[] }>(
        '/api/artifacts/documents/search',
        { collection }
      );
      setDocuments(res.documents || []);
    } finally {
      setLoading(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const parsed = JSON.parse(data);
      await postJSON('/api/artifacts/documents', {
        id: `doc-${crypto.randomUUID()}`,
         tenantId: getAuthTenantId() ?? undefined,
        collection,
        data: parsed,
      });
      setData('{}');
      loadDocuments();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm(`Delete document ${id}?`)) return;
    await deleteResource(`/api/artifacts/documents/${id}`);
    setDocuments(documents.filter((d) => d.id !== id));
  };

  return {
    documents,
    collection,
    setCollection,
    data,
    setData,
    loading,
    saving,
    loadDocuments,
    handleSave,
    handleDelete,
  };
}

export type UseDocumentsReturn = ReturnType<typeof useDocuments>;
