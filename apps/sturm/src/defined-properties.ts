export function definedProperties<T extends object>(value: T): T {
  const copy = { ...value };
  for (const key in copy) {
    if (Object.hasOwn(copy, key) && copy[key] === undefined) {
      delete copy[key];
    }
  }
  return copy;
}
