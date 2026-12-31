export function containsSecretValue(text: string, secretValues: readonly string[]): boolean {
  for (const value of secretValues) {
    if (value.length >= 8 && text.includes(value)) return true;
  }
  return false;
}
