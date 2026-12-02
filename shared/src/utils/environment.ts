/** Whether the process runs with production response contracts. */
export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}
