import type { UseDocumentsReturn } from '../hooks/useDocuments';
import { DocumentForm, DocumentsTable } from './DocumentsTabParts';

export interface DocumentsTabProps {
  documentsData: UseDocumentsReturn;
}

export function DocumentsTab({ documentsData }: DocumentsTabProps) {
  const { documents, collection, setCollection, data, setData, loading, saving, handleSave, handleDelete } = documentsData;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 16 }}>
      <DocumentForm
        collection={collection}
        setCollection={setCollection}
        data={data}
        setData={setData}
        saving={saving}
        onSave={handleSave}
      />
      <DocumentsTable documents={documents} loading={loading} handleDelete={handleDelete} />
    </div>
  );
}
