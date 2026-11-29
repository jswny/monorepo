export async function readByteChunk(
  reader: ReadableStreamDefaultReader<unknown>,
): Promise<Uint8Array | undefined> {
  const { done, value } = await reader.read();
  if (done) {
    return undefined;
  }
  // oxlint-disable-next-line @nkzw/no-instanceof -- Fetch body chunks are Uint8Arrays in the Worker runtime.
  if (!(value instanceof Uint8Array)) {
    throw new Error("Expected a byte stream from the data source");
  }
  return value;
}
