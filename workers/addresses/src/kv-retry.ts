/**
 * Cloudflare accepts about one save a second for the same stored record and answers 429 above that.
 * Refunds save the booking several times in a row, so wait and repeat instead of failing part-way.
 * Saving the same record again is harmless.
 */
export async function withKvRetry<T>(save: () => Promise<T>, waitMs = 1100, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await save();
    } catch (error) {
      if (attempt >= attempts || !/\b429\b|too many requests/i.test(error instanceof Error ? error.message : String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs * attempt));
    }
  }
}
