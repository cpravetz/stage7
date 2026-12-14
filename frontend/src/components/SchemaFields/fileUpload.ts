import { sfGetSchemaProperties } from './schemaUtils';
import type { SchemaRecord } from './types';

export const sfIsFileUploadSchema = (schema?: SchemaRecord): boolean => {
  if (!schema || schema.type !== 'object') return false;
  const props = sfGetSchemaProperties(schema);
  return Boolean(props.name && props.mimeType && props.content);
};

export const sfReadFileAsUploadValue = (file: File): Promise<{ name: string; mimeType: string; content: string }> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const isText = /^text\/|json|xml/.test(file.type) || /\.(md|txt)$/i.test(file.name);
      const content = isText ? result : result.split(',')[1] || '';
      resolve({ name: file.name, mimeType: file.type || 'application/octet-stream', content });
    };
    if (/^text\/|json|xml/.test(file.type) || /\.(md|txt)$/i.test(file.name)) {
      reader.readAsText(file);
    } else {
      reader.readAsDataURL(file);
    }
  });
};
