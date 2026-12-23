export class ImportedLeadError extends Error {
  constructor(message: string, readonly status = 422, readonly code?: string) { super(message); }
}
