import { downloadResource, isActiveDocumentMimeType } from './contentHelpers';

interface ArtifactPreviewProps {
  mimeType: string;
  isText: boolean;
  previewText: string | undefined;
  resourceUrl: string | undefined;
  fileName: string;
}

export function ArtifactPreview({ mimeType, isText, previewText, resourceUrl, fileName }: ArtifactPreviewProps) {
  return (
    <>
      {isText && previewText !== undefined && (
        <pre className="code-block" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {previewText.slice(0, 1200)}
          {previewText.length > 1200 ? '…' : ''}
        </pre>
      )}
      {resourceUrl && mimeType.startsWith('image/') && (
        <img src={resourceUrl} alt={fileName} style={{ maxWidth: '100%', maxHeight: 420, objectFit: 'contain' }} />
      )}
      {resourceUrl && mimeType.startsWith('audio/') && (
        <audio controls preload="metadata" src={resourceUrl}>Audio preview is not supported by this browser.</audio>
      )}
      {resourceUrl && mimeType.startsWith('video/') && (
        <video controls preload="metadata" src={resourceUrl} style={{ maxWidth: '100%', maxHeight: 420 }}>
          Video preview is not supported by this browser.
        </video>
      )}
      {resourceUrl && mimeType === 'application/pdf' && (
        <iframe title={fileName} src={resourceUrl} style={{ width: '100%', height: 420, border: 0 }} />
      )}
      {!isText && !mimeType.startsWith('image/') && !mimeType.startsWith('audio/')
        && !mimeType.startsWith('video/') && mimeType !== 'application/pdf' && (
          <div className="muted">
            {mimeType} · {resourceUrl ? 'Preview unavailable; open or download the original file.' : 'File content is unavailable.'}
          </div>
        )}
    </>
  );
}

interface ArtifactActionsProps {
  resourceUrl: string | undefined;
  mimeType: string;
  fileName: string;
}

export function ArtifactActions({ resourceUrl, mimeType, fileName }: ArtifactActionsProps) {
  if (!resourceUrl) return null;
  const openArtifact = () => window.open(resourceUrl, '_blank', 'noopener,noreferrer');
  return (
    <div style={{ display: 'flex', gap: 8 }}>
      {!isActiveDocumentMimeType(mimeType) && <button type="button" onClick={openArtifact}>Open</button>}
      <button type="button" onClick={() => downloadResource(resourceUrl, fileName)}>Download</button>
    </div>
  );
}
