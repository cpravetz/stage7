import { useEffect, useMemo, useState } from 'react';
import { getArtifactMimeType, type MissionArtifact } from '../../types/missionArtifact';
import { artifactBlob, isTextMimeType, textContent } from './contentHelpers';

export function useArtifactResource(artifact: MissionArtifact) {
  const mimeType = useMemo(() => getArtifactMimeType(artifact), [artifact]);
  const [objectUrl, setObjectUrl] = useState<string>();
  const [resourceError, setResourceError] = useState<string>();
  const remoteUrl = artifact.url;
  const isText = isTextMimeType(mimeType);
  const previewText = useMemo(() => {
    if (!isText) return undefined;
    try {
      return textContent(artifact);
    } catch {
      return undefined;
    }
  }, [artifact, isText]);
  useEffect(() => {
    setResourceError(undefined);
    if (remoteUrl) {
      setObjectUrl(undefined);
      return;
    }
    try {
      const blob = artifactBlob(artifact, mimeType);
      if (!blob) {
        setObjectUrl(undefined);
        return;
      }
      const nextUrl = URL.createObjectURL(blob);
      setObjectUrl(nextUrl);
      return () => URL.revokeObjectURL(nextUrl);
    } catch (error) {
      setObjectUrl(undefined);
      setResourceError(error instanceof Error ? error.message : 'Unable to read artifact content');
    }
  }, [artifact, mimeType, remoteUrl]);
  return { mimeType, isText, previewText, resourceError, resourceUrl: remoteUrl || objectUrl };
}
