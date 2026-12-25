/** Converts a persisted catalog document to its public API DTO shape. */
export function toCatalogDto<D>(doc: object): D {
  const {
    _id,
    __v: _version,
    schemaVersion: _schemaVersion,
    ...rest
  } = doc as Record<string, unknown>;
  return { ...rest, id: (_id as { toString(): string }).toString() } as D;
}
