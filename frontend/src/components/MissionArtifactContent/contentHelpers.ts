import type { MissionArtifact } from '../../types/missionArtifact';

export function artifactBlob(artifact: MissionArtifact, mimeType: string): Blob | undefined {
  const content = artifact.content ?? artifact.data;
  const blobMimeType = mimeType === 'text/html' || mimeType === 'application/xhtml+xml' ? 'text/plain' : mimeType;
  if (content === undefined || content === null) return undefined;
  if (content instanceof Blob) return content;
  if (typeof content === 'string') {
    if (artifact.contentEncoding === 'base64') {
      const binary = atob(content);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      return new Blob([bytes], { type: blobMimeType });
    }
    return new Blob([content], { type: blobMimeType });
  }
  return new Blob([JSON.stringify(content, null, 2)], { type: blobMimeType });
}

export function textContent(artifact: MissionArtifact): string | undefined {
  const content = artifact.content ?? artifact.data;
  if (content === undefined || content === null) return undefined;
  if (typeof content !== 'string') return JSON.stringify(content, null, 2);
  if (artifact.contentEncoding !== 'base64') return content;
  const binary = atob(content);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function isTextMimeType(mimeType: string) {
  return mimeType.startsWith('text/')
    || mimeType === 'application/json'
    || mimeType.endsWith('+json')
    || mimeType === 'application/xml';
}

export function isActiveDocumentMimeType(mimeType: string) {
  return mimeType === 'text/html' || mimeType === 'application/xhtml+xml';
}

export function downloadResource(resourceUrl: string, fileName: string) {
  const link = document.createElement('a');
  link.href = resourceUrl;
  link.download = fileName;
  link.target = '_blank';
  link.rel = 'noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}
