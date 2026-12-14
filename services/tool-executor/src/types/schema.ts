/**
 * Schema property definition with full UI metadata support.
 * Extends JSON Schema with fields needed by the skill panel UI.
 */
export type SchemaPropertyType = string | string[];

export type SchemaPropertyValue =
  | SchemaProperty
  | SchemaRecord
  | string
  | number
  | boolean
  | null
  | readonly SchemaPropertyValue[];

export interface SchemaProperty {
  type?: SchemaPropertyType;
  title?: string;
  label?: string;
  'x-label'?: string;
  description?: string;
  hint?: string;
  default?: unknown;
  examples?: unknown[];
  format?: string;
  multiline?: boolean;
  sensitive?: boolean;
  order?: number;
  group?: string;
  required?: boolean;
  enum?: readonly unknown[];
  items?: SchemaPropertyValue | readonly SchemaPropertyValue[];
  properties?: Record<string, SchemaPropertyValue>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  [key: string]: unknown;
}

export type SchemaRecord = Record<string, unknown> & {
  type?: SchemaPropertyType;
  properties?: Record<string, SchemaPropertyValue>;
  required?: readonly string[];
  additionalProperties?: boolean | SchemaPropertyValue;
  [key: string]: unknown;
};
