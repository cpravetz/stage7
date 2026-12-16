export type SchemaRecord = Record<string, unknown>;

export type EnumOption = string | number | boolean | { value: unknown; label?: unknown } | Record<string, unknown>;

export interface SfReferenceItem {
  value: string;
  label: string;
  url?: string;
  detail?: string;
}

export interface SchemaFieldsProps {
  schema: SchemaRecord;
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  namePrefix?: string;
}
